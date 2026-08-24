const express = require("express");
const router = express.Router();

const { query, param, } = require("express-validator");
const { Notification, } = require("../db/db");

const authN = require("../middleware/authN");
const validate = require("../middleware/validate");


router.use(authN);


const NOTIFICATION_TYPES = [
    "NEW_MESSAGE",
    "INCOMING_CALL",
    "MISSED_CALL",
    "MEETING_INVITATION",
    "FRIEND_REQUEST",
    "FRIEND_REQUEST_ACCEPTED",
];

// ============================================================
// GET NOTIFICATIONS
router.get("/",
    [
        query("unread")
            .optional()
            .isBoolean()
            .withMessage(
                "unread must be true or false"
            ),

        query("type")
            .optional()
            .isIn(NOTIFICATION_TYPES)
            .withMessage(
                "Invalid notification type"
            ),

        query("limit")
            .optional()
            .isInt({
                min: 1,
                max: 100,
            })
            .withMessage(
                "limit must be between 1 and 100"
            ),

        query("offset")
            .optional()
            .isInt({
                min: 0,
            })
            .withMessage(
                "offset must be 0 or greater"
            ),

        validate,
    ],

    async (req, res) => {
        try {
            const where = { user_id: req.user.phone_number, };

            if (req.query.unread === "true") {
                where.is_read = false;
            }

            if (
                req.query.type
            ) {
                where.type = req.query.type;
            }

            const limit = Math.min(
                parseInt(
                    req.query.limit,
                    10
                ) || 50,
                100
            );

            const offset = Math.max(
                parseInt(
                    req.query.offset,
                    10
                ) || 0,
                0
            );

            const notifications = await Notification.findAll({
                where,
                order: [
                    [ "created_at", "DESC", ],
                ],

                limit,
                offset,
            });

            return res
                .status(200)
                .json(notifications);

        } catch (error) {
            console.error("Get notifications error:", error);

            return res
                .status(500)
                .json({ error: error.message, });
        }
    }
);

// ============================================================
// PATCH /notifications/read-all
router.patch("/read-all", async (req, res) => {
    try {
        await Notification.update(
            {
                is_read: true,
            },
            {
                where: {
                    user_id: req.user.phone_number,
                    is_read: false,
                },
            }
        );

        return res
            .status(200)
            .json({ message: "All notifications marked as read", });

    } catch (error) {
        console.error("Mark all notifications read error:", error);

        return res
            .status(500)
            .json({ error: error.message, });
    }
}
);

// ============================================================
// PATCH /notifications/:id/read
router.patch("/:id/read",
    [
        param("id")
            .isInt({
                min: 1,
            })
            .withMessage(
                "id must be a positive integer"
            ),

        validate,
    ],

    async (req, res) => {
        try {
            const notification = await Notification.findByPk(
                req.params.id
            );

            if (!notification) {
                return res
                    .status(404)
                    .json({ error: "Notification not found", });
            }

            // Security check
            if (notification.user_id !== req.user.phone_number) {
                return res
                    .status(403)
                    .json({ error: "This notification does not belong to you", });
            }

            notification.is_read = true;
            await notification.save();

            return res
                .status(200)
                .json({
                    message: "Notification marked as read",
                    data: notification,
                });

        } catch (error) {
            console.error("Mark notification read error:", error);

            return res
                .status(500)
                .json({ error: error.message, });
        }
    }
);

module.exports = router;