/**
 * API Route: Payment Return/Callback Handler
 * This endpoint handles return URL callbacks from Razer Merchant Services
 * Documentation: https://github.com/RazerMS/SDK-RazerMS_Node_JS/wiki/Installation-Guidance
 * 
 * This is similar to molpay_return.php in the demo
 */

import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { prisma } from '@/lib/prisma';
import { getBookingDetails, deleteBookingDetails } from '@/utils/booking-storage';
import { withLock } from '@/utils/mutex';
import { sendAdminBookingFailureAlert } from '@/utils/email';
import { extractReferenceNo } from '@/utils/molpay';
import fs from 'fs';
import path from 'path';

/**
 * Save payment log to Database (Prisma)
 */
async function savePaymentLogDB({
  orderid,
  referenceNo,
  transactionNo,
  status,
  amount,
  currency,
  channel,
  method,
  returnData,
  isSuccess,
  remarks,
  request
}) {
  try {
    if (!orderid) return;

    const ipAddress = request.headers.get('x-forwarded-for') || 'unknown';
    const userAgent = request.headers.get('user-agent') || 'unknown';
    const amt = amount ? parseFloat(amount) : 0;
    
    await prisma.paymentLog.create({
      data: {
        orderId: orderid,
        referenceNo: referenceNo || returnData?.referenceNo || '',
        transactionNo: transactionNo || returnData?.tranID || '',
        status: status || '',
        amount: amt,
        currency: currency || 'MYR',
        channel: channel || 'unknown',
        method: method || 'UNKNOWN',
        ipAddress,
        userAgent,
        returnData: returnData || {},
        isSuccess: !!isSuccess,
        remarks: remarks || '',
      }
    });
  } catch (err) {
    console.error('[Payment DB Log] Failed:', err);
  }
}

// Razer Merchant Services Configuration
const RMS_CONFIG = {
  merchantId: process.env.FIUU_MERCHANT_ID || '',
  verifyKey: process.env.FIUU_VERIFY_KEY || '',
  secretKey: process.env.FIUU_SECRET_KEY || '',
};

// Logging utility
function logPayment(orderid, level, message, data = {}) {
  const logDir = path.join(process.cwd(), 'logs');
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
  
  const logFile = path.join(logDir, `payment-${orderid}.log`);
  const logEntry = {
    timestamp: new Date().toISOString(),
    level,
    message: `[${orderid}] ${message}`,
    data
  };
  
  try {
    fs.appendFileSync(logFile, JSON.stringify(logEntry) + '\n', 'utf8');
    console.log(`[Payment Return] ${level}: ${message}`, data);
  } catch (err) {
    console.error('[Payment Return] Failed to write log:', err);
  }
}

/**
 * Verify payment return signature (skey)
 * According to official documentation:
 * key0 = md5(tranID + orderid + status + domain + amount + currency)
 * key1 = md5(paydate + domain + key0 + appcode + vkey)
 * skey should equal key1
 */
function verifyReturnSignature(data) {
  try {
    const {
      tranID,
      orderid,
      status,
      domain,
      amount,
      currency,
      paydate,
      appcode,
      skey
    } = data;

    if (!tranID || !orderid || status === undefined || !domain || !amount || !currency || !paydate || appcode === undefined || skey === undefined) {
      return false;
    }

    // Step 1: Calculate key0
    const key0String = `${tranID}${orderid}${status}${domain}${amount}${currency}`;
    const key0 = crypto.createHash('md5').update(key0String, 'utf8').digest('hex');

    // Step 2: Calculate key1
    const safeAppcode = appcode || '';
    const key1String = `${paydate}${domain}${key0}${safeAppcode}${RMS_CONFIG.verifyKey}`;
    const key1 = crypto.createHash('md5').update(key1String, 'utf8').digest('hex');

    // Step 3: Compare
    return skey.toLowerCase() === key1.toLowerCase();
  } catch (error) {
    console.error('Error verifying return signature:', error);
    return false;
  }
}

