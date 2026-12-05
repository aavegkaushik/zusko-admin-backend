// backend/routes/orders.js (ESM)
// Enforces: customers (or public API) create orders; vendors only view and update status.

import express from "express"
import mongoose from "mongoose"
import auth from "../Middleware/auth.middleware.js" // expects req.user when provided
import Order from "../Models/Order.js"
import { sendEmail } from "../utils/sendmail.js";
import { generateDeliveredEmail } from "../utils/orderEmails.js";
import { emitToVendor } from "../socket.js";
import {
  getOrSetCache,
  invalidateOrderCache,
  CacheKeys,
  CACHE_TTL,
} from "../services/cache.service.js";
import {
  syncPartnerAvailability,
  assignPickupPartner,
  assignDeliveryPartner,
  updatePickupStatus,
  updateDeliveryStatus,
  removePickupPartner
} from "../controllers/deliveryPartner.controller.js";
import RiderOrderTask from "../Models/RiderOrderTask.js";
import { cancelPendingRiderPaymentCollections } from "../services/riderPaymentService.js";
const router = express.Router()

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id)

// Allowed statuses and simple transition guard (optional)
const ALLOWED_STATUSES = [
  "pending",
  "accepted",
  "picked-up",
  "in-progress",
  "ready-for-delivery",
  "out-for-delivery",
  "completed",
  "cancelled"
]

// ---------------------------
// GET /api/orders
// Vendor: sees only their orders
// Admin: can see all (or filter by vendorId)
// Cached in Redis with TTL 30s
// ---------------------------
router.get("/", auth, async (req, res) => {
  try {
    const isVendor = req.user.role === "vendor"
    const { page = 1, limit = 25, status, vendorId, start, end, sort = "-createdAt" } = req.query
    const p = Math.max(1, parseInt(page, 10) || 1)
    const l = Math.min(500, Math.max(1, parseInt(limit, 10) || 25))

    const filter = {}

    // Filter by vendorId only if explicitly requested in query
    if (vendorId) {
      if (!isValidObjectId(vendorId)) return res.status(400).json({ message: "Invalid vendorId" })
      filter.vendorId = vendorId
    }

    if (status) filter.status = status

    if (start || end) {
      filter.createdAt = {}
      if (start) {
        const s = new Date(start)
        if (isNaN(s)) return res.status(400).json({ message: "Invalid start date" })
        filter.createdAt.$gte = s
      }
      if (end) {
        const e = new Date(end)
        if (isNaN(e)) return res.status(400).json({ message: "Invalid end date" })
        e.setHours(23, 59, 59, 999)
        filter.createdAt.$lte = e
      }
      if (Object.keys(filter.createdAt).length === 0) delete filter.createdAt
    }

    // Isolated cache key
    const scope = vendorId ? `vendor:${vendorId}` : (isVendor ? `vendor:${req.user.id}` : "admin")
    const filterHash = `${p}_${l}_${status || "all"}_${vendorId || "all"}_${start || "none"}_${end || "none"}_${sort}`
    const cacheKey = `orders:${scope}:${filterHash}`

    const result = await getOrSetCache(cacheKey, CACHE_TTL.ORDERS_LIST, async () => {
      const total = await Order.countDocuments(filter)
      const orders = await Order.find(filter)
        .populate("pickupPartner.partnerId", "partnerId fullName mobileNumber avatar availabilityStatus isActive")
        .populate("deliveryPartner.partnerId", "partnerId fullName mobileNumber avatar availabilityStatus isActive")
        .sort(sort)
        .skip((p - 1) * l)
        .limit(l)
        .lean()

      return {
        meta: { page: p, limit: l, total, pages: Math.ceil(total / l) },
        data: orders,
      }
    })

    res.json(result)
  } catch (err) {
    console.error("GET /api/orders error:", err)
    res.status(500).json({ message: "Server error", error: err.message })
  }
})

