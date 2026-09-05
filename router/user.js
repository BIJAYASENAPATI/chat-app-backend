const express = require("express");
const router = express.Router();
const { User, Sequelize } = require("../db/db");
const { Op } = Sequelize;
const authN = require("../middleware/authN");

router.use(authN);

// GET /profile or /users/profile → the logged-in user's own profile
router.get(["/profile", "/users/profile"], async (req, res) => {
  try {
    const user = await User.findByPk(req.user.phone_number);
    if (!user) return res.status(404).json({ error: "User not found" });

    res.status(200).json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /profile or /users/profile → update editable fields on your own profile
router.put(["/profile", "/users/profile"], async (req, res) => {
  try {
    const user = await User.findByPk(req.user.phone_number);
    if (!user) return res.status(404).json({ error: "User not found" });

    // only these fields are user-editable — phone_number, password,
    // system_role and is_online/last_seen are controlled elsewhere
    const { display_name, email, avatar_url, status_bio } = req.body;

    if (display_name !== undefined) user.display_name = display_name;
    if (email !== undefined) user.email = email;
    if (avatar_url !== undefined) user.avatar_url = avatar_url;
    if (status_bio !== undefined) user.status_bio = status_bio;

    await user.save();

    try {
      const { getIO } = require("../socket");
      const io = getIO();
      io.emit("userUpdated", {
        userId: user.phone_number,
        phone_number: user.phone_number,
        display_name: user.display_name,
        avatar_url: user.avatar_url,
        status_bio: user.status_bio,
        user: user.toJSON ? user.toJSON() : user,
      });
    } catch (sErr) {
      console.warn("Socket emit error on profile update:", sErr.message);
    }

    res.status(200).json({ message: "Profile updated", user });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// GET /users/search?q=lok or ?name=lok → partial match on display_name, phone_number, or email
// registered before /user/:id so "search" is never swallowed as an :id
router.get("/users/search", async (req, res) => {
  try {
    const rawQuery = req.query.q || req.query.query || req.query.name || req.query.search || "";
    const term = String(rawQuery).trim();

    if (!term) {
      return res.status(200).json([]);
    }

    const whereConditions = [
      {
        [Op.or]: [
          { display_name: { [Op.like]: `%${term}%` } },
          { phone_number: { [Op.like]: `%${term}%` } },
          { email: { [Op.like]: `%${term}%` } },
        ],
      },
      {
        system_role: { [Op.ne]: "SYSTEM_ADMIN" },
      },
    ];

    if (req.user?.phone_number) {
      whereConditions.push({
        phone_number: { [Op.ne]: req.user.phone_number },
      });
    }

    const users = await User.findAll({
      where: {
        [Op.and]: whereConditions,
      },
      limit: 20,
    });

    res.status(200).json(users);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /users → list all users (paginated)
router.get("/users", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 100);
    const offset = parseInt(req.query.offset) || 0;

    const users = await User.findAll({ limit, offset, order: [["display_name", "ASC"]] });

    res.status(200).json(users);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /user/:id → lookup a single user by phone_number
router.get("/user/:id", async (req, res) => {
  try {
    const user = await User.findByPk(req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });

    res.status(200).json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;