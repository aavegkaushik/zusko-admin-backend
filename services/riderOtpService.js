import crypto from "crypto";
import Rider from "../Models/Rider.js";
import RiderOtpChallenge from "../Models/RiderOtpChallenge.js";
import { logRiderActivity } from "./riderAuditService.js";
import { sendEmail } from "../utils/sendmail.js";
import {
  generateRiderActivationOtpEmail,
  generateRiderEmailChangeOtpEmail,
} from "../utils/riderEmailTemplates.js";

export const OTP_PURPOSE = {
  ACTIVATION: "RIDER_ACTIVATION",
  LOGIN: "RIDER_LOGIN",
  PASSWORD_RESET: "RIDER_PASSWORD_RESET",
  EMAIL_CHANGE: "RIDER_EMAIL_CHANGE",
};

export const OTP_EXPIRY_SECONDS = Math.max(
  60,
  Number(process.env.RIDER_OTP_EXPIRY_SECONDS || 300)
);
export const OTP_MAX_ATTEMPTS = Math.max(
  3,
  Number(process.env.RIDER_OTP_MAX_ATTEMPTS || 5)
);
export const OTP_RESEND_COOLDOWN_SECONDS = Math.max(
  15,
  Number(process.env.RIDER_OTP_COOLDOWN_SECONDS || 60)
);
export const OTP_MAX_SENDS_PER_15M = Math.max(
  1,
  Number(process.env.RIDER_OTP_MAX_PER_15M || 3)
);
const OTP_WINDOW_MS = 15 * 60 * 1000;

export function isSmtpConfigured() {
  return Boolean(
    process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS
  );
}

function createOtpHttpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function getOtpHmacSecret() {
  const secret =
    process.env.RIDER_OTP_SECRET ||
    process.env.RIDER_JWT_SECRET ||
    process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("Server OTP HMAC secret is not configured.");
  }
  return secret;
}

export function computeOtpHmacHash({ challengeId, riderId, purpose, otp }) {
  return crypto
    .createHmac("sha256", getOtpHmacSecret())
    .update(`zusko-otp:v1:${purpose}:${challengeId}:${String(riderId)}:${String(otp)}`)
    .digest("hex");
}

