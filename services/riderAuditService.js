import RiderActivityLog from "../Models/RiderActivityLog.js";

export async function logRiderActivity({
  riderId,
  actorType = "ADMIN",
  actorId = null,
  action,
  entityType = "RIDER",
  entityId = "",
  orderId = null,
  taskId = null,
  assignmentId = null,
  message = "",
  metadata = {},
  req = null,
  session = null,
}) {
  if (!riderId || !action) return null;

  try {
    const xff = req?.headers?.["x-forwarded-for"];
    const ipAddress =
      typeof xff === "string" && xff.length > 0
        ? xff.split(",")[0].trim()
        : req?.ip || "";
    const userAgent = String(req?.headers?.["user-agent"] || "").slice(0, 300);

    const doc = new RiderActivityLog({
      riderId,
      actorType,
      actorId: actorId || null,
      action,
      entityType,
      entityId: String(entityId || ""),
      orderId: orderId || null,
      taskId: taskId || null,
      assignmentId: assignmentId || null,
      message: String(message || ""),
      metadata: metadata || {},
      ipAddress,
      userAgent,
    });

    await doc.save(session ? { session } : {});
    return doc;
  } catch (err) {
    console.warn("Rider audit log write failed:", err.message);
    return null;
  }
}
