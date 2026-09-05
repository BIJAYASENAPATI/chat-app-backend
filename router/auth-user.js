const express = require("express");
const router = express.Router();

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

const { body } = require("express-validator");
const authN = require("../middleware/authN");

const { User, RefreshToken, PasswordResetToken, Sequelize, } = require("../db/db");

const { Op } = Sequelize;
const { strictLimiter, verifyEmailOtpLimiter, resendEmailOtpLimiter, } = require("../middleware/rateLimiter");
const { generateOtp, hashOtp, getOtpExpiry, } = require("../utils/emailOtp");

const validate = require("../middleware/validate");
const validators = require("../middleware/validators");

const { sendPasswordResetEmail, sendEmailVerificationEmail, } = require("../utils/mailer");


// ============================================================
// TOKEN CONFIG
const ACCESS_TOKEN_EXPIRES_IN = process.env.ACCESS_TOKEN_EXPIRES_IN || "15m";
const REFRESH_TOKEN_DAYS = Number(process.env.REFRESH_TOKEN_DAYS) || 30;
const REFRESH_TOKEN_MS = REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000;


// ============================================================
// HELPERS
function hashToken(token) {
  return crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");
}

function signAccessToken(user) {
  return jwt.sign(
    {
      phone_number: user.phone_number,
      display_name: user.display_name,
      system_role: user.system_role,
    },
    process.env.JWT_SECRET,
    {
      expiresIn: ACCESS_TOKEN_EXPIRES_IN,
    }
  );
}

async function issueRefreshToken(userId) {

  const rawToken = crypto
    .randomBytes(40)
    .toString("hex");


  await RefreshToken.create({
    user_id: userId,
    token_hash: hashToken(rawToken),

    expires_at: new Date(
      Date.now() +
      REFRESH_TOKEN_MS
    ),
  });

  return rawToken;
}


