const express = require("express");
const router = express.Router();

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

const { body } = require("express-validator");
const authN = require("../middleware/authN");

const { User, RefreshToken, PasswordResetToken, Sequelize, } = require("../db/db");

const { Op } = Sequelize;
const { strictLimiter, } = require("../middleware/rateLimiter");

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

      const existing = await User.findOne({
        where: {
          phone_number,
        },
      });

      if (existing) {
        return res.status(409).json({ error: "Phone number already registered", });
      }

      const hashedPassword = await bcrypt.hash(password, 10);

      //  Email Verification
      const rawVerificationToken = crypto.randomBytes(32).toString("hex");
      const verificationTokenHash = hashToken(rawVerificationToken);
      const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

      const newUser = await User.create({
        phone_number,
        display_name,
        email: email,
        password: hashedPassword,

        email_verified: false,
        verification_token: verificationTokenHash,
        verification_expires: verificationExpires,
      });

      const frontendUrl = process.env.FRONTEND_URL || "http://localhost:5173";
      const verificationLink = `${frontendUrl}/verify-email?token=${rawVerificationToken}`;

      await sendEmailVerificationEmail(newUser.email, verificationLink);

      return res.status(201).json({ message: "User registered successfully. Please verify your email before logging in.", });

    } catch (error) {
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

      if (user.is_active === false) {
        return res.status(403).json({ error: "This account has been disabled", });
      }

      const isMatch = await bcrypt.compare(
        password,
        user.password
      );

      if (!isMatch) {
        return res.status(400).json({ error: "Invalid phone number/email or password", });
      }

      if (user.email_verified !== true) {
        return res.status(403).json({ error: "Please verify your email before logging in.", });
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

      await user.update({
        is_online: true,
        last_seen: new Date(),
      });

      const accessToken = signAccessToken(
        user
      );

      const refreshToken = await issueRefreshToken(
        user.phone_number
      );

      return res.status(200).json({
        message: "Login successful",

        accessToken,
        refreshToken,

        expiresIn: ACCESS_TOKEN_EXPIRES_IN,
      });

    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  }
);


// ============================================================
// PHASE - VERIFY EMAIL
router.get("/verify-email", async (req, res) => {
  try {
    const token = req.query.token;

    // Token must exist
    if (!token) {
      return res.status(400).json({ error: "Verification token is required", });
    }

    // Hash raw token received from verification link
    const tokenHash = hashToken(token);

    // Find user using hashed verification token
    const user = await User.findOne({
      where: {
        verification_token: tokenHash,
      },
    });

    if (!user) {
      return res.status(400).json({ error: "Invalid verification token", });
    }

    // Check token expiration
    if (!user.verification_expires || new Date(user.verification_expires) <= new Date()) {
      return res.status(400).json({ error: "Verification token has expired", });
    }

    // Mark email verified
    user.email_verified = true;

    // Verification token is single-use
    user.verification_token = null;
    user.verification_expires = null;

    await user.save();

    return res.status(200).json({ message: "Email verified successfully. You can now log in.", });

  } catch (error) {
    console.error("Verify email error:", error);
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
      .withMessage( "refreshToken is required" ),

    validate,
  ],

  async (req, res) => {
    try {
      const { refreshToken, } = req.body;

      const tokenHash = hashToken( refreshToken );

      const existing = await RefreshToken.findOne({
        where: { token_hash: tokenHash, },
      });

      if (!existing) {
        return res.status(401).json({ error: "Invalid refresh token", });
      }

      // Token already used/revoked
      if ( existing.revoked_at ) {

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
      if (
        new Date( existing.expires_at ) <=
        new Date()
      ) {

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
      if ( user.is_active === false ) {
        return res.status(403).json({ error: "This account has been disabled", });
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
      .withMessage( "refreshToken is required" ),

    validate,
  ],

  async (req, res) => {

    try {
      const tokenHash = hashToken( req.body.refreshToken );

      await RefreshToken.update(
        { revoked_at: new Date(), },
        {
          where: {
            token_hash: tokenHash,
            revoked_at: null,
          },
        }
      );

      return res.status(200).json({ message: "Logged out", });
    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  }
);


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
        .findByPk( req.user.phone_number );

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
        return res.status(400).json({ error: "Invalid or already used reset token", });
      }

      if ( new Date(resetToken.expires_at) <= new Date() ) {
        await resetToken.update({
          used_at: new Date(),
        });

        return res.status(400).json({ error: "Reset token has expired", });
      }

      const user = await User
        .scope("withPassword")
        .findByPk( resetToken.user_id );

      if (!user) {
        return res.status(400).json({ error: "Invalid reset token", });
      }

      if (user.is_active === false) {
        return res.status(403).json({ error: "This account has been disabled", });
      }

      user.password = await bcrypt.hash( newPassword, 10 );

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