/**
 * Handle GET/POST request from Razer Merchant Services return URL
 */
export async function GET(request) {
  return handleReturn(request);
}

export async function POST(request) {
  return handleReturn(request);
}

/**
 * Call ReserveBooking API
 */
async function callReserveBooking(orderid, returnData) {
  logPayment(orderid, 'INFO', 'Step: callReserveBooking - START', {
    orderid,
    tranID: returnData.tranID,
    channel: returnData.channel,
    appcode: returnData.appcode,
    returnDataKeys: Object.keys(returnData)
  });
  
  try {
    // Extract booking details from multiple sources
    let cinemaId = returnData.cinemaId || '';
    let showId = returnData.showId || '';
    let referenceNo = returnData.referenceNo || '';
    let membershipId = returnData.membershipId || '0';
    let token = ''; // Auth token
    
    logPayment(orderid, 'DEBUG', 'Initial extraction from returnData', {
      cinemaId,
      showId,
      referenceNo,
      membershipId
    });
    
    // Always try to retrieve token from storage if available
    const storedDetails = getBookingDetails(orderid);
    if (storedDetails) {
      logPayment(orderid, 'DEBUG', 'Found stored details', { hasToken: !!storedDetails.token });
      // Only overwrite if missing from returnData
      cinemaId = cinemaId || storedDetails.cinemaId;
      showId = showId || storedDetails.showId;
      referenceNo = referenceNo || storedDetails.referenceNo;
      membershipId = membershipId || storedDetails.membershipId;
      token = storedDetails.token || '';
    } else {
      logPayment(orderid, 'DEBUG', 'No stored details found');
    }
    
    // Try to extract from returnUrl if still missing
    if ((!cinemaId || !showId || !referenceNo) && returnData.returnUrl) {
      logPayment(orderid, 'DEBUG', 'Attempting to extract from returnUrl', { returnUrl: returnData.returnUrl });
      try {
        const returnUrl = new URL(returnData.returnUrl);
        cinemaId = returnUrl.searchParams.get('cinemaId') || cinemaId;
        showId = returnUrl.searchParams.get('showId') || showId;
        referenceNo = returnUrl.searchParams.get('referenceNo') || referenceNo;
        membershipId = returnUrl.searchParams.get('membershipId') || membershipId;
        // Token typically not in returnUrl for security, but could be
        logPayment(orderid, 'DEBUG', 'Extracted from returnUrl', { cinemaId, showId, referenceNo, membershipId });
      } catch (e) {
        logPayment(orderid, 'WARN', 'Failed to parse returnUrl', { error: e.message });
      }
    }
    
    // Try to extract from orderid format (if it contains reference number)
    if (!referenceNo) {
      logPayment(orderid, 'DEBUG', 'Attempting to extract from orderid format');
      // If orderid is the reference number itself, use it
      if (orderid && !orderid.startsWith('MS')) {
        referenceNo = orderid;
      }
      logPayment(orderid, 'DEBUG', 'Extracted from orderid', { cinemaId, showId, referenceNo });
    }
    
    // Validate required parameters
    if (!cinemaId || !showId || !referenceNo) {
      logPayment(orderid, 'ERROR', 'Missing booking details for ReserveBooking', {
        cinemaId,
        showId,
        referenceNo,
        returnData
      });
      return { success: false, error: 'Missing booking details (cinemaId, showId, or referenceNo)' };
    }
    
    // Prepare API parameters
    const transactionNo = returnData.tranID || '';
    const cardType = returnData.channel || 'card';
    const authorizeId = returnData.appcode || '';
    const remarks = `Payment successful via ${returnData.channel || 'unknown'}`;
    
    logPayment(orderid, 'DEBUG', 'Prepared API parameters', {
      cinemaId,
      showId,
      referenceNo,
      membershipId,
      transactionNo,
      cardType,
      authorizeId,
      remarks
    });
    
    // Build query parameters
    const queryParams = new URLSearchParams();
    if (transactionNo) queryParams.append('TransactionNo', transactionNo);
    if (cardType) queryParams.append('CardType', cardType);
    if (authorizeId) queryParams.append('AuthorizeId', authorizeId);
    if (remarks) queryParams.append('Remarks', remarks);
    
    const queryString = queryParams.toString();
    
    // API expects: /Booking/ReserveBooking/{CinemaID}/{ShowID}/{ReferenceNo}/{MembershipID}/TransactionNo/CardType/AuthorizeId/Remarks?params
    // Note the literal text "TransactionNo/CardType/AuthorizeId/Remarks" in the path
    const endpoint = `/Booking/ReserveBooking/${cinemaId}/${showId}/${referenceNo}/${membershipId}/TransactionNo/CardType/AuthorizeId/Remarks${queryString ? `?${queryString}` : ''}`;
    
    const { API_BASE_URL } = await import('@/config/api');
    const fullUrl = `${API_BASE_URL}${endpoint}`;
    
    logPayment(orderid, 'INFO', 'API Call: ReserveBooking', { 
      endpoint,
      fullUrl,
      method: 'POST',
      params: {
        cinemaId,
        showId,
        referenceNo,
        membershipId,
        transactionNo,
        cardType,
        authorizeId,
        remarks
      }
    });
    
    // Use apiRequest to handle headers manually
    const { apiRequest } = await import('@/services/api/client');
    
    try {
      const options = {
        method: 'POST'
      };
      
      // If we have a token, add it to headers
      if (token) {
        options.headers = {
          'Authorization': `Bearer ${token}`
        };
        logPayment(orderid, 'DEBUG', 'Using stored auth token for API call');
      } else {
        logPayment(orderid, 'DEBUG', 'No stored auth token available, using default connection');
      }
      
      const data = await apiRequest(endpoint, options);
      
      logPayment(orderid, 'INFO', 'API Success: ReserveBooking', data);
      // Clean up stored booking details after successful reservation
      deleteBookingDetails(orderid);
      return { success: true, data };
    } catch (apiError) {
      logPayment(orderid, 'ERROR', 'API Failed: ReserveBooking', { 
        error: `ReserveBooking failed: ${apiError.status || 'Unknown'} ${apiError.message}`,
        response: {
          status: apiError.status,
          message: apiError.message,
          data: apiError.data
        }
      });
      return { success: false, error: apiError.message || apiError };
    }
  } catch (error) {
    logPayment(orderid, 'ERROR', 'ReserveBooking EXCEPTION', { 
      error: error.message, 
      stack: error.stack 
    });
    return { success: false, error: error.message };
  }
}

