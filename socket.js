// backend/socket.js

import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import Order from "./Models/Order.js";
import Rider from "./Models/Rider.js";
import RiderOrderTask from "./Models/RiderOrderTask.js";
import Vendor from "./Models/Vendor.js";
import User from "./Models/User.model.js";
import { isCloudflareWorker } from "./utils/runtime.js";

let io = null;

/**
 * Initialize Socket.IO preserving existing Vendor Dashboard behavior
 * while supporting authenticated Rider, Admin Operations, and Task rooms.
 */
export function initSocket(server) {
  const inWorker = isCloudflareWorker();
  io = new Server(server, {
    ...(inWorker ? { transports: ["polling"], allowUpgrades: false } : {}),
    cors: {
      origin: [
        "http://localhost:5173",
        "http://localhost:5174",
        "http://localhost:5175",
        "http://localhost:5176",
        "https://zusko.in",
        "https://www.zusko.in",
        "https://rider.zusko.in",
        "https://admin.zusko.in",
        "https://business.zusko.in",
        "https://adminzusko.vercel.app",
      ],
      methods: ["GET", "POST"],
      credentials: true,
    },
  });

  // Authenticate JWT if supplied during Socket handshake
  io.use(async (socket, next) => {
    const rawToken =
      socket.handshake?.auth?.token ||
      socket.handshake?.headers?.authorization ||
      socket.handshake?.query?.token ||
      "";
    const token =
      typeof rawToken === "string" && rawToken.startsWith("Bearer ")
        ? rawToken.slice(7).trim()
        : String(rawToken || "").trim();

    if (!token) {
      socket.data.principal = null;
      return next();
    }

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (decoded.tokenType === "rider_access" && decoded.role === "RIDER") {
        const rider = await Rider.findById(decoded.id)
          .select("riderId name isActive accountStatus emailVerified adminApproved tokenVersion")
          .lean();
        if (
          rider &&
          rider.isActive &&
          rider.accountStatus === "ACTIVE" &&
          rider.emailVerified &&
          rider.adminApproved !== false &&
          Number(rider.tokenVersion || 0) === Number(decoded.tokenVersion ?? -1)
        ) {
          socket.data.principal = {
            type: "RIDER",
            id: String(rider._id),
            riderId: rider.riderId,
            name: rider.name,
          };
          return next();
        }
        return next(new Error("AUTH_FORBIDDEN: Rider authentication invalid."));
      }

      if (decoded.id) {
        const vendor = await Vendor.findById(decoded.id).select("name role isActive").lean();
        if (vendor && vendor.isActive !== false) {
          socket.data.principal = {
            type: "ADMIN",
            id: String(vendor._id),
            role: String(vendor.role || "vendor").toUpperCase(),
          };
          return next();
        }
        const user = await User.findById(decoded.id).select("fullName role").lean();
        if (user && String(user.role || "").toLowerCase() === "admin") {
          socket.data.principal = {
            type: "ADMIN",
            id: String(user._id),
            role: "ADMIN",
          };
          return next();
        }
      }
      return next(new Error("AUTH_INVALID: Socket token rejected."));
    } catch {
      return next(new Error("AUTH_INVALID: Invalid socket token."));
    }
  });

  io.on("connection", (socket) => {
    console.log("🔌 Dashboard/Operations connected:", socket.id);

    const principal = socket.data.principal;
    if (principal?.type === "RIDER") {
      socket.join(`rider:${principal.id}`);
      if (principal.riderId) socket.join(`rider:code:${principal.riderId}`);
    } else if (principal?.type === "ADMIN") {
      socket.join("admin:operations");
      socket.join("admin_dashboard");
      socket.join("orders");
    }

    /**
     * Vendor/Admin joins dashboard rooms (preserves existing Admin Frontend compatibility).
     */
    socket.on("join_dashboard", async (payload = {}) => {
      if (socket.data.principal?.type === "RIDER") {
        return; // Riders cannot join admin dashboard room
      }

      const { userId, role } = payload;

      if (userId) {
        socket.join(`vendor:${userId}`);
      }

      socket.join("admin_dashboard");
      socket.join("admin:operations");
      socket.join("orders");

      console.log(
        `📡 ${role || "operator"} connected to admin_dashboard (vendor:${userId || "central"})`
      );

      try {
        const pendingOrders = await Order.find({ status: "pending" })
          .sort({ createdAt: -1 })
          .limit(50)
          .lean();

        socket.emit("initial_pending_orders", {
          success: true,
          count: pendingOrders.length,
          orders: pendingOrders,
        });
      } catch (err) {
        console.warn("Could not fetch initial pending orders for socket:", err.message);
      }

      socket.emit("dashboard_connected", {
        success: true,
        room: userId ? `vendor:${userId}` : "admin_dashboard",
        adminRoom: "admin_dashboard",
      });
    });

    socket.on("join:task", async (payload = {}, ack) => {
      try {
        if (!principal) {
          if (typeof ack === "function") {
            ack({ success: false, code: "AUTH_REQUIRED", message: "JWT required for task rooms." });
          }
          return;
        }
        const identifier = typeof payload === "string" ? payload : payload?.taskId;
        const raw = String(identifier || "").trim();
        const task = mongoose.isValidObjectId(raw)
          ? await RiderOrderTask.findById(raw).select("_id taskId riderId").lean()
          : await RiderOrderTask.findOne({ taskId: raw }).select("_id taskId riderId").lean();

        if (!task) {
          if (typeof ack === "function") ack({ success: false, message: "Task not found." });
          return;
        }

        if (principal.type === "RIDER" && String(task.riderId) !== String(principal.id)) {
          if (typeof ack === "function") ack({ success: false, message: "Forbidden task room." });
          return;
        }

        socket.join(`task:${task._id}`);
        if (task.taskId) socket.join(`task:code:${task.taskId}`);
        if (typeof ack === "function") ack({ success: true });
      } catch (err) {
        if (typeof ack === "function") ack({ success: false, message: err.message });
      }
    });

    socket.on("disconnect", (reason) => {
      console.log(`🔌 Socket disconnected: ${socket.id}`, reason);
    });
  });

  return io;
}

