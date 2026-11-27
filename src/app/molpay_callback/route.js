// app/api/molpay_callback/route.js

import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import {
  writeMolpayLog,
  savePaymentLogDB,
  verifyReturnSignature,
  acknowledgeResponse,
  callReserveBooking,
  extractReferenceNo,
} from "@/utils/molpay";
import { sendAdminBookingFailureAlert } from "@/utils/email";
import { withLock } from "@/utils/mutex";

import fs from "fs";
import path from "path";

/**
 * Write callback logs into one file
 */
function writeCallbackLog(data) {
  try {
    const logDir = path.join(process.cwd(), "logs");

    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }

    const logFile = path.join(logDir, "molpay_callback.log");

    const logData =
      "\n===============================\n" +
      `TIME: ${new Date().toISOString()}\n` +
      JSON.stringify(data, null, 2) +
      "\n";

    fs.appendFileSync(logFile, logData);
  } catch (err) {
    console.error("Callback log error:", err);
  }
}

export async function POST(request) {
  return handleCallback(request);
}

export async function GET(request) {
  return handleCallback(request);
}

async function handleCallback(request) {
  try {

    const returnData = {};

    const url = new URL(request.url);

    // Capture headers
    const headers = Object.fromEntries(request.headers.entries());

    // Capture query params
    const queryParams = Object.fromEntries(url.searchParams.entries());

    // Capture raw body
    const rawBody = await request.clone().text().catch(() => "");

    // 1️⃣ GET query params
    url.searchParams.forEach((value, key) => {
      returnData[key] = value;
    });

    // 2️⃣ POST form or JSON
    if (request.method === "POST") {

      const contentType = request.headers.get("content-type") || "";

      if (
        contentType.includes("application/x-www-form-urlencoded") ||
        contentType.includes("multipart/form-data")
      ) {
        const formData = await request.formData().catch(() => null);
        if (formData) {
          for (const [k, v] of formData.entries()) {
            returnData[k] = v;
          }
        }
        
        // Fallback: If formData failed or was empty, parse rawBody
        if (Object.keys(returnData).length === 0 && rawBody) {
          const params = new URLSearchParams(rawBody);
          const obj = Object.fromEntries(params.entries());
          Object.assign(returnData, obj);
        }
      } else if (contentType.includes("application/json")) {
        const jsonBody = await request.json().catch(() => ({}));
        Object.assign(returnData, jsonBody);
      } else {
        // fallback parsing for unknown content types
        const params = new URLSearchParams(rawBody);
        const obj = Object.fromEntries(params.entries());
        if (Object.keys(obj).length) {
          Object.assign(returnData, obj);
        }
      }
    }

    // If request contains no transaction parameters (e.g. gateway health-check ping), acknowledge quietly
    if (Object.keys(returnData).length === 0) {
      return acknowledgeResponse();
    }

    const orderid = returnData.orderid || `unknown_${Date.now()}`;

    // Verify signature
    const isValidSignature = verifyReturnSignature(returnData);

    const SUCCESS_STATUSES = ["00"];

    const finalStatus =
      SUCCESS_STATUSES.includes(returnData.status) && isValidSignature
        ? "PAID"
        : returnData.status;

    let isSuccess = false;

    if (finalStatus === "PAID" || SUCCESS_STATUSES.includes(returnData.status)) {
      isSuccess = true;
    }

    // Save payment log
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
      isSuccess,
      remarks: isSuccess
        ? "Payment successful (callback)"
        : "Payment failed (callback)",
      request
    });

    /**
     * Find Order
     */
    let order = await prisma.order.findUnique({
      where: { orderId: orderid }
    });

    if (!order) {

      const refFromOrder = orderid.split("_")[0];

      const targetRef =
        returnData.referenceNo ||
        returnData.refno ||
        refFromOrder;

      if (targetRef) {

        console.log(
          `[Callback] Order ${orderid} not found, trying Reference No: ${targetRef}`
        );

        order = await prisma.order.findFirst({
          where: { referenceNo: targetRef },
          orderBy: { createdAt: "desc" }
        });

        if (order) {
          if (order.paymentStatus !== "PAID") {
            if (finalStatus === "PAID" || finalStatus === "00" || returnData.status === "00") {
              order = await prisma.order.update({
                where: { id: order.id },
                data: { orderId: orderid }
              });
            } else {
              console.warn(`[Callback] Ignoring FAILED callback for old OrderID: ${orderid}. Current DB OrderID is ${order.orderId}`);
              order = null; // Do not apply old failures to the current active order
            }
          } else {
             // Order is already PAID, don't overwrite its ID with an old mismatched callback
             order = null;
          }
        }
      }
    }

    /**
     * Update order
     */
    if (order) {

      returnData.storedDetails = {
        token: order.token || "",
        cinemaId: order.cinemaId || "",
        showId: order.showId || "",
        referenceNo: order.referenceNo || ""
      };

      let updateData = {
        transactionNo: returnData.tranID
      };

      if (finalStatus === "PAID" || finalStatus === "00") {
        let reserveSuccess = !!order.reserve_ticket;
        updateData.paymentStatus = "PAID";
        if (returnData.channel) updateData.paymentMethod = returnData.channel;

        if (order.membershipId) {
          returnData.membershipId = order.membershipId;
        }

        await withLock(order.referenceNo || orderid, async () => {
          // Re-fetch order to ensure we have the latest reserve_ticket status
          const currentOrder = await prisma.order.findUnique({
            where: { id: order.id },
            select: { reserve_ticket: true }
          });

          if (!currentOrder?.reserve_ticket) {
            const reserveResult = await callReserveBooking(
              orderid,
              returnData.tranID,
              returnData.channel,
              returnData.appcode,
              returnData
            );

            if (reserveResult.success) {
              reserveSuccess = true;
              updateData.reserve_ticket = true;
              updateData.cancel_ticket = false;
            } else {
              reserveSuccess = false;
              console.error(`[MOLPay Callback] ReserveBooking failed for PAID order ${order.orderId}:`, reserveResult.error);

              // Fire and forget email to admin
              sendAdminBookingFailureAlert(order, reserveResult.error).catch(err =>
                console.error("[MOLPay Callback] Failed to send admin alert email:", err)
              );
            }
          } else {
            // Already reserved, keep the flag
            reserveSuccess = true;
            updateData.reserve_ticket = true;
            updateData.cancel_ticket = false;
          }
        });

        updateData.status = reserveSuccess ? "CONFIRMED" : "PENDING";

      } else if (finalStatus === "22") {

        if (order.paymentStatus !== "PAID" && !order.reserve_ticket && order.orderId === orderid) {
          updateData.paymentStatus = "PENDING";
          updateData.status = "PENDING";
        }

      } else {

        // Do NOT call CancelBooking immediately on a failed payment attempt:
        // the user may retry another payment method within the 15-minute lock window.
        // Expired unpaid bookings are safely cleaned up by the release-locked-seats cron.
        if (
          order.orderId === orderid &&
          order.paymentStatus !== "PAID" &&
          !order.reserve_ticket &&
          !order.cancel_ticket
        ) {
          updateData.paymentStatus = "FAILED";
        }
      }

      if (Object.keys(updateData).length > 1 || updateData.paymentStatus || updateData.reserve_ticket) {
        await prisma.order.update({
          where: { id: order.id },
          data: updateData
        });
      }

    } else {

      console.warn(`[Callback] Order not found for OrderID: ${orderid}`);

    }

    return acknowledgeResponse();

  } catch (error) {

    console.error("[MOLPay Callback] Error", error);

    writeCallbackLog({
      error: error.message,
      stack: error.stack
    });

    return acknowledgeResponse();
  }
}