export function verifyOtpHmacHash({ expectedHash, challengeId, riderId, purpose, otp }) {
  if (!expectedHash || !otp) return false;
  const candidate = computeOtpHmacHash({ challengeId, riderId, purpose, otp });
  const a = Buffer.from(String(expectedHash), "hex");
  const b = Buffer.from(String(candidate), "hex");
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function maskEmailAddress(email) {
  const clean = String(email || "").trim();
  const atIndex = clean.indexOf("@");
  if (atIndex <= 0) return "***";
  const local = clean.slice(0, atIndex);
  const domain = clean.slice(atIndex + 1);
  const prefix = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

export async function issueRiderOtpChallengeFromAdmin({
  rider,
  purpose = OTP_PURPOSE.ACTIVATION,
  activationUrl = "",
  overrideTargetEmail = null,
  bypassCooldown = false,
  isResend = false,
  actorId = null,
  req = null,
}) {
  if (!rider?._id) {
    throw createOtpHttpError(404, "RIDER_NOT_FOUND", "Rider not found.");
  }

  const freshRider = await Rider.findById(rider._id).select("+otpSendTimestamps");
  if (!freshRider) {
    throw createOtpHttpError(404, "RIDER_NOT_FOUND", "Rider not found.");
  }

  const isEmailChange = purpose === OTP_PURPOSE.EMAIL_CHANGE;
  const destinationEmail = isEmailChange
    ? String(overrideTargetEmail || "").trim().toLowerCase()
    : String(freshRider.email || "").trim().toLowerCase();

  if (!destinationEmail || !destinationEmail.includes("@")) {
    throw createOtpHttpError(
      400,
      "REGISTERED_EMAIL_REQUIRED",
      "Rider account must have a valid email address."
    );
  }

  const now = new Date();
  const nowMs = now.getTime();
  const windowStartMs = nowMs - OTP_WINDOW_MS;

  const recentTimestamps = (freshRider.otpSendTimestamps || [])
    .map((d) => new Date(d))
    .filter((d) => !Number.isNaN(d.getTime()) && d.getTime() > windowStartMs)
    .sort((a, b) => a.getTime() - b.getTime());

  if (recentTimestamps.length >= OTP_MAX_SENDS_PER_15M) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((recentTimestamps[0].getTime() + OTP_WINDOW_MS - nowMs) / 1000)
    );
    throw createOtpHttpError(
      429,
      "OTP_ACCOUNT_LIMIT_EXCEEDED",
      "Too many OTP requests for this account. Try again later.",
      { retryAfterSeconds }
    );
  }

  const latest = await RiderOtpChallenge.findOne({
    riderId: freshRider._id,
    purpose,
    deliveryStatus: "SENT",
  })
    .sort({ createdAt: -1 })
    .select("createdAt lastSentAt resendCount")
    .lean();

  if (!bypassCooldown && latest) {
    const sentAt = latest.lastSentAt || latest.createdAt;
    const elapsedMs = nowMs - new Date(sentAt).getTime();
    if (elapsedMs < OTP_RESEND_COOLDOWN_SECONDS * 1000) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((OTP_RESEND_COOLDOWN_SECONDS * 1000 - elapsedMs) / 1000)
      );
      throw createOtpHttpError(
        429,
        "OTP_RESEND_COOLDOWN",
        `Please wait ${retryAfterSeconds}s before resending OTP.`,
        { retryAfterSeconds }
      );
    }
  }

  const nextResendCount = isResend && latest ? Number(latest.resendCount || 0) + 1 : 0;

  await RiderOtpChallenge.updateMany(
    { riderId: freshRider._id, purpose, status: "PENDING" },
    { $set: { status: "INVALIDATED", consumedAt: now } }
  );

  const plainOtp = String(crypto.randomInt(100000, 1000000));
  const challengeId = `chl_${crypto.randomBytes(18).toString("hex")}`;
  const expiresAt = new Date(nowMs + OTP_EXPIRY_SECONDS * 1000);
  const otpHash = computeOtpHmacHash({
    challengeId,
    riderId: freshRider._id,
    purpose,
    otp: plainOtp,
  });

  const challenge = new RiderOtpChallenge({
    challengeId,
    riderId: freshRider._id,
    riderCode: freshRider.riderId,
    purpose,
    targetEmail: destinationEmail,
    pendingEmail: isEmailChange ? destinationEmail : null,
    otpHash,
    status: "PENDING",
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    resendCount: nextResendCount,
    lastSentAt: now,
    expiresAt,
    deliveryStatus: "SENT",
  });

  const expiresMinutes = Math.round(OTP_EXPIRY_SECONDS / 60);
  const subject = isEmailChange
    ? `Verify New ZUSKO Rider Email (${freshRider.riderId})`
    : `Activate Your ZUSKO Rider Account (${freshRider.riderId}) — OTP`;
  const html = isEmailChange
    ? generateRiderEmailChangeOtpEmail({
        name: freshRider.name,
        riderId: freshRider.riderId,
        newEmail: destinationEmail,
        otp: plainOtp,
        expiresMinutes,
      })
    : generateRiderActivationOtpEmail({
        name: freshRider.name,
        riderId: freshRider.riderId,
        email: destinationEmail,
        otp: plainOtp,
        activationUrl,
        expiresMinutes,
      });

  try {
    if (!isSmtpConfigured()) {
      throw new Error(
        "SMTP configuration is incomplete (SMTP_HOST, SMTP_USER, SMTP_PASS required)."
      );
    }
    await sendEmail({
      to: destinationEmail,
      subject,
      html,
    });
  } catch (err) {
    challenge.status = "FAILED";
    challenge.deliveryStatus = "FAILED";
    await challenge.save().catch(() => {});

    throw createOtpHttpError(
      502,
      "EMAIL_DELIVERY_FAILED",
      `Failed to send verification email: ${err.message}`,
      { otpSent: false, deliveryStatus: "FAILED", emailError: err.message }
    );
  }

  freshRider.otpSendTimestamps = [...recentTimestamps, now];
  freshRider.lastOtpSentAt = now;
  await Promise.all([freshRider.save(), challenge.save()]);

  await logRiderActivity({
    riderId: freshRider._id,
    actorType: "ADMIN",
    actorId: actorId || null,
    action: isResend ? "OTP_RESENT" : "OTP_SENT",
    entityType: "OTP_CHALLENGE",
    entityId: challenge.challengeId,
    message: `${purpose} OTP delivered to ${maskEmailAddress(destinationEmail)}.`,
    req,
  });

  return {
    challengeId: challenge.challengeId,
    purpose,
    expiresAt,
    expiresInSeconds: OTP_EXPIRY_SECONDS,
    maskedEmail: maskEmailAddress(destinationEmail),
    otpSent: true,
    deliveryStatus: "SENT",
    resendEligible: recentTimestamps.length + 1 < OTP_MAX_SENDS_PER_15M,
    resendCount: nextResendCount,
    cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    resendAllowedAt: new Date(nowMs + OTP_RESEND_COOLDOWN_SECONDS * 1000),
  };
}

