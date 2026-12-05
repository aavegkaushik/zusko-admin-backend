import crypto from "crypto";
import axios from "axios";
import mongoose from "mongoose";
import Order from "../Models/Order.js";
import Rider from "../Models/Rider.js";
import RiderOrderTask from "../Models/RiderOrderTask.js";
import PickupGarmentInspection from "../Models/PickupGarmentInspection.js";
import { logRiderActivity } from "./riderAuditService.js";
import { emitLogisticsEvent } from "../socket.js";

const DEFAULT_MIN_PHOTOS = 3;

function createHttpError(statusCode, code, message, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details) err.details = details;
  return err;
}

function slugToken(name) {
  const cleaned = String(name || "GARMENT")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "GARMENT").slice(0, 18);
}

function formatGarmentRecord(doc) {
  const raw = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  const activePhotos = (raw.uploadedPhotos || []).filter((p) => !p.isDeleted);
  const minReq = Math.max(DEFAULT_MIN_PHOTOS, Number(raw.minimumRequiredPhotos || DEFAULT_MIN_PHOTOS));
  const remainingPhotos = raw.exceptionDetails?.isException
    ? 0
    : Math.max(0, minReq - activePhotos.length);

  return {
    id: String(raw._id),
    garmentInstanceId: raw.garmentInstanceId,
    orderId: String(raw.orderId),
    orderNumber: raw.orderNumber || "",
    taskId: raw.taskId ? String(raw.taskId) : null,
    orderItemId: raw.orderItemId,
    garmentName: raw.garmentName,
    category: raw.category || "General",
    serviceType: raw.serviceType || "",
    careLevel: raw.careLevel || "regular",
    sequenceNumber: raw.sequenceNumber,
    minimumRequiredPhotos: minReq,
    uploadedPhotoCount: activePhotos.length,
    remainingPhotos,
    isComplete: activePhotos.length >= minReq || Boolean(raw.exceptionDetails?.isException),
    uploadedPhotos: activePhotos,
    damageObservations: raw.damageObservations || [],
    conditionNotes: raw.conditionNotes || "",
    inspectionStatus: raw.inspectionStatus,
    exceptionDetails: raw.exceptionDetails || { isException: false },
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function summarizeOrderInspection(garments, order) {
  const formatted = garments.map(formatGarmentRecord);
  const items = Array.isArray(order?.items) ? order.items : [];
  const plannedCount = items.reduce(
    (s, it) => s + Math.max(1, Number(it.qty || it.quantity || 1)),
    0
  );
  const expectedTotal = Math.max(plannedCount, formatted.length);
  const completedGarments = formatted.filter((g) => g.isComplete).length;
  const totalUploadedPhotos = formatted.reduce((s, g) => s + g.uploadedPhotoCount, 0);
  const minimumTotalPhotos = expectedTotal * DEFAULT_MIN_PHOTOS;
  const incompleteGarments = formatted
    .filter((g) => !g.isComplete)
    .map((g) => ({
      garmentInstanceId: g.garmentInstanceId,
      garmentName: g.garmentName,
      sequenceNumber: g.sequenceNumber,
      uploadedPhotoCount: g.uploadedPhotoCount,
      minimumRequiredPhotos: g.minimumRequiredPhotos,
      remainingPhotos: g.remainingPhotos,
    }));

  const hasOrderException = Boolean(order?.pickupInspection?.exceptionApproved);
  const hasGarmentException = formatted.some((g) => g.exceptionDetails?.isException);
  const allPlanInitialized = formatted.length >= expectedTotal;
  const isReadyForPickupCompletion =
    expectedTotal === 0 ||
    hasOrderException ||
    (allPlanInitialized && completedGarments === expectedTotal && incompleteGarments.length === 0);

  let status = "NOT_STARTED";
  if (hasOrderException || (hasGarmentException && incompleteGarments.length === 0)) {
    status = "EXCEPTION_REVIEW";
  } else if (expectedTotal > 0 && allPlanInitialized && completedGarments === expectedTotal) {
    status = "COMPLETED";
  } else if (totalUploadedPhotos > 0 || formatted.some((g) => g.inspectionStatus === "IN_PROGRESS")) {
    status = "IN_PROGRESS";
  }

  return {
    status,
    totalGarments: expectedTotal,
    initializedGarments: formatted.length,
    completedGarments,
    incompleteCount: incompleteGarments.length,
    totalUploadedPhotos,
    minimumTotalPhotos,
    isReadyForPickupCompletion,
    customerConsentConfirmed: Boolean(order?.pickupInspection?.customerConsentConfirmed),
    customerConsentAt: order?.pickupInspection?.customerConsentAt || null,
    exceptionApproved: hasOrderException,
    exceptionReason: order?.pickupInspection?.exceptionReason || "",
    incompleteGarments,
    garments: formatted,
  };
}

export async function getAdminOrderPickupInspection({ orderIdentifier, category = "", status = "" }) {
  const raw = String(orderIdentifier || "").trim();
  const order = mongoose.isValidObjectId(raw)
    ? await Order.findById(raw).populate("pickupPartner.partnerId", "fullName mobileNumber").lean()
    : await Order.findOne({ orderId: raw }).populate("pickupPartner.partnerId", "fullName mobileNumber").lean();

  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  const [garmentsRaw, pickupTask] = await Promise.all([
    PickupGarmentInspection.find({ orderId: order._id })
      .sort({ createdAt: 1, orderItemId: 1, sequenceNumber: 1 })
      .lean(),
    RiderOrderTask.findOne({ orderId: order._id, operationType: "PICKUP" })
      .sort({ createdAt: -1 })
      .populate("riderId", "riderId name phone email")
      .lean(),
  ]);

  const fullSummary = summarizeOrderInspection(garmentsRaw, order);
  let filteredGarments = fullSummary.garments;
  if (category) {
    const catLower = String(category).trim().toLowerCase();
    filteredGarments = filteredGarments.filter(
      (g) => String(g.category || "").toLowerCase() === catLower
    );
  }
  if (status) {
    const stUpper = String(status).trim().toUpperCase();
    filteredGarments = filteredGarments.filter((g) => g.inspectionStatus === stUpper);
  }

  return {
    order: {
      id: String(order._id),
      orderId: order.orderId,
      status: order.status,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      pickupSlot: pickupTask?.slotLabel || order.pickup?.time || "",
      pickupDate: pickupTask?.scheduledDate || order.pickup?.date || "",
      pickupCompletedAt:
        pickupTask?.completedAt || order.pickedUpAt || order.pickupPartner?.pickedUpAt || null,
      assignedRider: pickupTask?.riderId
        ? {
            id: String(pickupTask.riderId._id),
            riderId: pickupTask.riderId.riderId,
            name: pickupTask.riderId.name,
            phone: pickupTask.riderId.phone,
          }
        : order.pickupPartner?.partnerId
          ? {
              name: order.pickupPartner.partnerId.fullName,
              phone: order.pickupPartner.partnerId.mobileNumber,
            }
          : null,
    },
    inspection: {
      ...fullSummary,
      garments: filteredGarments,
      allCategories: Array.from(new Set(fullSummary.garments.map((g) => g.category).filter(Boolean))),
    },
  };
}

export async function approveAdminInspectionException({
  orderIdentifier,
  adminActor,
  reason,
  affectedGarmentIds = [],
  req = null,
}) {
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw createHttpError(
      400,
      "EXCEPTION_REASON_REQUIRED",
      "An explicit audit reason (at least 5 characters) is required to approve a pickup inspection exception."
    );
  }

  const raw = String(orderIdentifier || "").trim();
  const order = mongoose.isValidObjectId(raw)
    ? await Order.findById(raw)
    : await Order.findOne({ orderId: raw });
  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  const now = new Date();
  const adminId = adminActor?._id && mongoose.isValidObjectId(adminActor._id) ? adminActor._id : null;
  const adminName = adminActor?.name || adminActor?.fullName || adminActor?.email || "Admin";

  const targetFilter = { orderId: order._id };
  if (Array.isArray(affectedGarmentIds) && affectedGarmentIds.length > 0) {
    targetFilter.garmentInstanceId = {
      $in: affectedGarmentIds.map((g) => String(g).trim()).filter(Boolean),
    };
  } else {
    targetFilter.inspectionStatus = { $ne: "COMPLETED" };
  }

  await PickupGarmentInspection.updateMany(targetFilter, {
    $set: {
      inspectionStatus: "EXCEPTION_REVIEW",
      exceptionDetails: {
        isException: true,
        reason: cleanReason,
        approvedByAdminId: adminId,
        approvedByAdminName: adminName,
        approvedAt: now,
      },
    },
  });

  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        "pickupInspection.status": "EXCEPTION_REVIEW",
        "pickupInspection.exceptionApproved": true,
        "pickupInspection.exceptionReason": cleanReason,
        "pickupInspection.exceptionApprovedBy": adminId,
        "pickupInspection.exceptionApprovedAt": now,
        "pickupInspection.lastUpdatedAt": now,
      },
      $push: {
        history: {
          status: order.status,
          changedAt: now,
          note: `Pickup inspection exception approved by ${adminName}: ${cleanReason}`,
        },
      },
    }
  );

  const pickupTask = await RiderOrderTask.findOne({
    orderId: order._id,
    operationType: "PICKUP",
  })
    .sort({ createdAt: -1 })
    .lean();

  if (pickupTask?.riderId) {
    await logRiderActivity({
      riderId: pickupTask.riderId,
      actorType: "ADMIN",
      actorId: adminId,
      action: "PICKUP_INSPECTION_EXCEPTION_APPROVED",
      entityType: "GARMENT_INSPECTION",
      entityId: order.orderId || String(order._id),
      orderId: order._id,
      taskId: pickupTask._id,
      message: `Admin (${adminName}) approved pickup inspection exception for Order ${order.orderId}: ${cleanReason}`,
      req,
    });
  }

  emitLogisticsEvent({
    riderObjectId: pickupTask?.riderId || null,
    taskObjectId: pickupTask?._id || null,
    riderEvent: "inspection:exception-approved",
    adminEvent: "inspection:exception-approved",
    taskEvent: "inspection:exception-approved",
    payload: {
      orderId: String(order._id),
      orderNumber: order.orderId,
      reason: cleanReason,
      approvedBy: adminName,
      approvedAt: now.toISOString(),
    },
  });

  return getAdminOrderPickupInspection({ orderIdentifier: order._id });
}