// ============================================================
// POST /auth/signup
router.post("/signup", strictLimiter,

  [
    validators.phoneNumber("phone_number"),
    validators.displayName("display_name"),
    validators.requiredEmail("email"),
    validators.password("password"),
    validate,
  ],

  async (req, res) => {
    try {
      const { phone_number, display_name, email, password, } = req.body;

      const existingUser = await User.findOne({
        where: {
          [Op.or]: [
            { phone_number },
            { email },
          ],
        },
      });

      if (existingUser) {
        if (existingUser.phone_number === phone_number) {
          return res.status(409).json({ error: "Phone number already registered", });
        }

        if (existingUser.email === email) {
          return res.status(409).json({ error: "Email already registered", });
        }
      }

      const hashedPassword = await bcrypt.hash(password, 10);

      //  Email Verification
      const otp = generateOtp();
      const otpHash = hashOtp(otp);
      const otpExpiry = getOtpExpiry();

      const newUser = await User.create({
        phone_number,
        display_name,
        email: email,
        password: hashedPassword,

        email_verified: false,
        verification_token: otpHash,
        verification_expires: otpExpiry,
        verification_attempts: 0,
      });

      // ========================================================
      // SEND VERIFICATION EMAIL
      try {
        await sendEmailVerificationEmail(newUser.email, otp);
      } catch (mailError) {
        console.error("Signup verification email failed:", mailError.message);

        // The OTP was never delivered.
        // Invalidate it so an undelivered OTP cannot remain active.
        newUser.verification_token = null;
        newUser.verification_expires = null;
        newUser.verification_attempts = 0;

        await newUser.save();

        return res.status(503).json({
          error: "Account created, but verification email could not be sent.",
          message: "Please request a new verification OTP.",
          code: "VERIFICATION_EMAIL_FAILED",
        });
      }

      // ========================================================
      // SUCCESS
      return res.status(201).json({ message: "Account created. Verification OTP sent to your email. OTP expires in 60 seconds.", });
    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  }
);


// ============================================================
// POST /auth/verify-email-otp
router.post("/verify-email-otp", verifyEmailOtpLimiter,

  [
    body("email")
      .trim()
      .isEmail()
      .withMessage("A valid email is required")
      .normalizeEmail(),

    body("otp")
      .trim()
      .notEmpty()
      .withMessage("OTP is required")
      .bail()
      .matches(/^\d{6}$/)
      .withMessage("OTP must be exactly 6 digits"),

    validate,
  ],

  async (req, res) => {
    try {
      const { email, otp } = req.body;

      // ========================================================
      // 1. Find user by email
      const user = await User.unscoped().findOne({
        where: { email },
      });

      if (!user) {
        return res.status(400).json({ error: "Invalid verification request", });
      }

      // ========================================================
      // 2. Already verified
      if (user.email_verified === true) {
        return res.status(200).json({ message: "Email is already verified.", });
      }

      // ========================================================
      // 3. Active OTP must exist
      if (!user.verification_token || !user.verification_expires) {
        return res.status(400).json({ error: "No active verification OTP. Please request a new OTP.", });
      }

      // ========================================================
      // 4. CHECK OTP EXPIRATION
      if (new Date(user.verification_expires) <= new Date()) {

        // Remove expired OTP data.
        // The user stays unverified and can request a new OTP.
        user.verification_token = null;
        user.verification_expires = null;
        user.verification_attempts = 0;

        await user.save();

        return res.status(400).json({
          error: "Verification OTP has expired. Please request a new OTP.",
          code: "OTP_EXPIRED",
        });
      }

      // ========================================================
      // 5. Hash submitted OTP
      const submittedOtpHash = hashOtp(otp);

      // ========================================================
      // 6. Compare OTP hash
      if (submittedOtpHash !== user.verification_token) {

        user.verification_attempts += 1;

        // ========================================================
        // Maximum 5 wrong attempts
        if (user.verification_attempts >= 5) {

          user.verification_token = null;
          user.verification_expires = null;

          await user.save();

          return res.status(429).json({ error: "Too many invalid OTP attempts. Please request a new OTP.", });
        }

        await user.save();

        return res.status(400).json({
          error: "Invalid verification OTP.",
          attempts_remaining: 5 - user.verification_attempts,
        });
      }

      // ========================================================
      // 7. Mark email verified
      user.email_verified = true;

      // OTP is single-use
      user.verification_token = null;
      user.verification_expires = null;

      // Reset failed OTP attempts
      user.verification_attempts = 0;

      await user.save();

      // ========================================================
      // 8. Success response
      return res.status(200).json({ message: "Email verified successfully. You can now log in.", });

    } catch (error) {
      console.error("POST /auth/verify-email-otp error:", error);
      return res.status(500).json({ error: error.message, });
    }
  }
);


// ============================================================
// POST /auth/resend-email-otp
router.post("/resend-email-otp", resendEmailOtpLimiter,

  [
    body("email")
      .trim()
      .isEmail()
      .withMessage("A valid email is required")
      .normalizeEmail(),

    validate,
  ],

  async (req, res) => {
    try {
      const { email } = req.body;

      // ========================================================
      // 1. Safe generic response
      const genericResponse = {
        message: "If the email is registered and unverified, a new verification OTP has been sent.",
        expires_in: 60,
      };


      // ========================================================
      // 2. Find user
      const user = await User.findOne({ where: { email }, });

      // ========================================================
      // 3. Do not reveal whether unknown email exists
      if (!user) {
        return res.status(200).json(genericResponse);
      }

      // ========================================================
      // 4. Already verified
      if (user.email_verified === true) {
        return res.status(200).json({ message: "Email is already verified.", });
      }

      // ========================================================
      // 5. Resend cooldown
      // Do not send another OTP while the current one is still valid
      if (user.verification_expires && new Date(user.verification_expires) > new Date()) {
        const retryAfter = Math.ceil(
          (
            new Date(user.verification_expires).getTime() -
            Date.now()
          ) / 1000
        );

        return res.status(429).json({
          error: "Please wait before requesting another OTP.",
          retry_after: retryAfter,
        });
      }

      // ========================================================
      // 6. Generate NEW OTP
      const newOtp = generateOtp();
      const newOtpHash = hashOtp(newOtp);
      const newOtpExpiry = getOtpExpiry();


      // ========================================================
      // 7. Replace previous OTP
      // This immediately invalidates the old OTP
      user.verification_token = newOtpHash;
      user.verification_expires = newOtpExpiry;
      user.verification_attempts = 0;

      await user.save();


      // ========================================================
      // 8. Send NEW OTP
      try {
        await sendEmailVerificationEmail(user.email, newOtp);

      } catch (mailError) {
        console.error("Resend verification email failed:", mailError.message);

        // Invalidate OTP because it was not delivered
        user.verification_token = null;
        user.verification_expires = null;
        user.verification_attempts = 0;

        await user.save();

        return res.status(503).json({
          error: "Verification email could not be sent.",
          message: "Please try requesting a new OTP later.",
          code: "VERIFICATION_EMAIL_FAILED",
        });
      }

      // 9. Response
      return res.status(200).json(genericResponse);

    } catch (error) {
      console.error("POST /auth/resend-email-otp error:", error);
      return res.status(500).json({ error: error.message, });
    }
  }
);


// ============================================================
// POST /auth/login
router.post("/login", strictLimiter,

  [
    body("identifier")
      .trim()
      .notEmpty()
      .withMessage(
        "identifier is required"
      ),

    body("password")
      .notEmpty()
      .withMessage(
        "password is required"
      ),

    validate,
  ],

  async (req, res) => {
    try {
      const { identifier, password, } = req.body;

      const user = await User
        .scope("withPassword")
        .findOne({
          where: {
            [Op.or]: [
              { phone_number: identifier, },
              { email: identifier, },
            ],
          },
        });

      if (!user) {
        return res.status(400).json({ error: "Invalid phone number/email or password", });
      }

      // Maintenance Mode enforcement during login
      if (global.systemSettings?.maintenance_mode && user.system_role !== "SYSTEM_ADMIN") {
        return res.status(503).json({
          error: "MAINTENANCE_MODE",
          message: "System is currently under maintenance. Access is restricted to administrators.",
        });
      }

      if (user.is_active === false) {
        return res.status(403).json({ error: "This account has been disabled", });
      }

      const isMatch = await bcrypt.compare(password, user.password);

      if (!isMatch) {
        return res.status(400).json({ error: "Invalid phone number/email or password", });
      }

      if (user.email_verified !== true) {
        return res.status(403).json({
          error: "Email not verified.",
          message: "Please verify your email before logging in.",
          code: "EMAIL_NOT_VERIFIED",
        });
      }


      // ============================================================
      // CHECK PERMANENT BAN
      if (user.account_status === "BANNED") {
        return res.status(403).json({ error: "Your account has been banned", });
      }

      // ============================================================
      // CHECK TEMPORARY SUSPENSION
      if (user.account_status === "SUSPENDED") {
        const now = new Date();

        if (!user.suspended_until) {
          return res.status(403).json({
            error: "Your account is temporarily suspended",
            suspended_until: null,
          });
        }

        const suspendedUntil = new Date(user.suspended_until);

        // Suspension still active
        if (suspendedUntil > now) {
          return res.status(403).json({
            error: "Your account is temporarily suspended",
            suspended_until: user.suspended_until,
          });
        }

        // Suspension expired → reactivate
        if (suspendedUntil <= now) {
          user.account_status = "ACTIVE";
          user.suspended_until = null;
          user.moderation_reason = null;
          user.moderated_by = null;
          user.moderated_at = null;

          await user.save();
        }
      }

      // ============================================================
      // SINGLE SESSION PER USER: CHECK IF CURRENTLY ONLINE ON AN OPEN BROWSER
      let isActuallyOnline = false;
      try {
        const { getIO } = require("../socket");
        const io = getIO();
        if (io) {
          const userRoom = io.sockets.adapter.rooms.get(`user:${user.phone_number}`);
          isActuallyOnline = Boolean(userRoom && userRoom.size > 0);
        }
      } catch (_) { }

      // If the browser IS CURRENTLY OPEN and user is actively connected:
      if (isActuallyOnline) {
        return res.status(403).json({
          error: "You are already logged in on another device/browser. Please logout first before logging in.",
          code: "ALREADY_LOGGED_IN",
        });
      }

      // If browser IS NOT OPEN: Clean up previous sessions and log in
      await RefreshToken.update(
        { revoked_at: new Date() },
        {
          where: {
            user_id: user.phone_number,
            revoked_at: null,
          },
        }
      );

      await user.update({
        is_online: true,
        last_seen: new Date(),
      });

      const accessToken = signAccessToken(user);

      const refreshToken = await issueRefreshToken(user.phone_number);

      return res.status(200).json({
        message: "Login successful",
        accessToken,
        refreshToken,
        expiresIn: ACCESS_TOKEN_EXPIRES_IN,
        user: {
          phone_number: user.phone_number,
          display_name: user.display_name,
          email: user.email,
          system_role: user.system_role,
          avatar_url: user.avatar_url,
          account_status: user.account_status,
        },
      });

    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  }
);


// ============================================================
// POST /auth/refresh
router.post("/refresh",

  [
    body("refreshToken")
      .notEmpty()
      .withMessage("refreshToken is required"),

    validate,
  ],

  async (req, res) => {
    try {
      const { refreshToken, } = req.body;
      const tokenHash = hashToken(refreshToken);

      const existing = await RefreshToken.findOne({
        where: { token_hash: tokenHash, },
      });

      if (!existing) {
        return res.status(401).json({ error: "Invalid refresh token", });
      }

      // Token already used/revoked
      if (existing.revoked_at) {
        await RefreshToken.update(
          { revoked_at: new Date(), },
          {
            where: {
              user_id: existing.user_id,
              revoked_at: null,
            },
          }
        );

        return res.status(401).json({
          error:
            "This refresh token was already used. All sessions for this account have been revoked as a precaution — please log in again.",
        });
      }

      // Expired refresh token
      if (new Date(existing.expires_at) <= new Date()) {
        await existing.update({
          revoked_at: new Date(),
        });

        return res.status(401).json({ error: "Refresh token has expired. Please log in again.", });
      }

      // User still exists
      const user = await User.findByPk(
        existing.user_id
      );

      if (!user) {
        return res.status(401).json({ error: "User no longer exists", });
      }

      // User still active
      if (user.is_active === false) {
        return res.status(403).json({ error: "This account has been disabled", });
      }

      // ============================================================
      // EMAIL MUST STILL BE VERIFIED
      if (user.email_verified !== true) {

        // Revoke all active refresh-token sessions
        await RefreshToken.update(
          { revoked_at: new Date(), },
          {
            where: {
              user_id: user.phone_number,
              revoked_at: null,
            },
          }
        );

        return res.status(403).json({
          error: "Email not verified.",
          message: "Please verify your email before continuing.",
          code: "EMAIL_NOT_VERIFIED",
        });
      }

      // ============================================================
      // CHECK PERMANENT BAN
      if (user.account_status === "BANNED") {

        await RefreshToken.update(
          { revoked_at: new Date(), },
          {
            where: {
              user_id: user.phone_number,
              revoked_at: null,
            },
          }
        );

        return res.status(403).json({ error: "Your account has been banned", });
      }


      // ============================================================
      // CHECK TEMPORARY SUSPENSION
      if (user.account_status === "SUSPENDED") {
        const now = new Date();

        if (!user.suspended_until) {
          return res.status(403).json({ error: "Your account is temporarily suspended", suspended_until: null, });
        }

        const suspendedUntil = new Date(user.suspended_until);

        if (suspendedUntil > now) {
          return res.status(403).json({
            error: "Your account is temporarily suspended",
            suspended_until: user.suspended_until,
          });
        }

        // Suspension expired → reactivate
        user.account_status = "ACTIVE";
        user.suspended_until = null;
        user.moderation_reason = null;
        user.moderated_by = null;
        user.moderated_at = null;

        await user.save();
      }

      // Revoke old refresh token
      await existing.update({
        revoked_at: new Date(),
      });

      // Issue new pair
      const accessToken = signAccessToken(
        user
      );

      const newRefreshToken = await issueRefreshToken(
        user.phone_number
      );

      return res.status(200).json({
        accessToken,

        refreshToken: newRefreshToken,
        expiresIn: ACCESS_TOKEN_EXPIRES_IN,
      });

    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  }
);


// ============================================================
// POST /auth/logout
router.post("/logout",

  [
    body("refreshToken")
      .notEmpty()
      .withMessage("refreshToken is required"),

    validate,
  ],

  async (req, res) => {

    try {
      const tokenHash = hashToken(req.body.refreshToken);

      const existingToken = await RefreshToken.findOne({
        where: { token_hash: tokenHash },
      });

      const userId = existingToken?.user_id;

      await RefreshToken.update(
        { revoked_at: new Date() },
        {
          where: {
            token_hash: tokenHash,
            revoked_at: null,
          },
        }
      );

      if (userId) {
        await RefreshToken.update(
          { revoked_at: new Date() },
          {
            where: {
              user_id: userId,
              revoked_at: null,
            },
          }
        );

        await User.update(
          { is_online: false, last_seen: new Date() },
          { where: { phone_number: userId } }
        );
      }

      return res.status(200).json({ message: "Logged out" });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }
);


// ============================================================
// POST /auth/logout-all
router.post("/logout-all", authN, async (req, res) => {
  try {
    const userId = req.user.phone_number;

    await RefreshToken.update(
      { revoked_at: new Date() },
      {
        where: {
          user_id: userId,
          revoked_at: null,
        },
      }
    );

    // Disconnect all active WebSockets across Chrome, Incognito, Postman, Mobile, etc.
    try {
      const { getIO } = require("../socket");
      const io = getIO();
      if (io) {
        io.to(`user:${userId}`).emit("sessionRevoked", {
          message: "You have been logged out from all devices.",
        });
        io.in(`user:${userId}`).disconnectSockets(true);
      }
    } catch (socketErr) {
      // Socket server may not be initialized in standalone unit tests
    }

    return res.status(200).json({ message: "Logged out from all devices" });
  } catch (error) {
    console.error("POST /auth/logout-all error:", error);
    return res.status(500).json({ error: error.message });
  }
});


// ============================================================
// PUT /auth/change-password
router.put("/change-password", authN, strictLimiter,

  [
    body("currentPassword")
      .notEmpty()
      .withMessage("currentPassword is required"),

    validators.password("newPassword"),

    validate,
  ],

  async (req, res) => {
    try {
      const { currentPassword, newPassword, } = req.body;

      if (currentPassword === newPassword) {
        return res.status(400).json({ error: "New password must be different from your current password", });
      }

      const user = await User
        .scope("withPassword")
        .findByPk(req.user.phone_number);

      if (!user) {
        return res.status(404).json({ error: "User not found", });
      }

      const isMatch = await bcrypt.compare(currentPassword, user.password);

      if (!isMatch) {
        return res.status(400).json({ error: "Current password is incorrect", });
      }

      user.password = await bcrypt.hash(newPassword, 10);

      await user.save();

      // Revoke every active refresh token
      await RefreshToken.update(
        {
          revoked_at: new Date(),
        },
        {
          where: {
            user_id: user.phone_number,
            revoked_at: null,
          },
        }
      );

      return res.status(200).json({ message: "Password changed successfully. Please log in again on all devices.", });
    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  }
);


// ============================================================
// POST /auth/forgot-password
router.post("/forgot-password", strictLimiter,

  [
    body("email")
      .trim()
      .isEmail()
      .withMessage("A valid email is required")
      .normalizeEmail(),

    validate,
  ],

  async (req, res) => {
    try {
      const { email } = req.body;

      const genericResponse = {
        message: "If that email is registered, a password reset link has been sent.",
      };

      const user = await User.findOne({
        where: { email },
      });

      // Never reveal whether this email exists
      if (!user) {
        return res.status(200).json(genericResponse);
      }

      // Invalidate previous unused reset tokens
      await PasswordResetToken.update(
        {
          used_at: new Date(),
        },
        {
          where: {
            user_id: user.phone_number,
            used_at: null,
          },
        }
      );

      // Generate raw reset token
      const rawToken = crypto
        .randomBytes(32)
        .toString("hex");

      // Store only hashed token
      await PasswordResetToken.create({
        user_id: user.phone_number,
        token_hash: hashToken(rawToken),

        expires_at: new Date(
          Date.now() +
          30 * 60 * 1000
        ),
      });

      const frontendUrl = process.env.FRONTEND_URL || "http://localhost:5173";
      const resetLink = `${frontendUrl}/reset-password?token=${rawToken}`;

      await sendPasswordResetEmail(
        user.email,
        resetLink
      );

      return res.status(200).json(genericResponse);

    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  }
);


// ============================================================
// POST /auth/reset-password
router.post("/reset-password", strictLimiter,

  [
    body("token")
      .notEmpty()
      .withMessage("token is required"),

    validators.password("newPassword"),

    validate,
  ],

  async (req, res) => {
    try {
      const { token, newPassword, } = req.body;
      const tokenHash = hashToken(token);

      const resetToken = await PasswordResetToken.findOne({
        where: {
          token_hash: tokenHash,
          used_at: null,
        },
      });

      if (!resetToken) {
        return res.status(400).json({
          code: "INVALID_RESET_TOKEN",
          error: "This password reset link is invalid or has already been used. Please request a new reset link.",
        });
      }

      if (new Date(resetToken.expires_at) <= new Date()) {
        await resetToken.update({
          used_at: new Date(),
        });

        return res.status(400).json({
          code: "RESET_TOKEN_EXPIRED",
          error: "This password reset link has expired. Please request a new reset link.",
        });
      }

      const user = await User
        .scope("withPassword")
        .findByPk(resetToken.user_id);

      if (!user) {
        return res.status(400).json({
          code: "INVALID_RESET_TOKEN",
          error: "User associated with this reset link was not found.",
        });
      }

      if (user.is_active === false) {
        return res.status(403).json({ error: "This account has been disabled", });
      }

      user.password = await bcrypt.hash(newPassword, 10);
      await user.save();

      // Mark reset token as consumed
      resetToken.used_at = new Date();
      await resetToken.save();

      // Revoke every refresh-token session
      await RefreshToken.update(
        {
          revoked_at: new Date(),
        },
        {
          where: {
            user_id: user.phone_number,
            revoked_at: null,
          },
        }
      );

      return res.status(200).json({ message: "Password reset successfully. Please log in again.", });

    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  }
);

module.exports = router;