import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import prisma from "../config/db.js";
import { generateUserCode } from "../services/userCode.js";
import { brandedEmail } from "../services/email_templates.js";
import { sendEmail } from "../services/email_service.js";
import {
  consumeOtp,
  OtpDeliveryError,
  sendOtp,
} from "../services/auth_otp_service.js";

// ── Token configuration ───────────────────────────────────────────────────────
// Access token: short-lived (OWASP 2025 A07 / NIST SP 800-63B)
const ACCESS_TOKEN_EXPIRY  = "1h";
// Refresh token: longer-lived but stored in DB and revocable
const REFRESH_TOKEN_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

 export function sanitizeUser(user) {
  if (!user) return null;

  return {
    id: user.id,
    userCode: user.userCode,
    name: user.name,
    email: user.email,
    role: user.role,
    phone: user.phone || "",
    profileImageUrl: user.profileImageUrl || "",
    notifyBookingUpdates: Boolean(user.notifyBookingUpdates),
    notifyPaymentReminders: Boolean(user.notifyPaymentReminders),
    notifyInvoices: Boolean(user.notifyInvoices),
    notifyPromotions: Boolean(user.notifyPromotions),
    operatorId: user.operatorId || null,
    operator: user.operator || null,
    operatorAccessLevel: user.operatorAccessLevel || null,
    operatorUserStatus: user.operatorUserStatus || null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function isValidProfileImage(value) {
  if (!value) return true;
  if (typeof value !== "string") return false;
  // OWASP A03 2025 – SVG data URIs can embed <script> tags that execute in
  // some rendering contexts (browsers that display the data URI directly).
  if (value.startsWith("data:image/svg")) return false;
  return value.startsWith("data:image/") || value.startsWith("https://");
}

// Hash a plain refresh token for storage (never store raw token)
function hashToken(plain) {
  return crypto.createHash("sha256").update(plain).digest("hex");
}

export async function issueTokenPair(userId, role, operatorAccessLevel = null) {
  const secret = process.env.JWT_SECRET;

  // Short-lived access token
  const accessToken = jwt.sign({ id: userId, role, operatorAccessLevel }, secret, {
    expiresIn: ACCESS_TOKEN_EXPIRY,
  });

  // Opaque refresh token – stored as a hash in the DB
  const plainRefresh = crypto.randomBytes(40).toString("hex");
  const tokenHash    = hashToken(plainRefresh);
  const expiresAt    = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS);

  await prisma.refreshToken.create({
   data: { tokenHash, userId, expiresAt },
  });

  return { accessToken, refreshToken: plainRefresh };
}

async function createCustomerWithRetry({ name, email, password, consent }) {
  const safeRole      = "CUSTOMER";
  const hashedPassword = await bcrypt.hash(password, 12); // cost factor 12

  let lastError = null;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const userCode = await generateUserCode(safeRole);
      const user = await prisma.user.create({
        data: {
          userCode, name, email, password: hashedPassword, role: safeRole,
          emailVerifiedAt: null,
          privacyPolicyAcceptedAt: consent.acceptedAt,
          privacyPolicyAcceptedIp: consent.ip,
          termsAcceptedAt: consent.acceptedAt,
          termsAcceptedIp: consent.ip,
        },
      });
      if (safeRole === "CUSTOMER") {
        await prisma.customerCreditProfile.create({
          data: { customerId: user.id },
        });
      }
      return user;
    } catch (err) {
      lastError = err;
      if (err.code !== "P2002") throw err;

      const target = Array.isArray(err.meta?.target)
        ? err.meta.target.join(",")
        : String(err.meta?.target || "");
      if (!target.includes("userCode")) throw err;
    }
  }

  throw lastError;
}

