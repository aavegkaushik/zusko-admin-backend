import mongoose from "mongoose";
import Rider from "../Models/Rider.js";
import RiderSlotAssignment from "../Models/RiderSlotAssignment.js";
import RiderOrderTask from "../Models/RiderOrderTask.js";
import PickupGarmentInspection from "../Models/PickupGarmentInspection.js";
import Order from "../Models/Order.js";
import { deleteCache, deleteCacheByPattern } from "./cache.service.js";
import {
  resolveCanonicalSlot,
  doesOrderTimeMatchSlot,
  toISTDateString,
} from "../utils/slotConfig.js";
import { logRiderActivity } from "./riderAuditService.js";
import { ensureLinkedDeliveryPartner } from "./riderPartnerBridge.js";
import { cancelPendingRiderPaymentCollections } from "./riderPaymentService.js";
import { emitLogisticsEvent } from "../socket.js";

const ACTIVE_TASK_STATUSES = [
  "ASSIGNED",
  "ACCEPTED",
  "STARTED",
  "ARRIVED",
  "COMPLETED",
];

function createHttpError(statusCode, code, message, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details) err.details = details;
  return err;
}

export async function runWithOptionalTransaction(fn) {
  let session = null;
  try {
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (err) {
    const msg = String(err?.message || "");
    const isUnsupportedTx =
      err?.code === 20 ||
      msg.includes("Transaction numbers are only allowed on a replica set") ||
      msg.includes("Attempted to start a transaction");

    if (isUnsupportedTx) {
      return await fn(null);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession().catch(() => {});
    }
  }
}

export async function resolveRiderByIdentifier(identifier, session = null) {
  if (!identifier) return null;
  const raw = String(identifier).trim();
  const opts = session ? { session } : {};
  if (mongoose.isValidObjectId(raw)) {
    const byId = await Rider.findById(raw, null, opts);
    if (byId) return byId;
  }
  return Rider.findOne({ riderId: raw.toUpperCase() }, null, opts);
}

export async function resolveAssignmentByIdentifier(identifier, session = null) {
  if (!identifier) return null;
  const raw = String(identifier).trim();
  const opts = session ? { session } : {};
  if (mongoose.isValidObjectId(raw)) {
    const byId = await RiderSlotAssignment.findById(raw, null, opts);
    if (byId) return byId;
  }
  return RiderSlotAssignment.findOne({ assignmentId: raw }, null, opts);
}

function buildLocationSnapshot(order) {
  const addr = order?.address || {};
  const pickupAddr = order?.pickup?.address || {};
  const lat =
    addr.latitude ?? addr.lat ?? pickupAddr.latitude ?? pickupAddr.lat ?? null;
  const lng =
    addr.longitude ?? addr.lng ?? pickupAddr.longitude ?? pickupAddr.lng ?? null;

  return {
    latitude: typeof lat === "number" ? lat : null,
    longitude: typeof lng === "number" ? lng : null,
    fullAddress:
      addr.fullAddress ||
      addr.street ||
      pickupAddr.fullAddress ||
      pickupAddr.street ||
      "",
    landmark: addr.landmark || pickupAddr.landmark || "",
    city: addr.city || pickupAddr.city || "",
    pincode: addr.pincode || pickupAddr.pincode || "",
  };
}

async function findEligibleOrdersForSlot({
  date,
  slotId,
  operationType,
  riderLinkedPartnerId = null,
  strictDeliverySlot = false,
  limit = 500,
  session = null,
}) {
  const normalizedDate = toISTDateString(date);
  if (!normalizedDate || !/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    throw createHttpError(400, "INVALID_DATE", "Valid date (YYYY-MM-DD) is required.");
  }

  const canonical = resolveCanonicalSlot(slotId);
  if (!canonical) {
    throw createHttpError(400, "INVALID_SLOT", "Valid slotId is required.");
  }

  const normalizedOp = String(operationType || "").toUpperCase();
  if (!["PICKUP", "DELIVERY", "BOTH"].includes(normalizedOp)) {
    throw createHttpError(
      400,
      "INVALID_OPERATION_TYPE",
      "operationType must be PICKUP, DELIVERY, or BOTH."
    );
  }

  const opts = session ? { session } : {};
  const wantPickup = normalizedOp === "PICKUP" || normalizedOp === "BOTH";
  const wantDelivery = normalizedOp === "DELIVERY" || normalizedOp === "BOTH";

  const candidateStatuses = [];
  if (wantPickup) candidateStatuses.push("pending", "accepted");
  if (wantDelivery) candidateStatuses.push("ready-for-delivery");

  const candidateOrders = await Order.find(
    { status: { $in: candidateStatuses } },
    null,
    opts
  )
    .sort({ createdAt: 1 })
    .limit(limit);

  if (candidateOrders.length === 0) {
    return {
      date: normalizedDate,
      slot: canonical,
      pickupOrders: [],
      deliveryOrders: [],
    };
  }

  const existingTasks = await RiderOrderTask.find(
    {
      orderId: { $in: candidateOrders.map((o) => o._id) },
      taskStatus: { $in: ACTIVE_TASK_STATUSES },
    },
    { orderId: 1, operationType: 1 },
    opts
  ).lean();

  const existingTaskSet = new Set(
    existingTasks.map((t) => `${String(t.orderId)}:${t.operationType}`)
  );

  const pickupOrders = [];
  const deliveryOrders = [];

  for (const order of candidateOrders) {
    const orderIdStr = String(order._id);

    if (
      wantPickup &&
      ["pending", "accepted"].includes(order.status)
    ) {
      const hasActivePickupTask = existingTaskSet.has(`${orderIdStr}:PICKUP`);
      const existingPartnerId = order.pickupPartner?.partnerId
        ? String(order.pickupPartner.partnerId)
        : null;
      const lockedByOtherLegacyPartner =
        Boolean(existingPartnerId) &&
        (!riderLinkedPartnerId || existingPartnerId !== String(riderLinkedPartnerId));

      if (!hasActivePickupTask && !lockedByOtherLegacyPartner) {
        const orderPickupDate = toISTDateString(order.pickup?.date);
        const orderPickupSlotOrTime = order.pickup?.slotId || order.pickup?.time;
        const matchesDate = orderPickupDate === normalizedDate;
        const matchesSlot = doesOrderTimeMatchSlot(
          orderPickupSlotOrTime,
          order.pickup?.isCustomSlot,
          canonical.slotId
        );

        if (matchesDate && matchesSlot) {
          pickupOrders.push({
            order,
            operationType: "PICKUP",
            slotMatchMode: "EXPLICIT_PICKUP_SLOT",
          });
        }
      }
    }

    if (wantDelivery && order.status === "ready-for-delivery") {
      const hasActiveDeliveryTask = existingTaskSet.has(`${orderIdStr}:DELIVERY`);
      const existingDeliveryPartnerId = order.deliveryPartner?.partnerId
        ? String(order.deliveryPartner.partnerId)
        : null;
      const lockedByOtherLegacyPartner =
        Boolean(existingDeliveryPartnerId) &&
        (!riderLinkedPartnerId ||
          existingDeliveryPartnerId !== String(riderLinkedPartnerId));

      if (!hasActiveDeliveryTask && !lockedByOtherLegacyPartner) {
        const hasExplicitDeliveryDate = Boolean(order.delivery?.date);
        const hasExplicitDeliverySlot = Boolean(
          order.delivery?.slotId || order.delivery?.time
        );

        let matchesDelivery = false;
        let slotMatchMode = "EXPLICIT_DELIVERY_SLOT";

        if (hasExplicitDeliveryDate || hasExplicitDeliverySlot) {
          const dateOk = !hasExplicitDeliveryDate
            ? true
            : toISTDateString(order.delivery.date) === normalizedDate;
          const slotOk = !hasExplicitDeliverySlot
            ? !strictDeliverySlot
            : doesOrderTimeMatchSlot(
                order.delivery.slotId || order.delivery.time,
                false,
                canonical.slotId
              );
          matchesDelivery = dateOk && slotOk;
        } else if (!strictDeliverySlot) {
          if (order.estimatedDelivery) {
            matchesDelivery =
              toISTDateString(order.estimatedDelivery) === normalizedDate;
            slotMatchMode = "ESTIMATED_DELIVERY_UNSCHEDULED";
          } else {
            matchesDelivery = true;
            slotMatchMode = "READY_UNSCHEDULED";
          }
        }

        if (matchesDelivery) {
          deliveryOrders.push({
            order,
            operationType: "DELIVERY",
            slotMatchMode,
          });
        }
      }
    }
  }

  return {
    date: normalizedDate,
    slot: canonical,
    pickupOrders,
    deliveryOrders,
  };
}

export async function previewSlotAllocation({
  riderId = null,
  date,
  slotId,
  operationType = "PICKUP",
  strictDeliverySlot = false,
}) {
  let rider = null;
  if (riderId) {
    rider = await resolveRiderByIdentifier(riderId);
    if (!rider) {
      throw createHttpError(404, "RIDER_NOT_FOUND", "Rider not found.");
    }
  }

  const eligible = await findEligibleOrdersForSlot({
    date,
    slotId,
    operationType,
    riderLinkedPartnerId: rider?.linkedDeliveryPartnerId || null,
    strictDeliverySlot,
  });

  const formatOrderPreview = ({ order, operationType: op, slotMatchMode }) => ({
    orderObjectId: String(order._id),
    orderId: order.orderId,
    operationType: op,
    slotMatchMode,
    status: order.status,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    total: order.total,
    paymentMethod: order.payment?.method,
    paymentStatus: order.payment?.status,
    pickupDate: order.pickup?.date || null,
    pickupTime: order.pickup?.time || null,
    deliveryDate: order.delivery?.date || null,
    deliveryTime: order.delivery?.time || null,
    area: order.address?.city || order.address?.landmark || order.pickup?.address?.city || "",
    pincode: order.address?.pincode || order.pickup?.address?.pincode || "",
  });

  const pickupPreview = eligible.pickupOrders.map(formatOrderPreview);
  const deliveryPreview = eligible.deliveryOrders.map(formatOrderPreview);

  return {
    date: eligible.date,
    slotId: eligible.slot.slotId,
    slotLabel: eligible.slot.label,
    operationType: String(operationType).toUpperCase(),
    rider: rider
      ? {
          id: String(rider._id),
          riderId: rider.riderId,
          name: rider.name,
          accountStatus: rider.accountStatus,
          isActive: rider.isActive,
        }
      : null,
    summary: {
      totalEligibleOrders: pickupPreview.length + deliveryPreview.length,
      pickupCount: pickupPreview.length,
      deliveryCount: deliveryPreview.length,
    },
    pickupOrders: pickupPreview,
    deliveryOrders: deliveryPreview,
  };
}

export async function executeSlotAllocation({
  riderId,
  date,
  slotId,
  operationType = "PICKUP",
  assignedBy = null,
  notes = "",
  idempotencyKey = null,
  strictDeliverySlot = false,
  selectedOrderIds = null,
  req = null,
}) {
  if (idempotencyKey) {
    const existingByKey = await RiderSlotAssignment.findOne({
      idempotencyKey: String(idempotencyKey).trim(),
    }).lean();
    if (existingByKey) {
      const existingTasks = await RiderOrderTask.find({
        assignmentId: existingByKey._id,
      }).lean();
      return {
        idempotentReplay: true,
        assignment: existingByKey,
        tasks: existingTasks,
      };
    }
  }

  const canonical = resolveCanonicalSlot(slotId);
  if (!canonical) {
    throw createHttpError(400, "INVALID_SLOT", "Valid slotId is required.");
  }

  const normalizedDate = toISTDateString(date);
  if (!normalizedDate || !/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    throw createHttpError(400, "INVALID_DATE", "Valid date (YYYY-MM-DD) is required.");
  }

  const normalizedOp = String(operationType || "").toUpperCase();
  if (!["PICKUP", "DELIVERY", "BOTH"].includes(normalizedOp)) {
    throw createHttpError(
      400,
      "INVALID_OPERATION_TYPE",
      "operationType must be PICKUP, DELIVERY, or BOTH."
    );
  }

  const outcome = await runWithOptionalTransaction(async (session) => {
    const opts = session ? { session } : {};
    const rider = await resolveRiderByIdentifier(riderId, session);

    if (!rider) {
      throw createHttpError(404, "RIDER_NOT_FOUND", "Target rider not found.");
    }

    if (!rider.isActive || rider.accountStatus !== "ACTIVE") {
      throw createHttpError(
        409,
        "RIDER_NOT_ELIGIBLE",
        `Cannot assign slot to rider with accountStatus=${rider.accountStatus}. Rider must be ACTIVE.`
      );
    }

    const linkedPartner = await ensureLinkedDeliveryPartner(rider, session);

    const overlappingOps =
      normalizedOp === "BOTH"
        ? ["PICKUP", "DELIVERY", "BOTH"]
        : [normalizedOp, "BOTH"];

    const existingAssignment = await RiderSlotAssignment.findOne(
      {
        riderId: rider._id,
        date: normalizedDate,
        slotId: canonical.slotId,
        operationType: { $in: overlappingOps },
        status: { $in: ["SCHEDULED", "ACTIVE"] },
      },
      null,
      opts
    );

    if (existingAssignment) {
      throw createHttpError(
        409,
        "DUPLICATE_SLOT_ASSIGNMENT",
        `Rider ${rider.riderId} already has an active/scheduled ${existingAssignment.operationType} assignment (${existingAssignment.assignmentId}).`,
        { existingAssignmentId: existingAssignment.assignmentId }
      );
    }

    const eligible = await findEligibleOrdersForSlot({
      date: normalizedDate,
      slotId: canonical.slotId,
      operationType: normalizedOp,
      riderLinkedPartnerId: linkedPartner?._id || rider.linkedDeliveryPartnerId || null,
      strictDeliverySlot,
      session,
    });

    let allCandidates = [...eligible.pickupOrders, ...eligible.deliveryOrders];
    if (Array.isArray(selectedOrderIds) && selectedOrderIds.length > 0) {
      const selectedSet = new Set(selectedOrderIds.map((x) => String(x)));
      allCandidates = allCandidates.filter(
        (c) =>
          selectedSet.has(String(c.order._id)) ||
          selectedSet.has(String(c.order.orderId))
      );
    }

    const assignment = new RiderSlotAssignment({
      riderId: rider._id,
      date: normalizedDate,
      slotId: canonical.slotId,
      slotLabel: canonical.label,
      operationType: normalizedOp,
      status: rider.currentShift?.isActive ? "ACTIVE" : "SCHEDULED",
      assignedBy: assignedBy && mongoose.isValidObjectId(assignedBy) ? assignedBy : null,
      assignedAt: new Date(),
      startedAt: rider.currentShift?.isActive ? new Date() : null,
      idempotencyKey: idempotencyKey ? String(idempotencyKey).trim() : undefined,
      notes: String(notes || "").trim(),
      taskSummary: {
        totalTasks: 0,
        pickupTasks: 0,
        deliveryTasks: 0,
      },
    });

    try {
      await assignment.save(opts);
    } catch (err) {
      if (err?.code === 11000) {
        throw createHttpError(
          409,
          "CONCURRENT_SLOT_CONFLICT",
          "Slot assignment conflict detected. Please retry."
        );
      }
      throw err;
    }

    const createdTasks = [];
    const cacheKeysToClear = [];
    let pickupCount = 0;
    let deliveryCount = 0;

    for (const candidate of allCandidates) {
      const { order, operationType: taskOp } = candidate;

      const task = new RiderOrderTask({
        orderId: order._id,
        orderNumber: order.orderId || "",
        riderId: rider._id,
        assignmentId: assignment._id,
        operationType: taskOp,
        taskStatus: "ASSIGNED",
        scheduledDate: normalizedDate,
        slotId: canonical.slotId,
        slotLabel: canonical.label,
        location: buildLocationSnapshot(order),
      });

      try {
        await task.save(opts);
      } catch (err) {
        if (err?.code === 11000) continue;
        throw err;
      }

      createdTasks.push(task);
      if (taskOp === "PICKUP") pickupCount += 1;
      if (taskOp === "DELIVERY") deliveryCount += 1;

      const existingRolePartnerId =
        taskOp === "PICKUP"
          ? order.pickupPartner?.partnerId || null
          : order.deliveryPartner?.partnerId || null;

      const partnerSubdoc = linkedPartner
        ? {
            partnerId: linkedPartner._id,
            assignedAt: new Date(),
            assignedBy:
              assignedBy && mongoose.isValidObjectId(assignedBy)
                ? assignedBy
                : null,
            status: "assigned",
          }
        : null;

      const orderUpdate = {
        $push: {
          assignmentHistory: {
            assignmentType: taskOp.toLowerCase(),
            previousPartnerId: existingRolePartnerId,
            partnerId: linkedPartner?._id || null,
            assignedBy:
              assignedBy && mongoose.isValidObjectId(assignedBy)
                ? assignedBy
                : null,
            assignedAt: new Date(),
            status: "assigned",
            note: `Assigned Rider ${rider.name} (${rider.riderId}) via Slot ${assignment.assignmentId} (${canonical.label})`,
          },
          history: {
            status: order.status,
            changedAt: new Date(),
            note: `${taskOp} Rider ${rider.name} (${rider.riderId}) assigned for slot ${canonical.label}`,
          },
        },
      };

      if (taskOp === "PICKUP") {
        orderUpdate.$set = partnerSubdoc
          ? { pickupPartner: partnerSubdoc, "pickup.slotId": canonical.slotId }
          : { "pickup.slotId": canonical.slotId };
      } else if (taskOp === "DELIVERY") {
        orderUpdate.$set = partnerSubdoc
          ? {
              deliveryPartner: partnerSubdoc,
              "delivery.slotId": canonical.slotId,
              "delivery.date": normalizedDate,
            }
          : { "delivery.slotId": canonical.slotId, "delivery.date": normalizedDate };
      }

      await Order.updateOne({ _id: order._id }, orderUpdate, opts);
      cacheKeysToClear.push(`tracking:${String(order._id)}`);
    }

    assignment.taskSummary = {
      totalTasks: createdTasks.length,
      pickupTasks: pickupCount,
      deliveryTasks: deliveryCount,
    };
    await assignment.save(opts);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "ADMIN",
      actorId: assignedBy,
      action: "SLOT_ASSIGNED",
      entityType: "SLOT_ASSIGNMENT",
      entityId: assignment.assignmentId,
      assignmentId: assignment._id,
      message: `Slot ${canonical.label} (${normalizedOp}) on ${normalizedDate} assigned to ${rider.riderId} with ${createdTasks.length} task(s).`,
      metadata: {
        assignmentId: assignment.assignmentId,
        date: normalizedDate,
        slotId: canonical.slotId,
        operationType: normalizedOp,
        pickupCount,
        deliveryCount,
      },
      req,
      session,
    });

    return {
      rider,
      assignment,
      tasks: createdTasks,
      cacheKeysToClear,
    };
  });

  await Promise.allSettled([
    ...outcome.cacheKeysToClear.map((k) => deleteCache(k)),
    deleteCacheByPattern("admin:orders:*"),
    deleteCacheByPattern("vendor:*:orders:*"),
  ]);

  emitLogisticsEvent({
    riderObjectId: outcome.rider._id,
    riderEvent: "slot:assigned",
    adminEvent: "slot:assigned",
    payload: {
      assignmentId: outcome.assignment.assignmentId,
      assignmentObjectId: String(outcome.assignment._id),
      riderObjectId: String(outcome.rider._id),
      riderId: outcome.rider.riderId,
      date: outcome.assignment.date,
      slotId: outcome.assignment.slotId,
      slotLabel: outcome.assignment.slotLabel,
      operationType: outcome.assignment.operationType,
      taskCount: outcome.tasks.length,
    },
  });

  for (const task of outcome.tasks) {
    emitLogisticsEvent({
      riderObjectId: outcome.rider._id,
      taskObjectId: task._id,
      riderEvent: "task:assigned",
      adminEvent: "task:assigned",
      taskEvent: "task:assigned",
      payload: {
        taskId: task.taskId,
        taskObjectId: String(task._id),
        orderId: String(task.orderId),
        orderNumber: task.orderNumber,
        operationType: task.operationType,
        scheduledDate: task.scheduledDate,
        slotId: task.slotId,
        riderId: outcome.rider.riderId,
      },
    });
  }

  return {
    idempotentReplay: false,
    assignment: outcome.assignment,
    tasks: outcome.tasks,
  };
}