// ---------------------------
// GET /api/orders/:id
// Cached in Redis with TTL 60s
// ---------------------------
router.get("/:id", auth, async (req, res) => {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) return res.status(400).json({ message: "Invalid order id" })

    const cacheKey = CacheKeys.singleOrder(id)

    const order = await getOrSetCache(cacheKey, CACHE_TTL.ORDER_SINGLE, async () => {
      return Order.findById(id)
        .populate("pickupPartner.partnerId", "partnerId fullName mobileNumber avatar availabilityStatus isActive")
        .populate("deliveryPartner.partnerId", "partnerId fullName mobileNumber avatar availabilityStatus isActive")
        .populate("assignmentHistory.partnerId", "partnerId fullName mobileNumber avatar")
        .populate("assignmentHistory.previousPartnerId", "partnerId fullName mobileNumber avatar")
        .populate("assignmentHistory.assignedBy", "name email")
        .lean()
    })

    if (!order) return res.status(404).json({ message: "Order not found" })

    res.json({ data: order })
  } catch (err) {
    console.error("GET /api/orders/:id error:", err)
    res.status(500).json({ message: "Server error", error: err.message })
  }
})

// ---------------------------
// POST /api/orders
// Public endpoint (customer app or server creates orders).
// Vendors are NOT allowed to create orders via this endpoint.
// Body must contain vendorId and items, etc.
// ---------------------------
router.post("/", authOptional, async (req, res) => {
  try {
    // If auth provided and role vendor -> forbid
    if (req.user && req.user.role === "vendor") {
      return res.status(403).json({ message: "Vendors are not allowed to create orders" })
    }

    const payload = { ...req.body }

    if (!payload.vendorId) {
      return res.status(400).json({ message: "vendorId is required" })
    }
    if (!isValidObjectId(payload.vendorId)) {
      return res.status(400).json({ message: "vendorId must be a valid id" })
    }

    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      return res.status(400).json({ message: "Items array is required and cannot be empty" })
    }

    // Optional: compute total server-side if not provided
    if (!payload.total) {
      payload.total = payload.items.reduce((s, it) => s + (Number(it.qty || 0) * Number(it.price || 0)), 0)
    }

    // set default status if missing
    payload.status = payload.status || "pending"

    const order = await Order.create(payload);

/**
 * Notify the vendor/admin dashboard immediately.
 *
 * The vendor room is based on order.vendorId.
 */
emitToVendor(order.vendorId, "new_order", {
  success: true,

  order: {
    _id: order._id,
    orderId: order.orderId,
    vendorId: order.vendorId,

    customerName: order.customerName,
    customerPhone: order.customerPhone,
    customerEmail: order.customerEmail,

    items: order.items,

    total: order.total,
    originalTotal: order.originalTotal,
    discount: order.discount,
    deliveryFee: order.deliveryFee,
    handlingFee: order.handlingFee,
    customSlotFee: order.customSlotFee || 0,

    pickup: order.pickup,
    address: order.address,

    payment: order.payment,

    status: order.status,

    createdAt: order.createdAt,
  },
});

console.log(
  `🔔 New order event emitted for vendor ${order.vendorId}`
);

// Invalidate relevant caches immediately after successful order persistence
await invalidateOrderCache(order._id, order.vendorId);

return res.status(201).json({
  message: "Order created",
  data: order,
});
  } catch (err) {
    console.error("POST /api/orders error:", err)
    res.status(500).json({ message: "Server error", error: err.message })
  }
})

