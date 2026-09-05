const express = require("express");
const router = express.Router();

const { query, param, } = require("express-validator");
const { Notification, ChatParticipant, Message } = require("../db/db");
const { Op } = require("sequelize");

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
    "NEW_REPORT",
    "ACCOUNT_WARNING",
    "ACCOUNT_SUSPENDED",
    "ACCOUNT_BANNED",
    "ACCOUNT_RESTORED",
];

async function markChatMessagesAsSeenForUser(userId, chatId, messageId = null) {
    try {
        const participant = await ChatParticipant.findOne({
            where: { chat_id: chatId, user_id: userId },
        });

        if (!participant) return;

        let targetMessageId = messageId ? Number(messageId) : null;
        if (!targetMessageId) {
            const latestMessage = await Message.findOne({
                where: { chat_id: chatId },
                order: [["id", "DESC"]],
            });
            targetMessageId = latestMessage ? Number(latestMessage.id) : 0;
        }

        if (targetMessageId > Number(participant.last_read_message_id || 0)) {
            await participant.update({ last_read_message_id: targetMessageId });
        }

        const where = {
            chat_id: chatId,
            sender_id: { [Op.ne]: userId },
            status: { [Op.ne]: "READ" },
        };

        const seenAt = new Date();
        const [count] = await Message.update({ status: "READ" }, { where });

        try {
            const { getIO } = require("../socket");
            const io = getIO();
            const seenPayload = {
                chat_id: chatId,
                message_id: targetMessageId || null,
                status: "READ",
                seenBy: userId,
                seenAt,
            };

            io.to(`chat:${chatId}`).emit("messageSeen", seenPayload);

            const allParticipants = await ChatParticipant.findAll({ where: { chat_id: chatId } });
            allParticipants.forEach((p) => {
                io.to(`user:${p.user_id}`).emit("messageSeen", seenPayload);
            });
        } catch (socketErr) {
            console.warn("Failed to broadcast messageSeen from notification read:", socketErr.message);
        }
    } catch (err) {
        console.error("markChatMessagesAsSeenForUser error:", err);
    }
}


// ============================================================
// GET NOTIFICATIONS
router.get("/",
    [
        query("unread")
            .optional()
            .isBoolean()
            .withMessage("unread must be true or false"),

        query("type")
            .optional()
            .isIn(NOTIFICATION_TYPES)
            .withMessage("Invalid notification type"),

        query("limit")
            .optional()
            .isInt({
                min: 1,
                max: 100,
            })
            .withMessage("limit must be between 1 and 100"),

        query("offset")
            .optional()
            .isInt({ min: 0, })
            .withMessage("offset must be 0 or greater"),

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
                    ["created_at", "DESC",],
                ],

                limit,
                offset,
            });

            return res.status(200).json(notifications);

        } catch (error) {
            console.error("Get notifications error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);


// ============================================================
// PATCH /notifications/read-all
router.patch("/read-all", async (req, res) => {
    try {
        const userId = req.user.phone_number;

        const unreadNotifs = await Notification.findAll({
            where: {
                user_id: userId,
                is_read: false,
            },
        });

        await Notification.update(
            { is_read: true, },
            {
                where: {
                    user_id: userId,
                    is_read: false,
                },
            }
        );

        const chatIds = new Set();
        unreadNotifs.forEach((n) => {
            if (n.type === "NEW_MESSAGE" && n.chat_id) {
                chatIds.add(n.chat_id);
            }
        });

        for (const chatId of chatIds) {
            await markChatMessagesAsSeenForUser(userId, chatId);
        }

        return res.status(200).json({ message: "All notifications marked as read", });

    } catch (error) {
        console.error("Mark all notifications read error:", error);
        return res.status(500).json({ error: error.message, });
    }
}
);


// ============================================================
// PATCH /notifications/:id/read
router.patch("/:id/read",
    [
        param("id")
            .isInt({ min: 1, })
            .withMessage("id must be a positive integer"),

        validate,
    ],

    async (req, res) => {
        try {
            const notification = await Notification.findByPk(
                req.params.id
            );

            if (!notification) {
                return res.status(404).json({ error: "Notification not found", });
            }

            // Security check
            if (notification.user_id !== req.user.phone_number) {
                return res.status(403).json({ error: "This notification does not belong to you", });
            }

            notification.is_read = true;
            await notification.save();

            if (notification.type === "NEW_MESSAGE" && notification.chat_id) {
                await markChatMessagesAsSeenForUser(
                    req.user.phone_number,
                    notification.chat_id,
                    notification.message_id
                );
            }

            return res.status(200).json({ message: "Notification marked as read", data: notification, });

        } catch (error) {
            console.error("Mark notification read error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);

module.exports = router;