export async function deleteGarmentPhotoByAdmin({
  orderIdentifier,
  garmentInstanceId,
  photoId,
  adminActor,
  reason,
  deleteFromCloudinary = false,
  req = null,
}) {
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw createHttpError(
      400,
      "DELETION_REASON_REQUIRED",
      "An explicit audit reason is required to delete inspection evidence."
    );
  }

  const raw = String(orderIdentifier || "").trim();
  const order = mongoose.isValidObjectId(raw)
    ? await Order.findById(raw)
    : await Order.findOne({ orderId: raw });
  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  const garment = await PickupGarmentInspection.findOne({
    orderId: order._id,
    garmentInstanceId: String(garmentInstanceId || "").trim(),
  });
  if (!garment) {
    throw createHttpError(404, "GARMENT_NOT_FOUND", "Garment inspection record not found.");
  }

  const targetPhoto = (garment.uploadedPhotos || []).find(
    (p) => p.photoId === String(photoId || "").trim() && !p.isDeleted
  );
  if (!targetPhoto) {
    throw createHttpError(404, "PHOTO_NOT_FOUND", "Inspection photo not found.");
  }

  if (
    deleteFromCloudinary &&
    targetPhoto.cloudinaryPublicId &&
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
  ) {
    try {
      const timestamp = Math.floor(Date.now() / 1000);
      const sigStr = `public_id=${targetPhoto.cloudinaryPublicId}&timestamp=${timestamp}${process.env.CLOUDINARY_API_SECRET}`;
      const signature = crypto.createHash("sha1").update(sigStr).digest("hex");
      await axios.post(
        `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/image/destroy`,
        {
          public_id: targetPhoto.cloudinaryPublicId,
          timestamp,
          api_key: process.env.CLOUDINARY_API_KEY,
          signature,
        }
      );
    } catch {
      // Non-fatal retention cleanup fallback
    }
  }

  const adminId = adminActor?._id && mongoose.isValidObjectId(adminActor._id) ? adminActor._id : null;
  targetPhoto.isDeleted = true;
  targetPhoto.deletedAt = new Date();
  targetPhoto.deletedByActorType = "ADMIN";
  targetPhoto.deletedByActorId = adminId;
  targetPhoto.deletionReason = cleanReason;

  const remainingActive = garment.uploadedPhotos.filter((p) => !p.isDeleted).length;
  garment.inspectionStatus = garment.exceptionDetails?.isException
    ? "EXCEPTION_REVIEW"
    : remainingActive >= garment.minimumRequiredPhotos
      ? "COMPLETED"
      : remainingActive > 0
        ? "IN_PROGRESS"
        : "NOT_STARTED";

  await garment.save();
  const all = await PickupGarmentInspection.find({ orderId: order._id }).lean();
  const summary = summarizeOrderInspection(all, order);
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        "pickupInspection.status": summary.status,
        "pickupInspection.totalGarments": summary.totalGarments,
        "pickupInspection.completedGarments": summary.completedGarments,
        "pickupInspection.totalPhotos": summary.totalUploadedPhotos,
        "pickupInspection.lastUpdatedAt": new Date(),
      },
    }
  );

  const fallbackRider = targetPhoto.uploadedByRiderId
    ? targetPhoto.uploadedByRiderId
    : (await Rider.findOne().select("_id").lean())?._id;
  if (fallbackRider) {
    await logRiderActivity({
      riderId: fallbackRider,
      actorType: "ADMIN",
      actorId: adminId,
      action: "GARMENT_PHOTO_DELETED",
      entityType: "GARMENT_INSPECTION",
      entityId: garment.garmentInstanceId,
      orderId: order._id,
      taskId: garment.taskId,
      message: `Admin removed photo ${targetPhoto.photoId} from ${garment.garmentInstanceId}: ${cleanReason}`,
      req,
    });
  }

  return getAdminOrderPickupInspection({ orderIdentifier: order._id });
}