export async function verifyAndConsumeEmailChangeOtp({
  rider,
  otp,
  challengeId = null,
}) {
  const normalizedOtp = String(otp || "").trim();
  const findFilter = {
    riderId: rider._id,
    purpose: OTP_PURPOSE.EMAIL_CHANGE,
    status: "PENDING",
  };
  if (challengeId) findFilter.challengeId = String(challengeId).trim();

  const challenge = await RiderOtpChallenge.findOne(findFilter)
    .select("+otpHash")
    .sort({ createdAt: -1 });

  if (!challenge) {
    throw createOtpHttpError(
      400,
      "OTP_NOT_FOUND",
      "No active email change OTP challenge found."
    );
  }

  const now = new Date();
  if (new Date(challenge.expiresAt).getTime() <= now.getTime()) {
    await RiderOtpChallenge.updateOne(
      { _id: challenge._id, status: "PENDING" },
      { $set: { status: "EXPIRED" } }
    );
    throw createOtpHttpError(400, "OTP_EXPIRED", "Verification code has expired.");
  }

  if (challenge.attempts >= challenge.maxAttempts) {
    await RiderOtpChallenge.updateOne(
      { _id: challenge._id, status: "PENDING" },
      { $set: { status: "EXHAUSTED" } }
    );
    throw createOtpHttpError(
      429,
      "OTP_MAX_ATTEMPTS_EXCEEDED",
      "Maximum OTP attempts exceeded."
    );
  }

  const ok =
    /^\d{6}$/.test(normalizedOtp) &&
    verifyOtpHmacHash({
      expectedHash: challenge.otpHash,
      challengeId: challenge.challengeId,
      riderId: rider._id,
      purpose: OTP_PURPOSE.EMAIL_CHANGE,
      otp: normalizedOtp,
    });

  if (!ok) {
    const bumped = await RiderOtpChallenge.findOneAndUpdate(
      {
        _id: challenge._id,
        status: "PENDING",
        attempts: { $lt: challenge.maxAttempts },
      },
      { $inc: { attempts: 1 } },
      { returnDocument: "after" }
    );
    if (bumped && bumped.attempts >= challenge.maxAttempts) {
      await RiderOtpChallenge.updateOne(
        { _id: bumped._id, status: "PENDING" },
        { $set: { status: "EXHAUSTED" } }
      );
    }
    throw createOtpHttpError(401, "INVALID_OTP", "Invalid email change verification code.");
  }

  const consumed = await RiderOtpChallenge.findOneAndUpdate(
    {
      _id: challenge._id,
      purpose: OTP_PURPOSE.EMAIL_CHANGE,
      status: "PENDING",
      consumedAt: null,
      expiresAt: { $gt: now },
    },
    { $set: { status: "VERIFIED", consumedAt: now } },
    { returnDocument: "after" }
  );

  if (!consumed) {
    throw createOtpHttpError(409, "OTP_ALREADY_USED", "OTP already consumed.");
  }

  return consumed;
}
