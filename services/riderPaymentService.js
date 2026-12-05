import mongoose from "mongoose";
import Razorpay from "razorpay";
import Order from "../Models/Order.js";
import RiderOrderTask from "../Models/RiderOrderTask.js";
import RiderPaymentCollection from "../Models/RiderPaymentCollection.js";
import { deleteCache, deleteCacheByPattern } from "./cache.service.js";
import { logRiderActivity } from "./riderAuditService.js";
import { emitLogisticsEvent } from "../socket.js";

function tryGetOptionalRazorpayClient() {
  const keyId = process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID;
  const keySecret =
    process.env.RAZORPAY_KEY_SECRET || process.env.VITE_RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) return null;
  try {
    return new Razorpay({ key_id: keyId, key_secret: keySecret });
  } catch {
    return null;
  }
}

export async function cancelPendingRiderPaymentCollections({
  orderId = null,
  taskId = null,
  reason = "Order cancelled or rider task reassigned",
  session = null,
}) {
  const query = {
    collectionStatus: { $in: ["QR_CREATED", "PENDING"] },
  };
  if (taskId) query.taskId = taskId;
  else if (orderId) query.orderId = orderId;
  else return 0;

  const opts = session ? { session } : {};
  const openCols = await RiderPaymentCollection.find(query, null, opts);
  if (openCols.length === 0) return 0;

  const client = tryGetOptionalRazorpayClient();
  for (const col of openCols) {
    if (client && col.razorpayQrId && typeof client.qrCode?.close === "function") {
      try {
        await client.qrCode.close(col.razorpayQrId);
      } catch {
        // Ignore if already closed/expired
      }
    }
    col.collectionStatus = "CANCELLED";
    col.failureReason = reason;
    await col.save(opts);
  }

  return openCols.length;
}

async function flagPostLifecyclePaymentForRefund({
  collection,
  paymentId = "",
  capturedRupees = 0,
  gatewayPayload = {},
  dedupeEventId = null,
  reason = "Payment captured after order cancellation or QR expiry/reassignment — refund required.",
}) {
  const now = new Date();
  const update = {
    $set: {
      collectionStatus: "REFUND_REQUIRED",
      verificationStatus: "REFUND_REQUIRED",
      amountCollected: capturedRupees,
      ...(paymentId ? { razorpayPaymentId: paymentId } : {}),
      paymentReference: paymentId || collection.razorpayQrId,
      failureReason: reason,
      gatewayPayload,
      verifiedAt: now,
      reconciliationStatus: "PENDING_RECONCILIATION",
    },
  };
  if (dedupeEventId) {
    update.$addToSet = { webhookEventIds: dedupeEventId };
  }

  const flagged = await RiderPaymentCollection.findByIdAndUpdate(
    collection._id,
    update,
    { new: true }
  );

  await logRiderActivity({
    riderId: collection.riderId,
    actorType: "WEBHOOK",
    action: "PAYMENT_REFUND_REQUIRED",
    entityType: "PAYMENT_COLLECTION",
    entityId: collection.collectionId,
    orderId: collection.orderId,
    taskId: collection.taskId,
    message: `REFUND REQUIRED: Razorpay captured ₹${capturedRupees} (${paymentId || collection.razorpayQrId}) for Order ${collection.orderNumber}: ${reason}`,
  });

  emitLogisticsEvent({
    riderObjectId: collection.riderId,
    taskObjectId: collection.taskId,
    riderEvent: "payment:failed",
    adminEvent: "payment:refund-required",
    taskEvent: "payment:failed",
    payload: {
      collectionId: collection.collectionId,
      orderId: String(collection.orderId),
      orderNumber: collection.orderNumber,
      razorpayQrId: collection.razorpayQrId,
      razorpayPaymentId: paymentId,
      status: "REFUND_REQUIRED",
      reason,
    },
  });

  return flagged;
}