export async function reassignSlotAssignment({
  assignmentId,
  newRiderId,
  reason = "Operational reassignment",
  taskIds = null,
  reassignedBy = null,
  req = null,
}) {
  const outcome = await runWithOptionalTransaction(async (session) => {
    const opts = session ? { session } : {};
    const oldAssignment = await resolveAssignmentByIdentifier(assignmentId, session);
    if (!oldAssignment) {
      throw createHttpError(404, "ASSIGNMENT_NOT_FOUND", "Slot assignment not found.");
    }

    if (oldAssignment.status === "CANCELLED") {
      throw createHttpError(
        409,
        "ASSIGNMENT_ALREADY_CANCELLED",
        "Cannot reassign a cancelled slot assignment."
      );
    }

    const oldRider = await Rider.findById(oldAssignment.riderId, null, opts);
    const newRider = await resolveRiderByIdentifier(newRiderId, session);
    if (!newRider) {
      throw createHttpError(404, "NEW_RIDER_NOT_FOUND", "Target new rider not found.");
    }

    if (!newRider.isActive || newRider.accountStatus !== "ACTIVE") {
      throw createHttpError(
        409,
        "NEW_RIDER_NOT_ELIGIBLE",
        `Target rider ${newRider.riderId} is ${newRider.accountStatus} and cannot accept tasks.`
      );
    }

    if (String(oldAssignment.riderId) === String(newRider._id)) {
      throw createHttpError(
        400,
        "SAME_RIDER_REASSIGNMENT",
        "New rider must be different from current assigned rider."
      );
    }

    const newLinkedPartner = await ensureLinkedDeliveryPartner(newRider, session);
    const movableStatuses = ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED", "FAILED"];
    const taskQuery = {
      assignmentId: oldAssignment._id,
      taskStatus: { $in: movableStatuses },
    };
    if (Array.isArray(taskIds) && taskIds.length > 0) {
      taskQuery.$or = [
        { taskId: { $in: taskIds } },
        { _id: { $in: taskIds.filter((id) => mongoose.isValidObjectId(id)) } },
      ];
    }

    const tasksToMove = await RiderOrderTask.find(taskQuery, null, opts);

    let targetAssignment = await RiderSlotAssignment.findOne(
      {
        riderId: newRider._id,
        date: oldAssignment.date,
        slotId: oldAssignment.slotId,
        operationType: oldAssignment.operationType,
        status: { $in: ["SCHEDULED", "ACTIVE"] },
      },
      null,
      opts
    );

    if (!targetAssignment) {
      targetAssignment = new RiderSlotAssignment({
        riderId: newRider._id,
        date: oldAssignment.date,
        slotId: oldAssignment.slotId,
        slotLabel: oldAssignment.slotLabel,
        operationType: oldAssignment.operationType,
        status: newRider.currentShift?.isActive ? "ACTIVE" : "SCHEDULED",
        assignedBy:
          reassignedBy && mongoose.isValidObjectId(reassignedBy) ? reassignedBy : null,
        assignedAt: new Date(),
        reassignedFromAssignmentId: oldAssignment._id,
        notes: `Reassigned from ${oldAssignment.assignmentId}: ${reason}`,
      });
      await targetAssignment.save(opts);
    }

    const newTasks = [];
    const movedOldTasks = [];
    const cacheKeys = [];

    for (const oldTask of tasksToMove) {
      const updatedOld = await RiderOrderTask.findOneAndUpdate(
        { _id: oldTask._id, taskStatus: { $in: movableStatuses } },
        {
          $set: { taskStatus: "REASSIGNED" },
          $push: {
            reassignmentHistory: {
              fromRiderId: oldTask.riderId,
              toRiderId: newRider._id,
              fromAssignmentId: oldAssignment._id,
              toAssignmentId: targetAssignment._id,
              reassignedBy:
                reassignedBy && mongoose.isValidObjectId(reassignedBy)
                  ? reassignedBy
                  : null,
              reassignedAt: new Date(),
              reason,
            },
          },
        },
        { new: true, ...opts }
      );

      if (!updatedOld) continue;
      movedOldTasks.push(updatedOld);

      const clonedHistory = [
        ...(oldTask.reassignmentHistory || []),
        {
          fromRiderId: oldTask.riderId,
          toRiderId: newRider._id,
          fromAssignmentId: oldAssignment._id,
          toAssignmentId: targetAssignment._id,
          reassignedBy:
            reassignedBy && mongoose.isValidObjectId(reassignedBy)
              ? reassignedBy
              : null,
          reassignedAt: new Date(),
          reason,
        },
      ];

      const freshTask = new RiderOrderTask({
        orderId: oldTask.orderId,
        orderNumber: oldTask.orderNumber,
        riderId: newRider._id,
        assignmentId: targetAssignment._id,
        operationType: oldTask.operationType,
        taskStatus: "ASSIGNED",
        scheduledDate: oldTask.scheduledDate,
        slotId: oldTask.slotId,
        slotLabel: oldTask.slotLabel,
        location: oldTask.location,
        reassignmentHistory: clonedHistory,
      });

      await freshTask.save(opts);
      newTasks.push(freshTask);

      const partnerSubdoc = newLinkedPartner
        ? {
            partnerId: newLinkedPartner._id,
            assignedAt: new Date(),
            assignedBy:
              reassignedBy && mongoose.isValidObjectId(reassignedBy)
                ? reassignedBy
                : null,
            status: "assigned",
          }
        : null;

      const orderUpdate = {
        $push: {
          assignmentHistory: {
            assignmentType: oldTask.operationType.toLowerCase(),
            previousPartnerId: oldRider?.linkedDeliveryPartnerId || null,
            partnerId: newLinkedPartner?._id || null,
            assignedBy:
              reassignedBy && mongoose.isValidObjectId(reassignedBy)
                ? reassignedBy
                : null,
            assignedAt: new Date(),
            status: "assigned",
            note: `Reassigned from ${oldRider?.riderId || "previous"} to ${newRider.riderId}: ${reason}`,
          },
        },
      };

      if (partnerSubdoc) {
        if (oldTask.operationType === "PICKUP") {
          orderUpdate.$set = { pickupPartner: partnerSubdoc };
        } else {
          orderUpdate.$set = { deliveryPartner: partnerSubdoc };
        }
      }

      await Order.updateOne({ _id: oldTask.orderId }, orderUpdate, opts);
      if (oldTask.operationType === "PICKUP") {
        await PickupGarmentInspection.updateMany(
          { orderId: oldTask.orderId, taskId: oldTask._id },
          { $set: { taskId: freshTask._id } },
          opts
        );
      }
      await cancelPendingRiderPaymentCollections({
        taskId: oldTask._id,
        reason: `Pending QR cancelled due to task reassignment (${oldTask.taskId} -> ${newRider.riderId}): ${reason}`,
        session,
      });
      cacheKeys.push(`tracking:${String(oldTask.orderId)}`);
    }

    const remainingActive = await RiderOrderTask.countDocuments(
      {
        assignmentId: oldAssignment._id,
        taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] },
      },
      opts
    );

    if (remainingActive === 0) {
      oldAssignment.status = "CANCELLED";
      oldAssignment.cancelledAt = new Date();
      oldAssignment.cancelledReason = `Reassigned to ${newRider.riderId}: ${reason}`;
      await oldAssignment.save(opts);
    }

    await logRiderActivity({
      riderId: newRider._id,
      actorType: "ADMIN",
      actorId: reassignedBy,
      action: "SLOT_REASSIGNED",
      entityType: "SLOT_ASSIGNMENT",
      entityId: targetAssignment.assignmentId,
      assignmentId: targetAssignment._id,
      message: `Received ${newTasks.length} reassigned task(s) from ${oldAssignment.assignmentId}. Reason: ${reason}`,
      req,
      session,
    });

    return {
      oldAssignment,
      targetAssignment,
      oldRider,
      newRider,
      movedOldTasks,
      newTasks,
      cacheKeys,
    };
  });

  await Promise.allSettled([
    ...outcome.cacheKeys.map((k) => deleteCache(k)),
    deleteCacheByPattern("admin:orders:*"),
  ]);

  if (outcome.oldRider) {
    for (const oldT of outcome.movedOldTasks) {
      emitLogisticsEvent({
        riderObjectId: outcome.oldRider._id,
        taskObjectId: oldT._id,
        riderEvent: "task:reassigned",
        adminEvent: "task:reassigned",
        taskEvent: "task:reassigned",
        payload: {
          taskId: oldT.taskId,
          status: "REASSIGNED",
          reassignedToRiderId: outcome.newRider.riderId,
          reason,
        },
      });
    }
  }

  for (const newT of outcome.newTasks) {
    emitLogisticsEvent({
      riderObjectId: outcome.newRider._id,
      taskObjectId: newT._id,
      riderEvent: "task:assigned",
      adminEvent: "task:assigned",
      taskEvent: "task:assigned",
      payload: {
        taskId: newT.taskId,
        taskObjectId: String(newT._id),
        orderId: String(newT.orderId),
        orderNumber: newT.orderNumber,
        operationType: newT.operationType,
        scheduledDate: newT.scheduledDate,
        slotId: newT.slotId,
        reassigned: true,
      },
    });
  }

  return {
    oldAssignment: outcome.oldAssignment,
    newAssignment: outcome.targetAssignment,
    reassignedTaskCount: outcome.newTasks.length,
    tasks: outcome.newTasks,
  };
}

