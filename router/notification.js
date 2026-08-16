const express = require("express");
const router = express.Router();

const { Notification } = require("../db/db");
const authN = require("../middleware/authN");

router.use(authN);

// GET /notifications
// GET /notifications?unread=true
// GET /notifications?limit=50&offset=0
router.get("/", async (req, res) => {
    try {
        const where = { user_id: req.user.phone_number, };

        if (req.query.unread === "true") {
            where.is_read = false;
        }

        const limit = Math.min( parseInt(req.query.limit, 10) || 50, 100 );

        const offset = Math.max( parseInt(req.query.offset, 10) || 0, 0 );

        const notifications = await Notification.findAll({
            where,
            order: [["created_at", "DESC"]],
            limit,
            offset,
        });

        res.status(200).json(notifications);
    } catch (error) {
        console.error("Get notifications error:", error);

        res.status(500).json({ error: error.message, });
    }
});

// PATCH /notifications/:id/read
router.patch("/:id/read", async (req, res) => {
    try {
        const notification = await Notification.findByPk(req.params.id);

        if (!notification) {
            return res.status(404).json({ error: "Notification not found", });
        }

        // Security check
        if (notification.user_id !== req.user.phone_number) {
            return res.status(403).json({ error: "This notification does not belong to you", });
        }

        notification.is_read = true;
        await notification.save();

        res.status(200).json({ message: "Notification marked as read", data: notification, });
    } catch (error) {
        console.error("Mark notification read error:", error);

        res.status(500).json({ error: error.message, });
    }
});

// PATCH /notifications/read-all
router.patch("/read-all", async (req, res) => {
    try {
        await Notification.update(
            { is_read: true, },
            {
                where: {
                    user_id: req.user.phone_number,
                    is_read: false,
                },
            }
        );

        res.status(200).json({ message: "All notifications marked as read", });
    } catch (error) {
        console.error("Mark all notifications read error:", error);

        res.status(500).json({ error: error.message, });
    }
});

module.exports = router;