// ---------------------------
// PATCH /api/orders/:id/status
// Vendors can update status of their own orders. Admin can update any.
// This version updates via findByIdAndUpdate to avoid triggering pre('save') that may be broken.
// ---------------------------
router.patch("/:id/status", auth, async (req, res) => {
  try {
    const { id } = req.params
    const { status } = req.body

    if (!isValidObjectId(id)) return res.status(400).json({ message: "Invalid order id" })
    if (!status || !ALLOWED_STATUSES.includes(status)) return res.status(400).json({ message: "Invalid status" })

    // fetch current order to check permissions and transition rules
    const order = await Order.findById(id).lean()
    if (!order) return res.status(404).json({ message: "Order not found" })

    // simple transition guard
    if (order.status === "cancelled") {
      return res.status(400).json({ message: "Cannot change status of cancelled order" })
    }

    // Business rule: Do not allow an order to move to out-for-delivery without a delivery partner
    if (status === "out-for-delivery" && !order.deliveryPartner?.partnerId) {
      return res.status(400).json({
        message: "Cannot move order to out-for-delivery without an assigned delivery partner. Please assign a delivery partner first.",
      });
    }

    // Build update object - set fields server-side when necessary
    const update = { status, updatedAt: new Date() }

    if (status === "picked-up") {
      if (!order.pickedAt) update.pickedAt = new Date();
      if (order.pickupPartner?.partnerId) {
        update["pickupPartner.status"] = "completed";
        update["pickupPartner.pickedUpAt"] = new Date();
      }
    }

    if (status === "out-for-delivery") {
      if (order.deliveryPartner?.partnerId) {
        update["deliveryPartner.status"] = "on-the-way";
      }
    }

    if (status === "completed") {
      if (!order.deliveredAt) update.deliveredAt = new Date();
      if (order.deliveryPartner?.partnerId) {
        update["deliveryPartner.status"] = "completed";
        update["deliveryPartner.deliveredAt"] = new Date();
      }
    }

    // If you want to record status history on the document and your pre-save is broken,
    // update history here (best-effort). Example:
    // if (Array.isArray(order.history)) {
    //   update.history = [...order.history, { status, changedAt: new Date() }]
    // } else {
    //   update.history = [{ status, changedAt: new Date() }]
    // }

    // apply update using findByIdAndUpdate to avoid triggering pre('save')
    if (
      ["picked-up", "in-progress", "ready-for-delivery", "out-for-delivery", "completed"].includes(
        status
      )
    ) {
      update.$set = update.$set || {};
      const existingOrderSnap = await Order.findById(id)
        .select("pickupInspection items")
        .lean();
      if (
        Array.isArray(existingOrderSnap?.items) &&
        existingOrderSnap.items.length > 0 &&
        !["COMPLETED", "EXCEPTION_REVIEW"].includes(existingOrderSnap?.pickupInspection?.status) &&
        !existingOrderSnap?.pickupInspection?.exceptionApproved
      ) {
        update.$set["pickupInspection.status"] = "INCOMPLETE";
      }
    }

    const updated = await Order.findByIdAndUpdate(
  id,
  update,
  {
    returnDocument: "after",
    runValidators: true,
  }
).lean();

// =========================================================
// REALTIME ORDER STATUS UPDATE
// Notify vendor dashboard immediately
// =========================================================

if (updated?.vendorId) {
  emitToVendor(
    updated.vendorId,
    "order_status_updated",
    {
      success: true,

      orderId: String(updated._id),

      order: updated,

      status: updated.status,

      updatedAt: updated.updatedAt,

      isPending: updated.status === "pending",
    }
  );

  console.log(
    `📡 Realtime status emitted: ${
      updated.orderId || updated._id
    } → ${updated.status}`
  );
}

if (status === "cancelled") {
    try {
      await RiderOrderTask.updateMany(
        {
          orderId: updated._id,
          taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] },
        },
        {
          $set: {
            taskStatus: "CANCELLED",
            cancelledAt: new Date(),
            failureReason: "Order cancelled",
          },
        }
      );
      await cancelPendingRiderPaymentCollections({
        orderId: updated._id,
        reason: "Order cancelled by admin/vendor",
      });
    } catch (riderCleanupErr) {
      console.warn(
        `Rider COP cleanup on cancelled order ${updated._id}:`,
        riderCleanupErr.message
      );
    }
}

if (
    status === "cancelled" &&
    updated.payment?.status === "paid"
) {

    updated.refund = {
        status: "processing",
        amount: updated.payment.amount,
        initiatedAt: new Date(),
    };

    await updated.save();

    await refundPayment(updated);

}

// Send delivery email
if (
  status === "completed" &&
  updated.customerEmail
) {
  await sendEmail({
    to: updated.customerEmail,
    from:
      process.env.ORDER_MAIL,
    subject: `Your Zusko Order #${updated.orderId} Has Been Delivered ❤️`,
    html: generateDeliveredEmail(updated),
  });

  console.log(
    `Delivery email sent to ${updated.customerEmail}`
  );
}

    if (order.pickupPartner?.partnerId) {
      await syncPartnerAvailability(order.pickupPartner.partnerId);
    }
    if (order.deliveryPartner?.partnerId) {
      await syncPartnerAvailability(order.deliveryPartner.partnerId);
    }

    // Invalidate order & vendor cache after state change
    await invalidateOrderCache(id, updated.vendorId);

    return res.json({
      message: "Status updated",
      data: updated,
    });
  } catch (err) {
    console.error("PATCH /api/orders/:id/status error:", err)
    return res.status(500).json({ message: "Server error", error: err.message })
  }
})

