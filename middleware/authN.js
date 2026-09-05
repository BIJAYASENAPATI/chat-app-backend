const jwt = require("jsonwebtoken");
const { User } = require("../db/db");

const authN = async (req, res, next) => {
  try {

    const authHeader = req.headers.authorization;

    // Must be: Authorization: Bearer <token>
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ message: "No token provided", });
    }

    const token = authHeader.split(" ")[1];

    if (!token) {
      return res.status(401).json({ message: "No token provided", });
    }


    // ====================================================
    // 1. VERIFY JWT
    // Checks signature + expiration

    let decoded;

    try {
      decoded = jwt.verify(
        token,
        process.env.JWT_SECRET
      );

    } catch (error) {

      if (error.name === "TokenExpiredError") {
        return res.status(401).json({ message: "Access token expired", });
      }

      return res.status(401).json({ message: "Invalid access token", });
    }


    // ====================================================
    // 2. CHECK TOKEN PAYLOAD
    if (!decoded.phone_number) {
      return res.status(401).json({ message: "Invalid token payload", });
    }


    // ====================================================
    // 3. FETCH CURRENT USER FROM DATABASE
    const user = await User.findByPk(
      decoded.phone_number
    );

    if (!user) {
      return res.status(401).json({ message: "User no longer exists", });
    }

    // ====================================================
    // 3b. CHECK IF SESSIONS ARE REVOKED (LOGOUT ALL CHECK)
    const { RefreshToken } = require("../db/db");
    const activeSessionCount = await RefreshToken.count({
      where: {
        user_id: user.phone_number,
        revoked_at: null,
      },
    });

    if (activeSessionCount === 0) {
      return res.status(401).json({ message: "Session revoked. Please log in again.", code: "SESSION_REVOKED" });
    }


    // ====================================================
    // 4. CHECK LEGACY is_active
    // Keep this because existing code may depend on it
    if (user.is_active === false) {
      return res.status(403).json({ message: "This account has been disabled", });
    }


    // ====================================================
    // 5. CHECK PERMANENT BAN
    if (user.account_status === "BANNED") {
      return res.status(403).json({
        error: "Your account has been banned",
        code: "ACCOUNT_BANNED",
        message: "Your account has been banned.",
        reason: user.moderation_reason,
      });
    }


    // ====================================================
    // 6. CHECK TEMPORARY SUSPENSION
    if (user.account_status === "SUSPENDED") {

      const now = new Date();


      // --------------------------------------------------
      // Invalid suspension state:
      // SUSPENDED should always have suspended_until

      if (!user.suspended_until) {
        return res.status(403).json({
          error: "Your account is temporarily suspended",
          code: "ACCOUNT_SUSPENDED",
          message: "Your account is temporarily suspended.",
          reason: user.moderation_reason,
          suspended_until: null,
          suspendedUntil: null,
        });
      }


      const suspendedUntil = new Date(user.suspended_until);

      // --------------------------------------------------
      // Suspension is still active

      if (suspendedUntil > now) {
        return res.status(403).json({
          error: "Your account is temporarily suspended",
          code: "ACCOUNT_SUSPENDED",
          message: "Your account is temporarily suspended.",
          reason: user.moderation_reason,
          suspended_until: user.suspended_until,
          suspendedUntil: user.suspended_until,
        });
      }


      // --------------------------------------------------
      // Suspension has expired
      // Automatically reactivate account
      if (suspendedUntil <= now) {

        user.account_status = "ACTIVE";
        user.suspended_until = null;
        user.moderation_reason = null;
        user.moderated_by = null;
        user.moderated_at = null;

        await user.save();
      }
    }


    // ====================================================
    // 6. USE CURRENT DATABASE VALUES

    req.user = {
      phone_number: user.phone_number,
      display_name: user.display_name,
      system_role: user.system_role,
    };


    // ====================================================
    // 7. CONTINUE REQUEST
    next();

  } catch (error) {
    console.error("authN middleware error:", error);
    return res.status(500).json({ message: error.message, });
  }
};


module.exports = authN;