// ── Register ─────────────────────────────────────────────────────────────────
export async function register(req, res, next) {
  try {
    // Input already validated and sanitised by Zod middleware
    const { name, email, password } = req.body;
    const acceptedAt = new Date();
    const ip = req.ip || req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || null;

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return res.status(409).json({ message: "Email already exists. Please login instead." });
    }

    const user = await createCustomerWithRetry({ name, email, password, consent: { acceptedAt, ip } });

    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: "USER_REGISTERED",
        entityType: "User",
        entityId: String(user.id),
      },
    });

    await sendOtp({ user, purpose: "EMAIL_VERIFICATION" });
    res.status(201).json({
      message: "We sent a verification code to your email address.",
      requiresEmailVerification: true,
      email: user.email,
    });
  } catch (err) {
    if (err instanceof OtpDeliveryError) {
      return res.status(503).json({
        message: err.message,
        code: "OTP_DELIVERY_FAILED",
      });
    }

    if (err.code === "P2002") {
      return res.status(409).json({ message: "Duplicate value detected. Please try again." });
    }

    next(err);
  }
}

export async function forgotPassword(req, res, next) {
  try {
    const { email } = req.body;
    const user = await prisma.user.findUnique({ where: { email } });
    if (user) {
      const plainToken = crypto.randomBytes(40).toString("hex");
      await prisma.passwordSetupToken.deleteMany({ where: { userId: user.id } });
      await prisma.passwordSetupToken.create({
        data: { tokenHash: hashToken(plainToken), userId: user.id, expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
      });
      const resetUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/reset-password?token=${plainToken}`;
      await sendEmail({
        to: user.email,
        subject: "Reset your DriveNowMY password",
        type: "PASSWORD_RESET",
        userId: user.id,
        text: `Reset your password using this link: ${resetUrl}`,
        html: brandedEmail(
          `<p style="margin-top:0;">We received a request to reset the password for your account. The button below works for 1 hour.</p>` +
            `<p>If you did not ask for this, you can ignore this email. Your password stays the same.</p>`,
          { title: "Reset your password", buttonText: "Reset password", buttonUrl: resetUrl }
        ),
      });
    }
    res.json({ message: "If an account exists for that email, reset instructions have been sent." });
  } catch (err) {
    next(err);
  }
}

export async function resetPassword(req, res, next) {
  try {
    const { token, newPassword } = req.body;
    const stored = await prisma.passwordSetupToken.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!stored || stored.usedAt || stored.expiresAt <= new Date()) {
      return res.status(400).json({ message: "This password reset link is invalid or expired." });
    }
    const password = await bcrypt.hash(newPassword, 12);
    await prisma.$transaction([
      prisma.user.update({ where: { id: stored.userId }, data: { password } }),
      prisma.passwordSetupToken.update({ where: { id: stored.id }, data: { usedAt: new Date() } }),
      prisma.refreshToken.deleteMany({ where: { userId: stored.userId } }),
      prisma.auditLog.create({ data: { userId: stored.userId, action: "PASSWORD_RESET", entityType: "User", entityId: String(stored.userId) } }),
    ]);
    res.json({ message: "Password reset successfully. You can now sign in." });
  } catch (err) {
    next(err);
  }
}

// ── Login ─────────────────────────────────────────────────────────────────────
export async function login(req, res, next) {
  try {
    // Input already validated by Zod middleware
    const { email, password } = req.body;

    if (!process.env.JWT_SECRET) {
      return res.status(500).json({ message: "Authentication is not configured" });
    }

    const user = await prisma.user.findUnique({
      where: { email },
      include: { operator: true },
    });

    // Constant-time-safe: always compare even when user not found
    const dummyHash = "$2a$12$invalidhashplaceholderinvalidhashplaceholderinvalid";
    const valid = user
      ? await bcrypt.compare(password, user.password)
      : await bcrypt.compare(password, dummyHash).then(() => false);

    if (!user || !valid) {
      await prisma.auditLog.create({
        data: {
          userId: null,
          action: "LOGIN_FAILED",
          entityType: "User",
          entityId: email,
          details: { reason: "invalid_credentials" },
        },
      });
      return res.status(401).json({ message: "Invalid email or password" });
    }

    if (
      user.role === "NORMAL_SELLER" &&
      user.operatorUserStatus === "SUSPENDED"
    ) {
      await prisma.refreshToken.deleteMany({
        where: { userId: user.id },
      });

      await prisma.auditLog.create({
        data: {
          userId: user.id,
          action: "LOGIN_BLOCKED_SUSPENDED_OPERATOR_USER",
          entityType: "User",
          entityId: String(user.id),
          details: {
            email: user.email,
            operatorId: user.operatorId,
            operatorAccessLevel: user.operatorAccessLevel,
            operatorUserStatus: user.operatorUserStatus,
          },
        },
      });

      return res.status(403).json({
        message:
          "Your operator account has been suspended. Please contact the administrator.",
      });
    }

    if (user.role === "NORMAL_SELLER" && user.operator?.status !== "ACTIVE") {
      return res.status(403).json({
        message: user.operator?.status === "PENDING"
          ? "Your operator application is awaiting administrator approval."
          : "Your operator account is not active. Please contact the administrator.",
        code: user.operator?.status === "PENDING"
          ? "OPERATOR_APPLICATION_PENDING"
          : "OPERATOR_ACCOUNT_INACTIVE",
      });
    }

    if (!user.emailVerifiedAt) {
      await sendOtp({ user, purpose: "EMAIL_VERIFICATION" });
      return res.status(403).json({
        message: "Verify your email address before signing in.",
        code: "EMAIL_VERIFICATION_REQUIRED",
      });
    }

    if (user.role === "NORMAL_SELLER" && user.operator?.mfaEnabled) {
      await sendOtp({ user, purpose: "OPERATOR_LOGIN" });
      return res.json({
        message: "We sent a sign-in code to your email address.",
        requiresOtp: true,
        code: "OTP_REQUIRED",
        email: user.email,
      });
    }

    const { accessToken, refreshToken } = await issueTokenPair(
      user.id,
      user.role,
      user.operatorAccessLevel
    );

    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: "USER_LOGIN",
        entityType: "User",
        entityId: String(user.id),
      },
    });

    res.json({ token: accessToken, refreshToken, user: sanitizeUser(user) });
  } catch (err) {
    if (err instanceof OtpDeliveryError) {
      return res.status(503).json({
        message: err.message,
        code: "OTP_DELIVERY_FAILED",
      });
    }

    next(err);
  }
}

export async function verifyEmailOtp(req, res, next) {
  try {
    const { email, code } = req.body;
    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
      return res.status(400).json({ message: "The code is invalid or expired." });
    }

    const result = await consumeOtp({
      userId: user.id,
      purpose: "EMAIL_VERIFICATION",
      code,
    });

    if (!result.verified) {
      return res.status(result.reason === "locked" ? 429 : 400).json({
        message: result.reason === "locked"
          ? "Too many incorrect codes. Sign in again to request a new code."
          : "The code is invalid or expired.",
      });
    }

    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: "USER_EMAIL_VERIFIED",
        entityType: "User",
        entityId: String(user.id),
      },
    });

    res.json({ message: "Email verified successfully." });
  } catch (err) {
    next(err);
  }
}

export async function verifyOperatorLoginOtp(req, res, next) {
  try {
    const { email, code } = req.body;
    const user = await prisma.user.findUnique({
      where: { email },
      include: { operator: true },
    });

    if (
      !user
      || !user.emailVerifiedAt
      || user.role !== "NORMAL_SELLER"
      || !user.operator?.mfaEnabled
    ) {
      return res.status(400).json({ message: "The sign-in challenge is invalid or expired." });
    }

    if (user.operatorUserStatus === "SUSPENDED") {
      await prisma.refreshToken.deleteMany({ where: { userId: user.id } });
      return res.status(403).json({
        message: "Your operator account has been suspended. Please contact the administrator.",
      });
    }

    if (user.operator.status !== "ACTIVE") {
      return res.status(403).json({
        message: user.operator.status === "PENDING"
          ? "Your operator application is awaiting administrator approval."
          : "Your operator account is not active. Please contact the administrator.",
        code: user.operator.status === "PENDING"
          ? "OPERATOR_APPLICATION_PENDING"
          : "OPERATOR_ACCOUNT_INACTIVE",
      });
    }

    const result = await consumeOtp({
      userId: user.id,
      purpose: "OPERATOR_LOGIN",
      code,
    });

    if (!result.verified) {
      return res.status(result.reason === "locked" ? 429 : 400).json({
        message: result.reason === "locked"
          ? "Too many incorrect codes. Sign in again to request a new code."
          : "The code is invalid or expired.",
      });
    }

    const { accessToken, refreshToken } = await issueTokenPair(
      user.id,
      user.role,
      user.operatorAccessLevel
    );

    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: "USER_LOGIN",
        entityType: "User",
        entityId: String(user.id),
        details: { authenticationMethod: "EMAIL_OTP" },
      },
    });

    res.json({ token: accessToken, refreshToken, user: sanitizeUser(user) });
  } catch (err) {
    next(err);
  }
}

// ── Refresh access token ──────────────────────────────────────────────────────
export async function refreshAccessToken(req, res, next) {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken) {
      return res.status(400).json({ message: "Refresh token is required" });
    }

    const tokenHash = hashToken(refreshToken);

    const stored = await prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: { include: { operator: true } } },
    });

    if (!stored || stored.expiresAt < new Date()) {
      // Delete expired record if found
      if (stored) await prisma.refreshToken.delete({ where: { tokenHash } });
      return res.status(401).json({ message: "Invalid or expired refresh token" });
    }

    if (
      stored.user.role === "NORMAL_SELLER" &&
      stored.user.operatorUserStatus === "SUSPENDED"
    ) {
      await prisma.refreshToken.deleteMany({
        where: { userId: stored.userId },
      });

      return res.status(403).json({
        message:
          "Your operator account has been suspended. Please contact the administrator.",
      });
    }

    if (stored.user.role === "NORMAL_SELLER" && stored.user.operator?.status !== "ACTIVE") {
      await prisma.refreshToken.deleteMany({ where: { userId: stored.userId } });
      return res.status(403).json({
        message: "Your operator account is not active. Please contact the administrator.",
        code: "OPERATOR_ACCOUNT_INACTIVE",
      });
    }

    // Rotate the refresh token (token rotation – OWASP 2025 A07)
    await prisma.refreshToken.delete({ where: { tokenHash } });
    const { accessToken, refreshToken: newRefresh } = await issueTokenPair(
      stored.userId,
      stored.user.role,
      stored.user.operatorAccessLevel
    );

    res.json({ token: accessToken, refreshToken: newRefresh, user: sanitizeUser(stored.user) });
  } catch (err) {
    next(err);
  }
}

// ── Logout – revoke refresh token ─────────────────────────────────────────────
export async function logout(req, res, next) {
  try {
    const { refreshToken } = req.body;

    if (refreshToken) {
      const tokenHash = hashToken(refreshToken);
      await prisma.refreshToken.deleteMany({ where: { tokenHash } }).catch(() => {});
    }

    if (req.user) {
      await prisma.auditLog.create({
        data: {
          userId: req.user.id,
          action: "USER_LOGOUT",
          entityType: "User",
          entityId: String(req.user.id),
        },
      });
    }

    res.json({ message: "Logged out successfully" });
  } catch (err) {
    next(err);
  }
}

// ── Me ────────────────────────────────────────────────────────────────────────
export async function me(req, res, next) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: { operator: true },
    });
    res.json(sanitizeUser(user));
  } catch (err) {
    next(err);
  }
}

// ── Update profile ────────────────────────────────────────────────────────────
export async function updateProfile(req, res, next) {
  try {
    const name           = String(req.body?.name || "").trim();
    const phone          = String(req.body?.phone || "").trim();
    const profileImageUrl = req.body?.profileImageUrl || "";

    if (!name) return res.status(400).json({ message: "Name is required" });

    if (!isValidProfileImage(profileImageUrl)) {
      return res.status(400).json({ message: "Invalid profile image format" });
    }

    if (profileImageUrl && profileImageUrl.length > 1_500_000) {
      return res.status(400).json({ message: "Profile image is too large. Please upload an image below 1MB." });
    }

    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        name,
        phone: phone || null,
        profileImageUrl: profileImageUrl || null,
      },
      include: { operator: true },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: "PROFILE_UPDATED",
        entityType: "User",
        entityId: String(req.user.id),
        details: {
          nameUpdated: true,
          phoneUpdated: Boolean(phone),
          profileImageUpdated: Boolean(profileImageUrl),
        },
      },
    });

    res.json({ message: "Profile updated successfully", user: sanitizeUser(updatedUser) });
  } catch (err) {
    next(err);
  }
}

// ── Change password ────────────────────────────────────────────────────────────
export async function changePassword(req, res, next) {
  try {
    // Input validated by Zod (changePasswordSchema) – newPassword != confirmPassword check there
    const { currentPassword, newPassword } = req.body;

    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    const valid = await bcrypt.compare(currentPassword, user.password);

    if (!valid) {
      return res.status(401).json({ message: "Current password is incorrect" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    await prisma.user.update({
      where: { id: req.user.id },
      data: { password: hashedPassword },
    });

    // Revoke all refresh tokens on password change (force re-login everywhere)
    await prisma.refreshToken.deleteMany({ where: { userId: req.user.id } });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: "PASSWORD_CHANGED",
        entityType: "User",
        entityId: String(req.user.id),
      },
    });

    res.json({ message: "Password changed successfully" });
  } catch (err) {
    next(err);
  }
}

// ── Notification preferences ───────────────────────────────────────────────────
export async function updateNotificationPreferences(req, res, next) {
  try {
    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        notifyBookingUpdates:    Boolean(req.body?.notifyBookingUpdates),
        notifyPaymentReminders:  Boolean(req.body?.notifyPaymentReminders),
        notifyInvoices:          Boolean(req.body?.notifyInvoices),
        notifyPromotions:        Boolean(req.body?.notifyPromotions),
      },
      include: { operator: true },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: "NOTIFICATION_PREFERENCES_UPDATED",
        entityType: "User",
        entityId: String(req.user.id),
        details: {
          notifyBookingUpdates:   updatedUser.notifyBookingUpdates,
          notifyPaymentReminders: updatedUser.notifyPaymentReminders,
          notifyInvoices:         updatedUser.notifyInvoices,
          notifyPromotions:       updatedUser.notifyPromotions,
        },
      },
    });

    res.json({ message: "Notification preferences updated", user: sanitizeUser(updatedUser) });
  } catch (err) {
    next(err);
  }
}

// ── GDPR – Right to Erasure (Art. 17 GDPR) ────────────────────────────────────
// Anonymises personal data while preserving audit trail integrity.
export async function deleteAccount(req, res, next) {
  try {
    const userId = req.user.id;

    // Verify password before destruction (prevents accidental deletion)
    const { password } = req.body;
    if (!password) {
      return res.status(400).json({ message: "Password is required to delete your account" });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ message: "Incorrect password" });
    }

    // Anonymise personal data – keep structural records for PCI DSS audit trail
    await prisma.user.update({
      where: { id: userId },
      data: {
        name:           `[DELETED_${userId}]`,
        email:          `deleted_${userId}@removed.invalid`,
        password:       await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 12),
        phone:          null,
        profileImageUrl: null,
      },
    });

    // Revoke all refresh tokens
    await prisma.refreshToken.deleteMany({ where: { userId } });

    // Unsubscribe from all notifications
    await prisma.notification.deleteMany({ where: { userId } });

    await prisma.auditLog.create({
      data: {
        userId: null,
        action: "ACCOUNT_DELETED_GDPR",
        entityType: "User",
        entityId: String(userId),
        details: { requestedBy: userId, reason: "GDPR Right to Erasure" },
      },
    });

    res.json({ message: "Your account has been deleted. Personal data has been removed." });
  } catch (err) {
    next(err);
  }
}