export async function cancelSlotAssignment({
  assignmentId,
  reason = "Cancelled by Admin",
  cancelledBy = null,
  req = null,
}) {
  const outcome = await runWithOptionalTransaction(async (session) => {
    const opts = session ? { session } : {};
    const assignment = await resolveAssignmentByIdentifier(assignmentId, session);
    if (!assignment) {
      throw createHttpError(404, "ASSIGNMENT_NOT_FOUND", "Slot assignment not found.");
    }

    if (assignment.status === "CANCELLED") {
      return { assignment, cancelledTasks: [], cacheKeys: [], alreadyCancelled: true };
    }

    const rider = await Rider.findById(assignment.riderId, null, opts);
    assignment.status = "CANCELLED";
    assignment.cancelledAt = new Date();
    assignment.cancelledReason = String(reason || "Cancelled by Admin").trim();
    await assignment.save(opts);

    const openTasks = await RiderOrderTask.find(
      {
        assignmentId: assignment._id,
        taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] },
      },
      null,
      opts
    );

    const cancelledTasks = [];
    const cacheKeys = [];

    for (const task of openTasks) {
      task.taskStatus = "CANCELLED";
      task.cancelledAt = new Date();
      await task.save(opts);
      await cancelPendingRiderPaymentCollections({
        taskId: task._id,
        reason: `Pending QR cancelled because slot ${assignment.assignmentId} was cancelled: ${reason}`,
        session,
      });
      cancelledTasks.push(task);

      const fieldPrefix =
        task.operationType === "PICKUP" ? "pickupPartner" : "deliveryPartner";
      if (rider?.linkedDeliveryPartnerId) {
        await Order.updateOne(
          {
            _id: task.orderId,
            [`${fieldPrefix}.partnerId`]: rider.linkedDeliveryPartnerId,
          },
          {
            $unset: { [fieldPrefix]: "" },
            $push: {
              assignmentHistory: {
                assignmentType: task.operationType.toLowerCase(),
                previousPartnerId: rider.linkedDeliveryPartnerId,
                partnerId: null,
                assignedBy:
                  cancelledBy && mongoose.isValidObjectId(cancelledBy)
                    ? cancelledBy
                    : null,
                assignedAt: new Date(),
                status: "cancelled",
                note: `Slot assignment ${assignment.assignmentId} cancelled: ${reason}`,
              },
            },
          },
          opts
        );
      }
      cacheKeys.push(`tracking:${String(task.orderId)}`);
    }

    await logRiderActivity({
      riderId: assignment.riderId,
      actorType: "ADMIN",
      actorId: cancelledBy,
      action: "SLOT_CANCELLED",
      entityType: "SLOT_ASSIGNMENT",
      entityId: assignment.assignmentId,
      assignmentId: assignment._id,
      message: `Slot assignment ${assignment.assignmentId} cancelled.`,
      req,
      session,
    });

    return {
      assignment,
      cancelledTasks,
      cacheKeys,
      alreadyCancelled: false,
    };
  });

  await Promise.allSettled([
    ...(outcome.cacheKeys || []).map((k) => deleteCache(k)),
    deleteCacheByPattern("admin:orders:*"),
  ]);

  if (!outcome.alreadyCancelled) {
    emitLogisticsEvent({
      riderObjectId: outcome.assignment.riderId,
      riderEvent: "slot:updated",
      adminEvent: "slot:updated",
      payload: {
        assignmentId: outcome.assignment.assignmentId,
        status: "CANCELLED",
        cancelledTaskCount: outcome.cancelledTasks.length,
        reason,
      },
    });
  }

  return outcome;
}
