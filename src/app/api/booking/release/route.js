
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { queryPaymentStatus, callReserveBooking, findPaidPaymentLog } from '@/utils/molpay';
import { API_CONFIG } from '@/config/api';

export async function POST(request) {
  try {
    const body = await request.json();
    const { cinemaId, showId, referenceNo, orderId, type, force = false } = body;

    if (!cinemaId || !showId || !referenceNo) {
      return NextResponse.json({ error: 'Missing required parameters' }, { status: 400 });
    }

    console.log(`[Safe Release] Request for Ref: ${referenceNo}, Order: ${orderId}, Type: ${type}, Force: ${force}`);

    let shouldRelease = true;
    let orderRecord = null;

    // Always look up existing order & paid logs so we NEVER release a PAID booking even when force=true
    if (orderId) {
      orderRecord = await prisma.order.findUnique({
        where: { orderId: orderId }
      });
    }
    if (!orderRecord) {
      orderRecord = await prisma.order.findUnique({
        where: { referenceNo: referenceNo },
      });
    }

    const paidLog = await findPaidPaymentLog(referenceNo);
    if (orderRecord?.paymentStatus === 'PAID' || orderRecord?.reserve_ticket || paidLog) {
      console.log(`[Safe Release] Order for ${referenceNo} is already PAID/reserved. Blocking release.`);
      shouldRelease = false;
      if (orderRecord && orderRecord.paymentStatus !== 'PAID') {
        orderRecord = await prisma.order.update({
          where: { id: orderRecord.id },
          data: {
            paymentStatus: 'PAID',
            transactionNo: paidLog?.transactionNo || orderRecord.transactionNo,
            paymentMethod: paidLog?.channel || orderRecord.paymentMethod || 'Fiuu',
          },
        });
      }
    }

    // If force is true (and not PAID), we skip gateway pending checks and release
    if (!force && shouldRelease) {
      // 2. Check payment status
      if (orderRecord && orderRecord.orderId) {
          // Verify with Fiuu Query API
          const fiuuStatus = await queryPaymentStatus(orderRecord.orderId, orderRecord.totalAmount.toString());
          
          if (fiuuStatus.status === '00') {
            console.log(`[Safe Release] Fiuu confirms PAID for ${orderRecord.orderId}. Reserving.`);
            shouldRelease = false;
            
            // Sync DB with Fiuu's truth
            orderRecord = await prisma.order.update({
              where: { id: orderRecord.id },
              data: { 
                paymentStatus: 'PAID', 
                transactionNo: fiuuStatus.tranID,
                paymentMethod: fiuuStatus.raw?.Channel || fiuuStatus.raw?.channel || 'Fiuu'
              }
            });
          } else if (fiuuStatus.status === '22') {
            console.log(`[Safe Release] Fiuu confirms PENDING for ${orderRecord.orderId}. Skipping release.`);
            // When pending, we don't want to release, but we also can't reserve.
            // Returning early with a specific message.
            return NextResponse.json({ 
                success: true, 
                message: 'Payment is currently PENDING at gateway. Skipping release action.', 
                action: 'PENDING_SKIPPED' 
            });
          }
      }
    }

    // 3. Action Logic
    if (!shouldRelease && orderRecord) {
      if (orderRecord.reserve_ticket) {
        return NextResponse.json({ success: true, message: 'Booking already reserved.', action: 'RESERVED' });
      }
      // Attempt Reservation instead of Release
      const reserveResult = await callReserveBooking(
        orderRecord.orderId,
        orderRecord.transactionNo || orderRecord.orderId,
        orderRecord.paymentMethod || 'Online',
        '',
        {
          cinemaId: orderRecord.cinemaId,
          showId: orderRecord.showId,
          referenceNo: orderRecord.referenceNo,
          membershipId: '0',
          storedDetails: { token: orderRecord.token }
        }
      );

      if (reserveResult.success) {
        await prisma.order.update({
          where: { id: orderRecord.id },
          data: { reserve_ticket: true, status: 'CONFIRMED' }
        });
        return NextResponse.json({ success: true, message: 'Payment found. Booking reserved instead of releasing.', action: 'RESERVED' });
      } else {
        return NextResponse.json({ success: false, error: reserveResult.error, action: 'RESERVE_FAILED', message: 'Payment confirmed but Cinema system failed to reserve.' });
      }
    }

    // 3. If we reached here, it's safe to release (or no order found)
    if (shouldRelease) {
      const endpoint = type === 'confirmed' 
        ? `/Booking/ReleaseConfirmedLockedSeats/${cinemaId}/${showId}/${referenceNo}`
        : `/Booking/ReleaseLockedSeats/${cinemaId}/${showId}/${referenceNo}`;
      
      const headers = { 'Content-Type': 'application/json' };
      if (orderRecord?.token) {
        headers['Authorization'] = `Bearer ${orderRecord.token}`;
      }

      const releaseResp = await fetch(`${API_CONFIG.API_BASE_URL}${endpoint}`, {
        method: 'POST',
        headers
      });

      if (releaseResp.ok) {
        // Update DB status if order existed
        if (orderRecord) {
           await prisma.order.update({
             where: { id: orderRecord.id },
             data: { status: 'CANCELLED', paymentStatus: 'FAILED', cancel_ticket: true }
           }).catch(() => {});
        }
        return NextResponse.json({ success: true, message: 'Seats released successfully', action: 'RELEASED' });
      } else {
        const errText = await releaseResp.text();
        return NextResponse.json({ success: false, error: `Cinema API error: ${errText}`, action: 'RELEASE_FAILED' }, { status: releaseResp.status });
      }
    }

    return NextResponse.json({ error: 'Unexpected flow' }, { status: 500 });

  } catch (error) {
    console.error('[Safe Release] Error:', error);
    return NextResponse.json({ error: error.message || 'Internal server error' }, { status: 500 });
  }
}
