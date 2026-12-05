// backend/models/Order.js

import mongoose from "mongoose";

const { Schema } = mongoose;

const ItemSchema = new Schema(
  {
    clothId: {
      type: Schema.Types.ObjectId,
      ref: "Pricing",
    },

    pricingId: {
      type: Schema.Types.ObjectId,
      ref: "Pricing",
    },

    name: {
      type: String,
      required: true,
    },

    qty: {
      type: Number,
      required: true,
      min: 1,
    },

    price: {
      type: Number,
      required: true,
      min: 0,
    },

    finalPrice: {
      type: Number,
      default: 0,
    },

    originalPrice: {
      type: Number,
      default: 0,
    },

    discountAmount: {
      type: Number,
      default: 0,
    },

    discountPercentage: {
      type: Number,
      default: 0,
    },

    lineTotal: {
      type: Number,
      default: 0,
    },

    originalLineTotal: {
      type: Number,
      default: 0,
    },

    appliedPromotionName: {
      type: String,
      default: "",
    },

    appliedPromotion: {
      id: { type: Schema.Types.ObjectId, ref: "Promotion" },
      name: { type: String, default: "" },
      badgeText: { type: String, default: "" },
      discountType: { type: String, default: "" },
      discountValue: { type: Number, default: 0 },
    },

    service: {
      type: String,
      default: "",
    },

    category: {
      type: String,
      default: "",
    },

    variant: {
      type: String,
      default: "",
    },

    careLevel: {
      type: String,
      enum: ["regular", "premium"],
      default: "regular",
    },
  },
  { _id: false }
);

// ========================================
// ORDER STATUS
// ========================================

const STATUS_ENUM = [
  "pending",
  "accepted",
  "picked-up",
  "in-progress",
  "ready-for-delivery",
  "out-for-delivery",
  "completed",
  "cancelled",
];

// ========================================
// PAYMENT STATUS
// ========================================

const PAYMENT_STATUS_ENUM = [
  "pending",
  "initiated",
  "paid",
  "failed",
  "refunded",
  "cod",
];

// ========================================
// ORDER SCHEMA
// ========================================