/**
 * Call CancelBooking API
 */
async function callCancelBooking(orderid, returnData) {
  logPayment(orderid, 'INFO', 'Step: callCancelBooking - START', {
    orderid,
    tranID: returnData.tranID,
    status: returnData.status,
    error_desc: returnData.error_desc
  });
  
  try {
    // Extract booking details from multiple sources
    let cinemaId = returnData.cinemaId || '';
    let showId = returnData.showId || '';
    let referenceNo = returnData.referenceNo || '';
    let token = '';
    
    logPayment(orderid, 'DEBUG', 'Initial extraction from returnData', {
      cinemaId,
      showId,
      referenceNo
    });
    
    // Always try to retrieve token from storage if available
    const storedDetails = getBookingDetails(orderid);
    if (storedDetails) {
      logPayment(orderid, 'DEBUG', 'Found stored details', { hasToken: !!storedDetails.token });
      // Only overwrite if missing from returnData
      cinemaId = cinemaId || storedDetails.cinemaId;
      showId = showId || storedDetails.showId;
      referenceNo = referenceNo || storedDetails.referenceNo;
      token = storedDetails.token || '';
    } else {
      logPayment(orderid, 'DEBUG', 'No stored details found');
    }
    
    // Try to extract from returnUrl
    if ((!cinemaId || !showId || !referenceNo) && returnData.returnUrl) {
      logPayment(orderid, 'DEBUG', 'Attempting to extract from returnUrl', { returnUrl: returnData.returnUrl });
      try {
        const returnUrl = new URL(returnData.returnUrl);
        cinemaId = returnUrl.searchParams.get('cinemaId') || cinemaId;
        showId = returnUrl.searchParams.get('showId') || showId;
        referenceNo = returnUrl.searchParams.get('referenceNo') || referenceNo;
        logPayment(orderid, 'DEBUG', 'Extracted from returnUrl', { cinemaId, showId, referenceNo });
      } catch (e) {
        logPayment(orderid, 'WARN', 'Failed to parse returnUrl', { error: e.message });
      }
    }
    
    // Validate required parameters
    if (!cinemaId || !showId || !referenceNo) {
      logPayment(orderid, 'ERROR', 'Missing booking details for CancelBooking', {
        cinemaId,
        showId,
        referenceNo,
        returnData
      });
      return { success: false, error: 'Missing booking details (cinemaId, showId, or referenceNo)' };
    }
    
    const transactionNo = returnData.tranID || '';
    const cardType = returnData.channel || 'card';
    const remarks = `Payment failed - ${returnData.error_desc || 'Unknown error'}`;
    
    logPayment(orderid, 'DEBUG', 'Prepared API parameters', {
      cinemaId,
      showId,
      referenceNo,
      transactionNo,
      cardType,
      remarks
    });
    
    // Build query parameters
    const queryParams = new URLSearchParams();
    if (transactionNo) queryParams.append('TransactionNo', transactionNo);
    if (cardType) queryParams.append('CardType', cardType);
    if (remarks) queryParams.append('Remarks', remarks);
    
    const queryString = queryParams.toString();
    
    // API expects: /Booking/CancelBooking/{CinemaID}/{ShowID}/{ReferenceNo}/TransactionNo/CardType/Remarks?params
    // Note the literal text "TransactionNo/CardType/Remarks" in the path
    const endpoint = `/Booking/CancelBooking/${cinemaId}/${showId}/${referenceNo}/TransactionNo/CardType/Remarks${queryString ? `?${queryString}` : ''}`;
    
    const { API_BASE_URL } = await import('@/config/api');
    const fullUrl = `${API_BASE_URL}${endpoint}`;
    
    logPayment(orderid, 'INFO', 'API Call: CancelBooking', { 
      endpoint,
      fullUrl,
      method: 'POST',
      params: {
        cinemaId,
        showId,
        referenceNo,
        transactionNo,
        cardType,
        remarks
      }
    });
    
    // Use apiRequest to handle headers manually
    const { apiRequest } = await import('@/services/api/client');
    
    try {
      const options = {
        method: 'POST'
      };
      
      // If we have a token, add it to headers
      if (token) {
        options.headers = {
          'Authorization': `Bearer ${token}`
        };
        logPayment(orderid, 'DEBUG', 'Using stored auth token for API call');
      } else {
        logPayment(orderid, 'DEBUG', 'No stored auth token available, using default connection');
      }
      
      const data = await apiRequest(endpoint, options);
      
      logPayment(orderid, 'INFO', 'API Success: CancelBooking', data);
      // Clean up stored booking details after cancellation
      deleteBookingDetails(orderid);
      return { success: true, data };
    } catch (apiError) {
      logPayment(orderid, 'ERROR', 'API Failed: CancelBooking', { 
        error: `CancelBooking failed: ${apiError.status || 'Unknown'} ${apiError.message}`,
        response: {
          status: apiError.status,
          message: apiError.message,
          data: apiError.data
        }
      });
      return { success: false, error: apiError.message || apiError };
    }
  } catch (error) {
    logPayment(orderid, 'ERROR', 'CancelBooking EXCEPTION', { 
      error: error.message, 
      stack: error.stack 
    });
    return { success: false, error: error.message };
  }
}

