const express = require("express");
const router = express.Router();
const { BlockedUser, User } = require("../db/db");
const authN = require("../middleware/authN");

const validate = require("../middleware/validate");
const validators = require("../middleware/validators");


router.use(authN);

// POST /block → { blocked: "<phone_number>" }
router.post("/",
    [
        validators.userIdBody("blocked"),
        validate,
    ], async (req, res) => {
        try {
            const blocker = req.user.phone_number;
            const { blocked } = req.body;

            if (!blocked) return res.status(400).json({ error: "blocked is required" });
            if (blocked === blocker) return res.status(400).json({ error: "You cannot block yourself" });

            const targetUser = await User.findByPk(blocked);
            if (!targetUser) return res.status(404).json({ error: "User not found" });

            const [record, created] = await BlockedUser.findOrCreate({
                where: { blocker, blocked },
            });

            if (!created) {
                return res.status(200).json({ message: "User already blocked", data: record });
            }

            res.status(201).json({ message: "User blocked", data: record });
        } catch (error) {
            res.status(400).json({ error: error.message });
        }
    });

// DELETE /block → { blocked: "<phone_number>" }
router.delete("/",
    [
        validators.userIdBody("blocked"),
        validate,
    ], async (req, res) => {
        try {
            const blocker = req.user.phone_number;
            const { blocked } = req.body;

            if (!blocked) return res.status(400).json({ error: "blocked is required" });

            const deleted = await BlockedUser.destroy({ where: { blocker, blocked } });
            if (!deleted) return res.status(404).json({ error: "This user isn't blocked" });

            res.status(200).json({ message: "User unblocked" });
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

// GET /block → list who you've blocked
router.get("/", async (req, res) => {
    try {
        const blocks = await BlockedUser.findAll({
            where: {
                blocker: req.user.phone_number,
            },
            order: [["created_at", "DESC"]],
        });

        res.status(200).json(blocks);
    } catch (error) {
        res.status(500).json({ error: error.message, });
    }
});

module.exports = router;