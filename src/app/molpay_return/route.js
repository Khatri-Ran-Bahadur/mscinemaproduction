// app/api/molpay_return/route.ts
import { NextResponse } from 'next/server';
import { writeMolpayLog, savePaymentLogDB, verifyReturnSignature, callReserveBooking, createRedirectResponse, extractReferenceNo } from '@/utils/molpay';
import { sendAdminBookingFailureAlert } from '@/utils/email';
import { withLock } from '@/utils/mutex';
import prisma from '@/lib/prisma';

export async function GET(request) { return handleReturn(request); }
export async function POST(request) { return handleReturn(request); }

async function handleReturn(request) {
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL;
  let orderid = 'unknown';
  try {
    const url = new URL(request.url);
    const returnData = {};
    url.searchParams.forEach((v, k) => returnData[k] = v);
    if (request.method === 'POST') {
      const formData = await request.formData().catch(() => null);
      if (formData) for (const [k, v] of formData.entries()) returnData[k] = v;
    }

    orderid = returnData.orderid || `unknown_${Date.now()}`;
    // writeMolpayLog(orderid,'RETURN',returnData);

    const isValidSignature = verifyReturnSignature(returnData);
    const SUCCESS_STATUSES = ['00'];
    let finalStatus = SUCCESS_STATUSES.includes(returnData.status) && isValidSignature ? 'PAID' : returnData.status;

    // Save payment log
    let isSuccess = false;
    if (finalStatus === 'PAID' || SUCCESS_STATUSES.includes(returnData.status)) {
      isSuccess = true;
    }
    await savePaymentLogDB({
      orderid,
      referenceNo: extractReferenceNo(orderid, returnData),
      transactionNo: returnData.tranID || null,
      status: finalStatus,
      amount: returnData.amount || null,
      currency: returnData.currency || null,
      channel: returnData.channel || null,
      method: request.method,
      returnData,
      isSuccess: isSuccess,
      remarks: isSuccess ? 'Payment successful (return)' : 'Payment failed (return)',
      request
    });

    // Check existing order
    let order = await prisma.order.findUnique({
      where: { orderId: orderid }
    });
    if (!order) {
      const refFromOrder = orderid.split('_')[0];
      const targetRef = returnData.referenceNo || returnData.refno || refFromOrder;

      if (targetRef) {
        order = await prisma.order.findFirst({
          where: { referenceNo: targetRef },
          orderBy: { createdAt: 'desc' }
        });

        if (order) {
          if (order.paymentStatus !== 'PAID') {
            if (finalStatus === 'PAID' || finalStatus === '00' || returnData.status === '00') {
              order = await prisma.order.update({
                where: { id: order.id },
                data: { orderId: orderid }
              });
            } else {
              console.warn(`[Return] Ignoring FAILED return for old OrderID: ${orderid}. Current DB OrderID is ${order.orderId}`);
              order = null; // Do not apply old failures to the current active order
            }
          } else {
            // Already paid, do not override with an old order id
            order = null;
          }
        }
      }
    }
    if (!order) return createRedirectResponse(`${baseUrl}payment/failed?orderid=${encodeURIComponent(orderid)}&error=order_not_found`);

    // Inject order details for API calls
    returnData.storedDetails = {
      token: order.token || '',
      cinemaId: order.cinemaId || '',
      showId: order.showId || '',
      referenceNo: order.referenceNo || ''
    };

    // ReserveBooking (never CancelBooking on gateway failure so user can retry within lock window)
    let reserveSuccess = !!order.reserve_ticket;

    if (finalStatus === '00' || finalStatus === 'PAID') {
      let updateData = { paymentStatus: 'PAID', transactionNo: returnData.tranID };
      if (returnData.channel) updateData.paymentMethod = returnData.channel;
      let updated = false;

      if (order.membershipId) {
        returnData.membershipId = order.membershipId;
      }

      // 1. Reserve Booking
      await withLock(order.referenceNo || orderid, async () => {
        const currentOrder = await prisma.order.findUnique({
          where: { id: order.id },
          select: { reserve_ticket: true }
        });

        if (!currentOrder?.reserve_ticket) {
          const reserveResult = await callReserveBooking(orderid, returnData.tranID, returnData.channel, returnData.appcode, returnData);
          if (reserveResult.success) {
            reserveSuccess = true;
            updateData.reserve_ticket = true;
            updateData.cancel_ticket = false;
            updated = true;
          } else {
            reserveSuccess = false;
            console.error(`[MOLPay Return] ReserveBooking failed for PAID order ${order.orderId}:`, reserveResult.error);
            updated = true;

            // Fire and forget email to admin
            sendAdminBookingFailureAlert(order, reserveResult.error).catch(err =>
              console.error("[MOLPay Return] Failed to send admin alert email:", err)
            );
          }
        } else {
          reserveSuccess = true;
        }
      });

      updateData.status = reserveSuccess ? 'CONFIRMED' : 'PENDING';

      // Commit updates if any flags changed or if we need to confirm payment status
      if (updated || order.paymentStatus !== 'PAID' || order.status !== updateData.status) {
        await prisma.order.update({
          where: { id: order.id },
          data: updateData
        });
      }

    } else if (finalStatus === '22') {
      if (order.paymentStatus !== 'PAID' && !order.reserve_ticket && order.orderId === orderid) {
        await prisma.order.update({
          where: { id: order.id },
          data: { paymentStatus: 'PENDING', status: 'PENDING', transactionNo: returnData.tranID }
        });
      }
    } else {
      // Do NOT call CancelBooking here so user can retry another payment method within the 15-min lock window.
      // Expired unpaid bookings are safely cleaned up by release-locked-seats cron.
      if (
        order.orderId === orderid &&
        order.paymentStatus !== 'PAID' &&
        !order.reserve_ticket &&
        !order.cancel_ticket
      ) {
        await prisma.order.update({
          where: { id: order.id },
          data: {
            paymentStatus: 'FAILED',
            transactionNo: returnData.tranID || order.transactionNo
          }
        });
      }
    }

    if (finalStatus === '00' || finalStatus === 'PAID') {
      if (reserveSuccess) {
        return createRedirectResponse(`${baseUrl}payment/success?orderid=${encodeURIComponent(orderid)}`);
      }
      return createRedirectResponse(`${baseUrl}payment/failed?orderid=${encodeURIComponent(orderid)}&error=booking_failed`);
    } else if (returnData.status === '22') {
      return createRedirectResponse(`${baseUrl}payment/pending?orderid=${encodeURIComponent(orderid)}`);
    } else {
      return createRedirectResponse(`${baseUrl}payment/failed?orderid=${encodeURIComponent(orderid)}&error=payment_failed`);
    }

  }
  catch (e) {
    console.error('[MOLPay Return] Error', e);
    return createRedirectResponse(`${baseUrl}payment/failed?orderid=${encodeURIComponent(orderid)}&error=processing_error`);
  }
}