async function handleReturn(request) {
  try {
    // Get payment data from query params (GET) or form data (POST)
    const { searchParams } = new URL(request.url);
    const returnData = {};
    
    // For GET requests, use search params
    searchParams.forEach((value, key) => {
      returnData[key] = value;
    });

    // For POST requests, also check form data
    try {
      const formData = await request.formData();
      for (const [key, value] of formData.entries()) {
        returnData[key] = value;
      }
    } catch (e) {
      // Not form data, continue with search params
    }

    console.log('[Payment Return] Received return data:', returnData);

    const {
      amount,
      orderid,
      tranID,
      domain,
      status,
      appcode,
      paydate,
      currency,
      skey,
      error_code,
      error_desc,
      channel
    } = returnData;

    // Log the payment return
    if (orderid) {
      logPayment(orderid, 'INFO', 'Payment Return Received', {
        status,
        tranID,
        amount,
        channel,
        error_desc: error_desc || 'N/A'
      });
    }

    // Verify signature
    const isValidSignature = verifyReturnSignature(returnData);
    
    if (!isValidSignature) {
      console.error('[Payment Return] Invalid signature - setting status to -1');
      if (orderid) {
        logPayment(orderid, 'ERROR', 'Invalid signature verification');
        
        await savePaymentLogDB({
            orderid,
            status: status || '',
            amount,
            currency,
            channel,
            method: request.method,
            returnData,
            isSuccess: false,
            remarks: 'Invalid Signature',
            request
        });
      }
      // Invalid transaction - set status to -1 as per documentation
      return NextResponse.redirect(
        new URL(`/payment/failed?error=invalid_signature&orderid=${orderid || ''}`, request.url)
      );
    }

    if (orderid) {
      logPayment(orderid, 'INFO', 'Signature verified successfully');
    }
    
    // Process based on status
    // Status '00' means success
    if (status === '00') {
      // Payment successful
      console.log(`[Payment Return] Payment successful - Order: ${orderid}, Transaction: ${tranID}`);

      const referenceNo = extractReferenceNo(orderid, returnData);
      let order = referenceNo ? await prisma.order.findUnique({ where: { referenceNo } }) : null;

      let reserveResult = { success: !!order?.reserve_ticket };

      await withLock(referenceNo || orderid, async () => {
        const latestOrder = referenceNo
          ? await prisma.order.findUnique({ where: { referenceNo } })
          : null;
        if (latestOrder) order = latestOrder;

        if (!latestOrder || !latestOrder.reserve_ticket) {
          reserveResult = await callReserveBooking(orderid, returnData);

          if (reserveResult.success) {
            logPayment(orderid, 'INFO', 'ReserveBooking completed successfully');
          } else {
            logPayment(orderid, 'WARN', 'ReserveBooking failed', {
              error: reserveResult.error
            });
            if (latestOrder) {
              sendAdminBookingFailureAlert(latestOrder, reserveResult.error).catch(err =>
                console.error('[Payment Return] Failed to send admin alert email:', err)
              );
            }
          }
        } else {
          reserveResult = { success: true };
          logPayment(orderid, 'INFO', 'ReserveBooking skipped - already reserved');
        }
      });

      // Update the one order row for this referenceNo (orderid is CHEZC5FH_xxx, referenceNo is CHEZC5FH)
      if (referenceNo) {
        try {
          await prisma.order.update({
             where: { referenceNo },
             data: {
                 orderId: orderid,
                 paymentStatus: 'PAID',
                 status: reserveResult.success ? 'CONFIRMED' : 'PENDING',
                 transactionNo: tranID,
                 paymentMethod: channel || undefined,
                 reserve_ticket: reserveResult.success,
                 cancel_ticket: reserveResult.success ? false : undefined,
             }
          });
          logPayment(orderid, 'INFO', `Database updated: PAID/${reserveResult.success ? 'CONFIRMED' : 'PENDING'}`, { referenceNo });
        } catch (dbErr) {
          console.error('[Payment Return] DB Update Error:', dbErr);
          logPayment(orderid, 'WARN', 'Database update failed', { error: dbErr.message });
        }
      }

      // Extract card type from channel
      let cardType = 'card';
      if (channel) {
        if (channel.includes('credit') || channel.includes('Credit')) {
          cardType = 'credit';
        } else if (channel.includes('master') || channel.includes('Master')) {
          cardType = 'master';
        } else if (channel.includes('visa') || channel.includes('Visa')) {
          cardType = 'visa';
        } else {
          cardType = channel.toLowerCase();
        }
      }

      await savePaymentLogDB({
            orderid,
            referenceNo: reserveResult.data?.referenceNo || referenceNo,
            transactionNo: tranID,
            status,
            amount,
            currency,
            channel,
            method: request.method,
            returnData,
            isSuccess: true,
            remarks: reserveResult.success ? 'Payment Success. Booking Reserved.' : `Payment Success but ReserveBooking Failed: ${reserveResult.error}`,
            request
      });

      if (!reserveResult.success) {
        logPayment(orderid, 'WARN', 'Redirecting to booking_failed page because ReserveBooking failed');
        return NextResponse.redirect(
          new URL(`/payment/failed?orderid=${encodeURIComponent(orderid)}&error=booking_failed&tranID=${encodeURIComponent(tranID || '')}`, request.url)
        );
      }

      // Redirect to success page with all payment details
      logPayment(orderid, 'INFO', 'Redirecting to success page');
      return NextResponse.redirect(
        new URL(`/payment/success?orderid=${orderid}&tranID=${tranID}&status=${status}&amount=${amount}&currency=${currency}&channel=${channel || ''}&cardType=${cardType}`, request.url)
      );
    } else {
      // Payment failed — do NOT call CancelBooking here so user can retry within 15-min lock window.
      // Expired unpaid bookings are safely cleaned up by release-locked-seats cron.
      console.log(`[Payment Return] Payment failed - Order: ${orderid}, Status: ${status}, Error: ${error_desc || 'Unknown'}`);

      try {
          const referenceNo = extractReferenceNo(orderid, returnData);
          const order = referenceNo ? await prisma.order.findUnique({ where: { referenceNo } }) : null;
          if (order && order.orderId === orderid && order.paymentStatus !== 'PAID' && !order.reserve_ticket && !order.cancel_ticket) {
            await prisma.order.update({
              where: { id: order.id },
              data: { paymentStatus: 'FAILED' },
            });
          }
          logPayment(orderid, 'INFO', 'Database updated: FAILED (seats kept locked for retry window)', { referenceNo });
      } catch (dbErr) {
          console.error('[Payment Return] DB Update Error:', dbErr);
          logPayment(orderid, 'WARN', 'Database update failed', { error: dbErr.message });
      }

      // Extract card type from channel if available
      let cardType = 'card';
      if (channel) {
        cardType = channel.toLowerCase();
      }

      // Redirect to failure page
      logPayment(orderid, 'INFO', 'Redirecting to failed page');

      await savePaymentLogDB({
            orderid,
            referenceNo: extractReferenceNo(orderid, returnData),
            transactionNo: tranID,
            status,
            amount,
            currency,
            channel,
            method: request.method,
            returnData,
            isSuccess: false,
            remarks: `Payment Failed. Status: ${status}. Error: ${error_desc || 'Unknown'}.`,
            request
      });

      return NextResponse.redirect(
        new URL(`/payment/failed?orderid=${orderid}&status=${status}&error_code=${error_code || ''}&error_desc=${encodeURIComponent(error_desc || 'Payment failed')}&tranID=${tranID || ''}&cardType=${cardType}`, request.url)
      );
    }
  } catch (error) {
    console.error('[Payment Return] Error processing return:', error);
    return NextResponse.redirect(
      new URL('/payment/failed?error=processing_error', request.url)
    );
  }
}