const OrderSchema = new Schema(
  {
    // ========================================
    // ORDER ID
    // ========================================

    orderId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    // ========================================
    // VENDOR
    // ========================================

    vendorId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    // ========================================
    // CUSTOMER
    // ========================================

    customerName: {
      type: String,
      default: "Guest",
    },

    customerPhone: {
      type: String,
    },

    customerId: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },

    // ========================================
    // ORDER ITEMS
    // ========================================

    items: {
      type: [ItemSchema],
      default: [],
    },

    // ========================================
    // ORDER TOTALS
    // ========================================

    total: {
      type: Number,
      min: 0,
      default: 0,
    },

    originalTotal: {
      type: Number,
      default: 0,
    },

    discount: {
      type: Number,
      default: 0,
    },

    promotionalDiscount: {
      type: Number,
      default: 0,
    },

    deliveryFee: {
      type: Number,
      default: 0,
    },

    handlingFee: {
      type: Number,
      default: 0,
    },

    customSlotFee: {
      type: Number,
      default: 0,
    },

    // ========================================
    // PAYMENT
    // ========================================

    payment: {
      status: {
        type: String,
        enum: PAYMENT_STATUS_ENUM,
        default: "pending",
        index: true,
      },

      method: {
        type: String,
        // UPI, Razorpay, COD, Wallet, etc.
      },

      transactionId: {
        type: String,
        index: true,
      },

      amount: {
        type: Number,
        min: 0,
        default: 0,
      },
    },

    // ========================================
    // ORDER QR CODE
    // ========================================
    //
    // IMPORTANT:
    // These fields are intentionally OUTSIDE
    // the payment object.
    //
    // qrId = random unique token stored in DB
    // qrGeneratedAt = time QR was generated
    // qrLink = optional future scan URL
    // qrExpiresAt = optional future expiry
    //
    // QR image itself is generated at runtime
    // and is NOT stored in MongoDB.
    // ========================================

    qrId: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
    },

    qrGeneratedAt: {
      type: Date,
      default: null,
    },

    qrLink: {
      type: String,
      default: null,
    },

    qrExpiresAt: {
      type: Date,
      default: null,
    },

    // ========================================
    // PICKUP
    // ========================================

    pickup: {
      date: String,
      time: String,
      slotId: {
        type: String,
        default: "",
      },
      isCustomSlot: {
        type: Boolean,
        default: false,
      },
      customTime: {
        type: String,
        default: "",
      },
    },

    delivery: {
      date: {
        type: String,
        default: "",
        index: true,
      },
      time: {
        type: String,
        default: "",
      },
      slotId: {
        type: String,
        default: "",
      },
    },

    // ========================================
    // ADDRESS
    // ========================================

    address: {
      fullAddress: String,
      landmark: String,
      city: String,
      pincode: String,
    },

    // ========================================
    // PAYMENT / REFUND DATES
    // ========================================

    paidAt: {
      type: Date,
    },

    refundedAt: {
      type: Date,
    },

    // ========================================
    // REFUND
    // ========================================

    refund: {
      status: {
        type: String,
        enum: ["none", "processing", "refunded", "failed"],
        default: "none",
      },

      refundId: String,

      amount: Number,

      initiatedAt: Date,

      completedAt: Date,
    },

    // ========================================
    // RATING
    // ========================================

    rating: {
      stars: {
        type: Number,
        min: 1,
        max: 5,
      },

      review: {
        type: String,
        default: "",
      },

      ratedAt: Date,
    },

    // ========================================
    // ORDER STATUS
    // ========================================

    status: {
      type: String,
      enum: STATUS_ENUM,
      default: "pending",
      index: true,
    },

    // ========================================
    // ORDER ACCEPTANCE
    // ========================================

    acceptedAt: {
      type: Date,
      default: null,
    },

    pickupInspection: {
      status: {
        type: String,
        enum: ["NOT_STARTED", "IN_PROGRESS", "COMPLETED", "INCOMPLETE", "EXCEPTION_REVIEW"],
        default: "NOT_STARTED",
      },
      totalGarments: { type: Number, default: 0 },
      completedGarments: { type: Number, default: 0 },
      totalPhotos: { type: Number, default: 0 },
      customerConsentConfirmed: { type: Boolean, default: false },
      customerConsentAt: { type: Date, default: null },
      exceptionApproved: { type: Boolean, default: false },
      exceptionReason: { type: String, default: "" },
      exceptionApprovedBy: { type: Schema.Types.ObjectId, default: null },
      exceptionApprovedAt: { type: Date, default: null },
      lastUpdatedAt: { type: Date, default: null },
    },

    acceptedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    // ========================================
    // PICKED / DELIVERED
    // ========================================

    pickedAt: {
      type: Date,
      default: null,
    },

    deliveredAt: {
      type: Date,
      default: null,
    },

    // ========================================
    // DELIVERY PARTNER ASSIGNMENTS
    // ========================================

    pickupPartner: {
      partnerId: {
        type: Schema.Types.ObjectId,
        ref: "DeliveryPartner",
        default: null,
        index: true,
      },
      assignedAt: {
        type: Date,
        default: null,
      },
      assignedBy: {
        type: Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      status: {
        type: String,
        enum: ["assigned", "on-the-way", "completed"],
        default: "assigned",
      },
      pickedUpAt: {
        type: Date,
        default: null,
      },
    },

    deliveryPartner: {
      partnerId: {
        type: Schema.Types.ObjectId,
        ref: "DeliveryPartner",
        default: null,
        index: true,
      },
      assignedAt: {
        type: Date,
        default: null,
      },
      assignedBy: {
        type: Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      status: {
        type: String,
        enum: ["assigned", "on-the-way", "completed"],
        default: "assigned",
      },
      deliveredAt: {
        type: Date,
        default: null,
      },
    },

    assignmentHistory: {
      type: [
        {
          assignmentType: {
            type: String,
            enum: ["pickup", "delivery"],
            required: true,
          },
          previousPartnerId: {
            type: Schema.Types.ObjectId,
            ref: "DeliveryPartner",
            default: null,
          },
          partnerId: {
            type: Schema.Types.ObjectId,
            ref: "DeliveryPartner",
            default: null,
          },
          assignedBy: {
            type: Schema.Types.ObjectId,
            ref: "User",
            default: null,
          },
          assignedAt: {
            type: Date,
            default: Date.now,
          },
          status: {
            type: String,
            default: "assigned",
          },
          note: {
            type: String,
            default: "",
          },
        },
      ],
      default: [],
    },

    // ========================================
    // NOTES
    // ========================================

    notes: {
      type: String,
    },

    // ========================================
    // META
    // ========================================

    meta: {
      type: Schema.Types.Mixed,
      default: {},
    },

    // ========================================
    // TIMESTAMPS
    // ========================================

    createdAt: {
      type: Date,
      default: Date.now,
    },

    updatedAt: {
      type: Date,
      default: Date.now,
    },

    // ========================================
    // ORDER STATUS HISTORY
    // ========================================

    history: {
      type: [
        {
          status: {
            type: String,
            enum: STATUS_ENUM,
            required: true,
          },

          changedAt: {
            type: Date,
            default: Date.now,
          },

          note: {
            type: String,
          },
        },
      ],

      default: [],
    },
  },
  {
    timestamps: {
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
    collection: "orders",
  }
);

// ========================================
// PRE-SAVE HOOK
// Recompute total + payment amount
// + push status history
// ========================================

OrderSchema.pre("save", function (next) {
  try {
    if (Array.isArray(this.items) && this.items.length) {
      const sum = this.items.reduce(
        (acc, item) =>
          acc + Number(item.qty || 0) * Number(item.price || 0),
        0
      );

      this.total = sum;
    } else {
      this.total = 0;
    }

    if (this.payment) {
      this.payment.amount = this.total;

      if (this.payment.status === "paid" && !this.paidAt) {
        this.paidAt = new Date();
      }
    }

    if (
      typeof this.isModified === "function" &&
      this.isModified("status")
    ) {
      this.history = this.history || [];

      this.history.push({
        status: this.status,
        changedAt: new Date(),
      });
    }

    this.updatedAt = new Date();

    if (!this.createdAt) {
      this.createdAt = new Date();
    }

    next();
  } catch (err) {
    next(err);
  }
});

// ========================================
// PRE FIND ONE AND UPDATE
//
// Used by findByIdAndUpdate()
// Keeps totals, status history,
// timestamps and payment in sync.
// ========================================

OrderSchema.pre("findOneAndUpdate", function () {
  try {
    const update = this.getUpdate();

    if (!update) return;

    // ========================================
    // STATUS NORMALIZER
    // ========================================

    const normalize = (s) =>
      String(s || "")
        .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "");

    // ========================================
    // Ensure $set / $push exist
    // ========================================

    update.$set = update.$set || {};
    update.$push = update.$push || {};

    // ========================================
    // ITEMS -> RECOMPUTE TOTAL
    // ========================================

    const itemsBeingSet =
      (update.$set &&
        Array.isArray(update.$set.items)) ||
      Array.isArray(update.items);

    if (itemsBeingSet) {
      const items = Array.isArray(update.$set.items)
        ? update.$set.items
        : update.items;

      const sum = items.reduce(
        (acc, it) =>
          acc +
          Number(it.qty || 0) *
            Number(it.price || 0),
        0
      );

      update.$set.total = sum;

      // Remove conflicting top-level values
      if (typeof update.total !== "undefined") {
        delete update.total;
      }

      if (typeof update.items !== "undefined") {
        delete update.items;
      }
    }

    // ========================================
    // CANONICALIZE STATUS
    // ========================================

    const rawStatus =
      (update.$set && update.$set.status) ||
      update.status ||
      null;

    let finalStatus = null;

    if (rawStatus) {
      const matched = STATUS_ENUM.find(
        (s) =>
          normalize(s) === normalize(rawStatus)
      );

      finalStatus = matched || rawStatus;

      update.$set.status = finalStatus;

      if (update.status) {
        delete update.status;
      }
    }

    // ========================================
    // PREPARE HISTORY ENTRY
    // ========================================

    const historyEntry = finalStatus
      ? {
          status: finalStatus,
          changedAt: new Date(),
        }
      : null;

    // ========================================
    // RESOLVE HISTORY CONFLICTS
    // ========================================

    const topLevelHistory = Array.isArray(
      update.history
    )
      ? update.history
      : null;

    const setHistory = Array.isArray(
      update.$set.history
    )
      ? update.$set.history
      : null;

    const pushHistory =
      update.$push &&
      update.$push.history
        ? update.$push.history
        : null;

    if (historyEntry) {
      if (topLevelHistory || setHistory) {
        const base = Array.isArray(setHistory)
          ? setHistory.slice()
          : Array.isArray(topLevelHistory)
          ? topLevelHistory.slice()
          : [];

        base.push(historyEntry);

        update.$set.history = base;

        if (update.history) {
          delete update.history;
        }

        if (
          update.$push &&
          update.$push.history
        ) {
          delete update.$push.history;
        }
      } else if (pushHistory) {
        // ----------------------------------------
        // $push.history is already present
        // ----------------------------------------

        if (Array.isArray(pushHistory)) {
          const base = pushHistory.slice();

          base.push(historyEntry);

          update.$set.history = base;

          delete update.$push.history;
        } else if (
          typeof pushHistory === "object" &&
          pushHistory.$each &&
          Array.isArray(pushHistory.$each)
        ) {
          pushHistory.$each.push(historyEntry);

          update.$push.history = pushHistory;
        } else {
          update.$push.history = {
            $each: [
              pushHistory,
              historyEntry,
            ],
          };
        }
      } else {
        // ----------------------------------------
        // No existing history update
        // ----------------------------------------

        update.$push.history = historyEntry;
      }
    }

    // ========================================
    // ACCEPTED AT
    // ========================================

    if (
      finalStatus === "accepted" &&
      !("acceptedAt" in update.$set) &&
      !("acceptedAt" in update)
    ) {
      update.$set.acceptedAt = new Date();

      if (update.acceptedAt) {
        delete update.acceptedAt;
      }
    }

    // ========================================
    // PICKED AT
    // ========================================

    if (
      finalStatus === "in-progress" &&
      !("pickedAt" in update.$set) &&
      !("pickedAt" in update)
    ) {
      update.$set.pickedAt = new Date();

      if (update.pickedAt) {
        delete update.pickedAt;
      }
    }

    // ========================================
    // DELIVERED AT
    // ========================================

    if (
      finalStatus === "completed" &&
      !("deliveredAt" in update.$set) &&
      !("deliveredAt" in update)
    ) {
      update.$set.deliveredAt = new Date();

      if (update.deliveredAt) {
        delete update.deliveredAt;
      }
    }

    // ========================================
    // UPDATED AT
    // ========================================

    update.$set.updatedAt = new Date();

    // ========================================
    // CLEAN CONFLICTING TOP-LEVEL FIELDS
    // ========================================

    if (
      typeof update.total !== "undefined" &&
      typeof update.$set.total !== "undefined"
    ) {
      delete update.total;
    }

    if (
      typeof update.status !== "undefined" &&
      typeof update.$set.status !== "undefined"
    ) {
      delete update.status;
    }

    if (
      typeof update.history !== "undefined" &&
      typeof update.$set.history !== "undefined"
    ) {
      delete update.history;
    }

    // ========================================
    // PAYMENT SYNC
    // ========================================

    if (
      update.$set &&
      update.$set["payment.status"] === "paid"
    ) {
      update.$set["payment.paidAt"] =
        new Date();
    }

    if (
      update.$set &&
      update.$set.total &&
      update.$set["payment.amount"] === undefined
    ) {
      update.$set["payment.amount"] =
        update.$set.total;
    }

    // ========================================
    // WRITE BACK RESOLVED UPDATE
    // ========================================

    this.setUpdate(update);
  } catch (err) {
    console.error(
      "Order pre-findOneAndUpdate error (conflict-resolver):",
      err
    );
  }
});

// ========================================
// HIGH-PERFORMANCE COMPOUND INDEXES
// ========================================

OrderSchema.index({ vendorId: 1, createdAt: -1 });
OrderSchema.index({ vendorId: 1, status: 1, createdAt: -1 });
OrderSchema.index({ status: 1, createdAt: -1 });
OrderSchema.index({ vendorId: 1, orderId: 1 });
OrderSchema.index({ "pickupPartner.partnerId": 1, status: 1 });
OrderSchema.index({ "deliveryPartner.partnerId": 1, status: 1 });

// ========================================
// STATIC HELPER
// ========================================

OrderSchema.statics.getAllowedStatuses =
  function () {
    return STATUS_ENUM.slice();
  };

// ========================================
// EXPORT
// ========================================

export default mongoose.model("Order", OrderSchema);