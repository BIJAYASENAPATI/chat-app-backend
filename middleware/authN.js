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
    // VERIFY JWT -  Checks signature + expiration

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
    // CHECK TOKEN PAYLOAD
    if (!decoded.phone_number) {
      return res.status(401).json({ message: "Invalid token payload", });
    }

    // ====================================================
    // CHECK USER STILL EXISTS
    const user = await User.findByPk(decoded.phone_number);

    if (!user) {
      return res.status(401).json({ message: "User no longer exists", });
    }

    // ====================================================
    // CHECK ACCOUNT STATUS
    //
    // Use this only if User model contains is_active.

    if (user.is_active === false) {
      return res.status(403).json({ message: "This account has been disabled", });
    }

    // ====================================================
    // USE CURRENT DATABASE VALUES
    req.user = {
      phone_number: user.phone_number,
      display_name: user.display_name,
      system_role: user.system_role,
    };
    next();

  } catch (error) {
    return res.status(500).json({ message: error.message, });
  }
};


module.exports = authN;