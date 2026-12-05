import crypto from "crypto";
import jwt from "jsonwebtoken";
import Vendor from "../Models/Vendor.js";
import User from "../Models/User.model.js";

export function generateOpaqueToken(bytes = 48) {
  return crypto.randomBytes(bytes).toString("hex");
}

export function hashOpaqueToken(rawToken) {
  return crypto
    .createHash("sha256")
    .update(String(rawToken || ""))
    .digest("hex");
}

export async function requireAdminAuth(req, res, next) {
  try {
    const authHeader = req.headers?.authorization || "";
    if (!authHeader) {
      return res.status(401).json({
        success: false,
        code: "ADMIN_AUTH_REQUIRED",
        message: "Authorization token required.",
      });
    }

    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : authHeader.trim();

    if (!token) {
      return res.status(401).json({
        success: false,
        code: "ADMIN_AUTH_REQUIRED",
        message: "Authorization token missing.",
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({
        success: false,
        code: err.name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "INVALID_TOKEN",
        message: "Invalid or expired authentication token.",
      });
    }

    if (
      decoded.tokenType === "rider_access" ||
      String(decoded.role || "").toUpperCase() === "RIDER"
    ) {
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN_RIDER_TO_ADMIN",
        message: "Rider credentials cannot access admin endpoints.",
      });
    }

    if (decoded.id) {
      const vendor = await Vendor.findById(decoded.id)
        .select("-password")
        .lean();
      if (vendor) {
        if (vendor.isActive === false) {
          return res.status(403).json({
            success: false,
            message: "Admin account is deactivated.",
          });
        }
        const role = String(vendor.role || decoded.role || "vendor").toLowerCase();
        if (!["admin", "vendor", "superadmin"].includes(role)) {
          return res.status(403).json({
            success: false,
            message: "Admin privileges required.",
          });
        }
        req.admin = vendor;
        req.user = {
          id: String(vendor._id),
          _id: vendor._id,
          email: vendor.email,
          name: vendor.name,
          role,
        };
        return next();
      }

      const user = await User.findById(decoded.id).select("-password").lean();
      if (user && String(user.role || "").toLowerCase() === "admin") {
        req.admin = user;
        req.user = {
          ...user,
          id: String(user._id),
          role: "admin",
        };
        return next();
      }
    }

    return res.status(403).json({
      success: false,
      code: "ADMIN_ACCESS_DENIED",
      message: "Valid Admin/Vendor authorization is required.",
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Admin authentication failed.",
    });
  }
}

export function requireRole(...allowedRoles) {
  const normalizedAllowed = allowedRoles.map((r) => String(r).toLowerCase());
  return (req, res, next) => {
    const resolvedRole = String(req.user?.role || "").toLowerCase();
    if (!resolvedRole || !normalizedAllowed.includes(resolvedRole)) {
      return res.status(403).json({
        success: false,
        code: "INSUFFICIENT_ROLE",
        message: "You do not have permission to perform this action.",
      });
    }
    next();
  };
}