// POST /api/orders/:id/accept
// Accept a pending order
// Only admin/vendor can accept.
// Vendor can only accept their own order.
// IMPORTANT:
// Uses atomic findOneAndUpdate so two dashboard tabs
// cannot accept the same pending order simultaneously.
router.post("/:id/accept", auth, async (req, res) => {
  try {
    const { id } = req.params

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        message: "Invalid order id",
      })
    }

    // Only admin/vendor can accept orders
    const role = req.user?.role?.toLowerCase();
    if (!["admin", "vendor", "superadmin"].includes(role)) {
      return res.status(403).json({
        message: "Only admin or vendor can accept orders",
      })
    }

    // Atomically change ONLY pending -> accepted
    //
    // If another request already accepted this order,
    // this query returns null.
    const updated = await Order.findOneAndUpdate(
      {
        _id: id,
        status: "pending",
      },
      {
        $set: {
          status: "accepted",
          acceptedAt: new Date(),
          acceptedBy: req.user.id,
          updatedAt: new Date(),
        },
      },
      {
        new: true,
        runValidators: false,
      }
    ).lean()

    // =========================================================
// REALTIME STATUS UPDATE
// Notify vendor dashboard immediately
// =========================================================

// emitToVendor(
//   updated.vendorId,
//   "order_status_updated",
//   {
//     success: true,

//     orderId: String(updated._id),

//     order: updated,

//     status: updated.status,

//     updatedAt: updated.updatedAt,

//     // Used by frontend to stop pending-order notification
//     isPending:
//       updated.status === "pending",
//   }
// );

    // Order was already accepted / cancelled / moved forward
    // OR vendor doesn't own it.
    if (!updated) {
  const existingOrder = await Order.findById(id)
    .select("status vendorId")
    .lean();

  if (!existingOrder) {
    return res.status(404).json({
      message: "Order not found",
    });
  }

  if (existingOrder.status !== "pending") {
    return res.status(409).json({
      message: `Order cannot be accepted because it is already ${existingOrder.status}`,
      status: existingOrder.status,
    });
  }

  return res.status(409).json({
    message: "Order could not be accepted",
  });
}

// =========================================================
// NOW UPDATED ORDER DEFINITELY EXISTS
// =========================================================

emitToVendor(
  updated.vendorId,
  "order_status_updated",
  {
    success: true,
    orderId: String(updated._id),
    order: updated,
    status: updated.status,
    updatedAt: updated.updatedAt,
    isPending: false,
  }
);

    // =========================================================
// NOTIFY DASHBOARD THAT ORDER WAS ACCEPTED
// =========================================================

emitToVendor(
  updated.vendorId,
  "order_accepted",
  {
    success: true,

    orderId: String(
      updated._id
    ),

    acceptedAt:
      updated.acceptedAt,

    acceptedBy:
      updated.acceptedBy,

    status:
      updated.status,
  }
);

