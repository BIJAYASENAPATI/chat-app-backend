const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { User } = require("../db/db");

const { strictLimiter, } = require("../middleware/rateLimiter");

const { body } = require("express-validator");
const validate = require("../middleware/validate");
const validators = require("../middleware/validators");


// POST /auth/signup
router.post("/signup", strictLimiter,
  [
    validators.phoneNumber("phone_number"),
    validators.displayName("display_name"),
    validators.email("email"),
    validators.password("password"),
    validate,
  ], async (req, res) => {
    try {
      const { phone_number, display_name, email, password } = req.body;

      if (!phone_number || !display_name || !password) {
        return res.status(400).json({ error: "phone_number, display_name and password are required" });
      }

      const existing = await User.findOne({ where: { phone_number } });
      if (existing) {
        return res.status(409).json({ error: "Phone number already registered" });
      }

      const hashedPassword = await bcrypt.hash(password, 10);

      const newUser = await User.create({
        phone_number,
        display_name,
        email: email || null,
        password: hashedPassword,
      });

      // defaultScope on the User model already excludes the password field
      res.status(201).json({ message: "User registered successfully", user: newUser });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

// POST /auth/login  (login with phone_number OR email)
router.post("/login", strictLimiter,
  [
    body("identifier")
      .trim()
      .notEmpty()
      .withMessage("identifier is required"),

    body("password")
      .notEmpty()
      .withMessage("password is required"),

    validate,
  ], async (req, res) => {
    try {
      const { identifier, password } = req.body; // identifier = phone_number or email

      if (!identifier || !password) {
        return res.status(400).json({ error: "identifier and password are required" });
      }

      // explicitly include the password hash for comparison, since the
      // model's defaultScope hides it
      const { Op } = require("../db/db").Sequelize;
      const user = await User.scope("withPassword").findOne({
        where: { [Op.or]: [{ phone_number: identifier }, { email: identifier }] },
      });
      if (!user) {
        return res.status(400).json({ error: "Invalid phone number/email or password" });
      }

      const isMatch = await bcrypt.compare(password, user.password);
      if (!isMatch) {
        return res.status(400).json({ error: "Invalid phone number/email or password" });
      }

      await user.update({ is_online: true, last_seen: new Date() });

      const token = jwt.sign(
        { phone_number: user.phone_number, display_name: user.display_name, system_role: user.system_role },
        process.env.JWT_SECRET,
        { expiresIn: process.env.JWT_EXPIRES_IN || "1d" }
      );

      res.status(200).json({ message: "Login successful", token });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

module.exports = router;