export async function reconcileRiderRazorpayWebhook({ event, eventId = "" }) {
  const eventName = event?.event;
  if (
    !["payment.captured", "qr_code.credited", "qr_code.closed", "payment.failed"].includes(
      eventName
    )
  ) {
    return { handledRiderCollection: false };
  }

  const paymentEntity = event?.payload?.payment?.entity || null;
  const qrEntity = event?.payload?.qr_code?.entity || null;

  const qrId =
    qrEntity?.id || paymentEntity?.qr_code_id || paymentEntity?.notes?.razorpay_qr_id || "";
  const paymentAttemptId =
    paymentEntity?.notes?.payment_attempt_id || qrEntity?.notes?.payment_attempt_id || "";
  const internalOrderId =
    paymentEntity?.notes?.internal_order_id || qrEntity?.notes?.internal_order_id || "";
  const orderNumber =
    paymentEntity?.notes?.order_number || qrEntity?.notes?.order_number || "";
  const sourceTag = paymentEntity?.notes?.source || qrEntity?.notes?.source || "";

  let collection = null;
  if (qrId) {
    collection = await RiderPaymentCollection.findOne({ razorpayQrId: qrId }).sort({
      createdAt: -1,
    });
  }

  if (!collection && paymentAttemptId) {
    collection = await RiderPaymentCollection.findOne({ paymentAttemptId }).sort({
      createdAt: -1,
    });
  }

  if (!collection && sourceTag === "zusko_rider_collection") {
    if (internalOrderId && mongoose.isValidObjectId(internalOrderId)) {
      collection = await RiderPaymentCollection.findOne({
        orderId: internalOrderId,
        paymentMethod: { $in: ["UPI_QR", "RAZORPAY_QR"] },
      }).sort({ createdAt: -1 });
    } else if (orderNumber) {
      collection = await RiderPaymentCollection.findOne({
        orderNumber,
        paymentMethod: { $in: ["UPI_QR", "RAZORPAY_QR"] },
      }).sort({ createdAt: -1 });
    }
  }

  if (!collection) {
    return { handledRiderCollection: false };
  }

  const dedupeEventId =
    eventId ||
    `${eventName}:${paymentEntity?.id || qrEntity?.id || collection.collectionId}`;

  if (eventName === "qr_code.closed") {
    if (collection.collectionStatus === "COLLECTED") {
      return { handledRiderCollection: true, duplicate: true, collection };
    }
    const closeReason = String(qrEntity?.close_reason || "").toLowerCase();
    const isExpired =
      closeReason === "expired" ||
      (collection.qrExpiresAt &&
        new Date(collection.qrExpiresAt).getTime() <= Date.now());

    collection.collectionStatus = isExpired ? "EXPIRED" : "CANCELLED";
    collection.failureReason = isExpired
      ? "QR payment window expired before settlement."
      : `QR closed (${closeReason || "cancelled"}).`;
    collection.gatewayPayload = event;
    if (!collection.webhookEventIds.includes(dedupeEventId)) {
      collection.webhookEventIds.push(dedupeEventId);
    }
    await collection.save();

    await logRiderActivity({
      riderId: collection.riderId,
      actorType: "WEBHOOK",
      action: "PAYMENT_EXPIRED",
      entityType: "PAYMENT_COLLECTION",
      entityId: collection.collectionId,
      orderId: collection.orderId,
      taskId: collection.taskId,
      message: `Razorpay QR ${collection.razorpayQrId} closed (${collection.collectionStatus}).`,
    });

    emitLogisticsEvent({
      riderObjectId: collection.riderId,
      taskObjectId: collection.taskId,
      riderEvent: "payment:expired",
      adminEvent: "payment:expired",
      taskEvent: "payment:expired",
      payload: {
        collectionId: collection.collectionId,
        orderId: String(collection.orderId),
        orderNumber: collection.orderNumber,
        razorpayQrId: collection.razorpayQrId,
        status: collection.collectionStatus,
      },
    });

    return { handledRiderCollection: true, status: 200, collection };
  }

  if (eventName === "payment.failed") {
    if (collection.collectionStatus === "COLLECTED") {
      return { handledRiderCollection: true, duplicate: true, collection };
    }

    const failReason = paymentEntity?.error_description || "Payment failed at gateway";
    collection.collectionStatus = "FAILED";
    collection.verificationStatus = "FAILED";
    collection.failureReason = failReason;
    collection.gatewayPayload = event;
    if (!collection.webhookEventIds.includes(dedupeEventId)) {
      collection.webhookEventIds.push(dedupeEventId);
    }
    await collection.save();

    await logRiderActivity({
      riderId: collection.riderId,
      actorType: "WEBHOOK",
      action: "PAYMENT_FAILED",
      entityType: "PAYMENT_COLLECTION",
      entityId: collection.collectionId,
      orderId: collection.orderId,
      taskId: collection.taskId,
      message: `UPI QR payment failed for Order ${collection.orderNumber}: ${failReason}`,
    });

    emitLogisticsEvent({
      riderObjectId: collection.riderId,
      taskObjectId: collection.taskId,
      riderEvent: "payment:failed",
      adminEvent: "payment:failed",
      taskEvent: "payment:failed",
      payload: {
        collectionId: collection.collectionId,
        orderId: String(collection.orderId),
        orderNumber: collection.orderNumber,
        razorpayQrId: collection.razorpayQrId,
        reason: failReason,
      },
    });

    return { handledRiderCollection: true, status: 200, collection };
  }

  const paymentId = paymentEntity?.id || "";
  if (
    collection.collectionStatus === "COLLECTED" &&
    collection.verificationStatus === "WEBHOOK_VERIFIED"
  ) {
    return {
      handledRiderCollection: true,
      duplicate: true,
      status: 200,
      collection,
    };
  }

  if (collection.webhookEventIds?.includes(dedupeEventId)) {
    return {
      handledRiderCollection: true,
      duplicate: true,
      status: 200,
      collection,
    };
  }

  const paidCurrency = String(paymentEntity?.currency || "INR").toUpperCase();
  const paidPaise = Number(
    paymentEntity?.amount ?? qrEntity?.payments_amount_received ?? 0
  );
  const expectedPaise = Math.round(Number(collection.amountExpected || 0) * 100);
  const capturedRupees = Number((paidPaise / 100).toFixed(2));

  if (paidCurrency !== "INR" || paidPaise !== expectedPaise || paidPaise <= 0) {
    collection.collectionStatus = "FAILED";
    collection.verificationStatus = "MISMATCH";
    collection.failureReason = "Payment amount or currency mismatch";
    collection.amountCollected = capturedRupees;
    collection.paymentReference = paymentId;
    collection.gatewayPayload = event;
    collection.webhookEventIds.push(dedupeEventId);
    await collection.save();

    emitLogisticsEvent({
      riderObjectId: collection.riderId,
      taskObjectId: collection.taskId,
      riderEvent: "payment:failed",
      adminEvent: "payment:failed",
      taskEvent: "payment:failed",
      payload: {
        collectionId: collection.collectionId,
        orderId: String(collection.orderId),
        orderNumber: collection.orderNumber,
        reason: "Payment amount or currency mismatch",
      },
    });

    return {
      handledRiderCollection: true,
      mismatch: true,
      status: 400,
      message: "Payment amount or currency mismatch.",
      collection,
    };
  }

  const [orderCheck, taskCheck, existingSettlement] = await Promise.all([
    Order.findById(collection.orderId).select("status payment").lean(),
    RiderOrderTask.findById(collection.taskId).select("taskStatus").lean(),
    RiderPaymentCollection.findOne({
      orderId: collection.orderId,
      collectionStatus: "COLLECTED",
      verificationStatus: { $in: ["WEBHOOK_VERIFIED", "CASH_RECORDED"] },
    })
      .select("collectionId verificationStatus")
      .lean(),
  ]);

  const isExpiredQr =
    collection.collectionStatus === "EXPIRED" ||
    collection.collectionStatus === "CANCELLED" ||
    (collection.qrExpiresAt && new Date(collection.qrExpiresAt).getTime() <= Date.now());
  const isOrderCancelled = !orderCheck || orderCheck.status === "cancelled";
  const isTaskReplacedOrCancelled =
    !taskCheck || ["CANCELLED", "REASSIGNED"].includes(taskCheck.taskStatus);
  const isAlreadySettled =
    Boolean(existingSettlement) ||
    String(orderCheck?.payment?.status || "").toLowerCase() === "paid";

  if (isOrderCancelled || isExpiredQr || isTaskReplacedOrCancelled || isAlreadySettled) {
    const flagReason = isOrderCancelled
      ? "Payment captured after order cancellation — refund/reconciliation required."
      : isAlreadySettled
        ? `Duplicate payment received after order was already settled (${existingSettlement?.collectionId || "paid"}) — refund required.`
        : isTaskReplacedOrCancelled
          ? "Payment captured on QR for a reassigned/cancelled task — reconciliation/refund required."
          : "Late payment captured after QR expiration — cannot mark expired QR paid automatically.";

    const flagged = await flagPostLifecyclePaymentForRefund({
      collection,
      paymentId,
      capturedRupees,
      gatewayPayload: event,
      dedupeEventId,
      reason: flagReason,
    });

    return {
      handledRiderCollection: true,
      refundRequired: true,
      status: 200,
      message: flagReason,
      collection: flagged,
    };
  }

  const now = new Date();
  const settledCollection = await RiderPaymentCollection.findOneAndUpdate(
    {
      _id: collection._id,
      collectionStatus: { $in: ["QR_CREATED", "PENDING"] },
    },
    {
      $set: {
        collectionStatus: "COLLECTED",
        verificationStatus: "WEBHOOK_VERIFIED",
        reconciliationStatus: "NOT_APPLICABLE",
        amountCollected: capturedRupees,
        ...(paymentId ? { razorpayPaymentId: paymentId } : {}),
        paymentReference: paymentId || collection.razorpayQrId,
        gatewayPayload: event,
        collectedAt: now,
        verifiedAt: now,
      },
      $addToSet: { webhookEventIds: dedupeEventId },
    },
    { new: true }
  );

  if (!settledCollection) {
    return { handledRiderCollection: true, duplicate: true, status: 200 };
  }

  await Order.updateOne(
    { _id: settledCollection.orderId },
    {
      $set: {
        "payment.status": "paid",
        "payment.method": "upi",
        "payment.transactionId": paymentId || settledCollection.collectionId,
        ...(paymentId ? { "payment.razorpayPaymentId": paymentId } : {}),
        "payment.amount": capturedRupees,
        "payment.paidAt": now,
        paidAt: now,
      },
      $push: {
        history: {
          status: orderCheck?.status || "accepted",
          changedAt: now,
          note: `${settledCollection.paymentPurpose || "RIDER"} UPI QR payment ₹${capturedRupees} verified via Razorpay webhook (${paymentId || settledCollection.razorpayQrId})`,
        },
      },
    }
  );

  await Promise.allSettled([
    deleteCache(`tracking:${String(settledCollection.orderId)}`),
    deleteCacheByPattern("admin:orders:*"),
    deleteCacheByPattern("vendor:*:orders:*"),
  ]);

  await logRiderActivity({
    riderId: settledCollection.riderId,
    actorType: "WEBHOOK",
    action: "PAYMENT_VERIFIED",
    entityType: "PAYMENT_COLLECTION",
    entityId: settledCollection.collectionId,
    orderId: settledCollection.orderId,
    taskId: settledCollection.taskId,
    message: `Razorpay webhook verified ₹${capturedRupees} UPI QR payment for Order ${settledCollection.orderNumber}.`,
  });

  emitLogisticsEvent({
    riderObjectId: settledCollection.riderId,
    taskObjectId: settledCollection.taskId,
    riderEvent: "payment:verified",
    adminEvent: "payment:verified",
    taskEvent: "payment:verified",
    payload: {
      collectionId: settledCollection.collectionId,
      paymentReference: paymentId || settledCollection.collectionId,
      orderId: String(settledCollection.orderId),
      orderNumber: settledCollection.orderNumber,
      taskObjectId: String(settledCollection.taskId),
      razorpayQrId: settledCollection.razorpayQrId,
      razorpayPaymentId: paymentId,
      paymentMethod: "UPI_QR",
      paymentPurpose: settledCollection.paymentPurpose,
      verificationStatus: "WEBHOOK_VERIFIED",
      amountCollected: capturedRupees,
      verifiedAt: now.toISOString(),
    },
  });

  return {
    handledRiderCollection: true,
    status: 200,
    collection: settledCollection,
  };
}