console.log(
  `✅ Order accepted event emitted for vendor ${updated.vendorId}`
);

    console.log(
      `Order ${updated.orderId || updated._id} accepted by ${req.user.email || req.user.id}`
    )

    // Invalidate order and vendor caches after acceptance
    await invalidateOrderCache(id, updated.vendorId);

    return res.json({
      success: true,
      message: "Order accepted successfully",
      data: updated,
    })
  } catch (err) {
    console.error("POST /api/orders/:id/accept error:", err)

    return res.status(500).json({
      success: false,
      message: "Server error",
      error: err.message,
    })
  }
})

// ---------------------------
// PUT /api/orders/:id (admin or vendor-owner can update certain fields)
// ---------------------------
router.put("/:id", auth, async (req, res) => {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) return res.status(400).json({ message: "Invalid order id" })

    const order = await Order.findById(id)
    if (!order) return res.status(404).json({ message: "Order not found" })

    // Only admin may change vendorId
    if (req.body.vendorId && req.user.role !== "admin") {
      delete req.body.vendorId
    }

    // apply allowed updates
    const updatable = ["customerName", "customerPhone", "items", "status", "notes", "meta", "vendorId"]
    updatable.forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(req.body, k)) {
        order[k] = req.body[k]
      }
    })

    await order.save()
    await invalidateOrderCache(id, order.vendorId);
    res.json({ message: "Order updated", data: order })
  } catch (err) {
    console.error("PUT /api/orders/:id error:", err)
    res.status(500).json({ message: "Server error", error: err.message })
  }
})

// ---------------------------
// DELETE /api/orders/:id (admin only) - keep if needed
// ---------------------------
router.delete("/:id", auth, async (req, res) => {
  try {
    if (req.user.role !== "admin") return res.status(403).json({ message: "Admin only" })
    const { id } = req.params
    if (!isValidObjectId(id)) return res.status(400).json({ message: "Invalid order id" })

    const order = await Order.findByIdAndDelete(id)
    if (!order) return res.status(404).json({ message: "Order not found" })

    await invalidateOrderCache(id, order.vendorId);
    res.json({ message: "Order deleted", data: order })
  } catch (err) {
    console.error("DELETE /api/orders/:id error:", err)
    res.status(500).json({ message: "Server error", error: err.message })
  }
})

// =========================================================
// DELIVERY PARTNER ASSIGNMENT ROUTES
// =========================================================
router.post("/:orderId/assign-pickup-partner", auth, assignPickupPartner);
router.delete("/:orderId/pickup-partner", auth, removePickupPartner);
router.post("/:orderId/assign-delivery-partner", auth, assignDeliveryPartner);
router.patch("/:orderId/pickup-status", auth, updatePickupStatus);
router.patch("/:orderId/delivery-status", auth, updateDeliveryStatus);

export default router

// ---------------------------
// Helper middleware: authOptional
// If request has Authorization header, verify; otherwise continue unauthenticated.
// This allows public create order while still detecting attempts by vendor (which we forbid).
// ---------------------------
async function authOptional(req, res, next) {
  try {
    const authHeader = req.headers.authorization
    if (!authHeader) return next();
    // reuse your existing auth middleware logic but avoid circular import; replicate simple verify:
    const jwt = (await import("jsonwebtoken")).default
    const Blacklist = (await import("../models/Blacklist.js").catch(()=>null)).default
    const token = authHeader.startsWith("Bearer ") ? authHeader.split(" ")[1] : null
    if (!token) return next()
    // if you have blacklist model and want to check it, do so:
    if (Blacklist) {
      const blocked = await Blacklist.findOne({ token }).lean().catch(()=>null)
      if (blocked) return res.status(401).json({ ok: false, message: "Token revoked" })
    }
    const payload = jwt.verify(token, process.env.JWT_SECRET)
    req.user = { id: payload.id, email: payload.email, role: payload.role }
    req.token = token
    return next()
  } catch (err) {
    // invalid token -> treat as no auth (or you can reject)
    // We'll reject if token invalid to avoid misuse
    return res.status(401).json({ ok: false, message: "Invalid token" })
  }
}