export function getIO() {
  if (!io) {
    throw new Error(
      "Socket.IO has not been initialized. Call initSocket(server) first."
    );
  }
  return io;
}

export function emitToVendor(vendorId, event, data) {
  if (!io) {
    console.warn("Socket.IO is not initialized. Event skipped:", event);
    return;
  }

  if (vendorId) {
    io.to(`vendor:${vendorId}`).emit(event, data);
  }

  io.to("admin_dashboard").emit(event, data);

  if (event === "new_order") {
    io.to("admin_dashboard").emit("new-order", data);
    if (vendorId) io.to(`vendor:${vendorId}`).emit("new-order", data);
  } else if (event === "new-order") {
    io.to("admin_dashboard").emit("new_order", data);
    if (vendorId) io.to(`vendor:${vendorId}`).emit("new_order", data);
  } else if (event === "order_accepted") {
    io.to("admin_dashboard").emit("order-accepted", data);
    if (vendorId) io.to(`vendor:${vendorId}`).emit("order-accepted", data);
  } else if (event === "order-accepted") {
    io.to("admin_dashboard").emit("order_accepted", data);
    if (vendorId) io.to(`vendor:${vendorId}`).emit("order_accepted", data);
  }
}

export function emitGlobal(event, data) {
  if (!io) {
    console.warn("Socket.IO is not initialized. Event skipped:", event);
    return;
  }

  io.emit(event, data);

  if (event === "new_order") {
    io.emit("new-order", data);
  } else if (event === "new-order") {
    io.emit("new_order", data);
  } else if (event === "order_accepted") {
    io.emit("order-accepted", data);
  } else if (event === "order-accepted") {
    io.emit("order_accepted", data);
  }
}

export function emitLogisticsEvent({
  riderObjectId = null,
  taskObjectId = null,
  riderEvent = null,
  adminEvent = null,
  taskEvent = null,
  payload = {},
}) {
  if (!io) return;
  const enriched = {
    ...payload,
    emittedAt: payload.emittedAt || new Date().toISOString(),
  };

  if (riderObjectId && riderEvent) {
    io.to(`rider:${String(riderObjectId)}`).emit(riderEvent, enriched);
  }
  if (adminEvent) {
    io.to("admin:operations").emit(adminEvent, enriched);
    io.to("admin_dashboard").emit(adminEvent, enriched);
  }
  if (taskObjectId && taskEvent) {
    io.to(`task:${String(taskObjectId)}`).emit(taskEvent, enriched);
  }
}
