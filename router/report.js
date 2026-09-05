const express = require("express");
const router = express.Router();

const { body } = require("express-validator");
const { Op } = require("sequelize");

const { Report, User, Chat, ChatParticipant, Message, BlockedUser, Notification, } = require("../db/db");

const authN = require("../middleware/authN");
const validate = require("../middleware/validate");
const { getIO } = require("../socket/index");
const { emitNewNotification } = require("../socket/notificationEvents");

router.use(authN);


// ============================================================
// POST /reports
//
// Report another user.
//
// Supports: DIRECT chat report, GROUP chat report, Report specific message, Report only, Report + Block

router.post("/",
    [
        body("reported_user_id")
            .optional({ nullable: true })
            .trim()
            .matches(/^\+91[6-9]\d{9}$/)
            .withMessage("reported_user_id must be a valid Indian mobile number with +91 country code"),

        body("chat_id")
            .notEmpty()
            .withMessage("chat_id is required")
            .bail()
            .isInt({ min: 1 })
            .withMessage("chat_id must be a positive integer"),

        body("message_id")
            .optional({ nullable: true })
            .isInt({ min: 1 })
            .withMessage("message_id must be a positive integer"),

        body("reason")
            .isIn([
                "FRAUD",
                "SCAM",
                "SPAM",
                "HARASSMENT",
                "ABUSE",
                "INAPPROPRIATE_CONTENT",
                "IMPERSONATION",
                "THREAT",
                "OTHER",
            ])
            .withMessage("reason must be FRAUD, SCAM, SPAM, HARASSMENT, ABUSE, INAPPROPRIATE_CONTENT, IMPERSONATION, THREAT, or OTHER"),

        body("description")
            .optional({ nullable: true })
            .trim()
            .isLength({ max: 2000 })
            .withMessage("description must be 2000 characters or fewer"),

        body("block_user")
            .optional()
            .isBoolean()
            .withMessage("block_user must be true or false"),

        validate,
    ],

    async (req, res) => {
        try {
            const reporterId = req.user.phone_number;
            let { reported_user_id, chat_id, message_id, reason, description, block_user = false } = req.body;

            // ======================================================
            // 1. If message_id exists, validate message & auto-infer sender_id
            let reportedMessage = null;

            if (message_id) {
                reportedMessage = await Message.findOne({
                    where: {
                        id: message_id,
                        chat_id,
                    },
                });

                if (!reportedMessage) {
                    return res.status(404).json({ error: "Reported message not found in this chat" });
                }

                if (!reported_user_id) {
                    reported_user_id = reportedMessage.sender_id;
                } else if (reportedMessage.sender_id !== reported_user_id) {
                    return res.status(400).json({ error: "Reported message was not sent by the reported user" });
                }
            }

            if (!reported_user_id) {
                return res.status(400).json({ error: "reported_user_id is required" });
            }

            // ======================================================
            // 2. Cannot report yourself
            if (reported_user_id === reporterId) {
                return res.status(400).json({ error: "You cannot report your own account or message" });
            }

            // ======================================================
            // 3. Reported user must exist
            const reportedUser = await User.findByPk(reported_user_id);
            if (!reportedUser) {
                return res.status(404).json({ error: "Reported user not found" });
            }


            // ======================================================
            // 3. If message_id exists,
            //    chat_id must also exist

            if (message_id && !chat_id) {
                return res.status(400).json({ error: "chat_id is required when message_id is provided", });
            }

            // ======================================================
            // 4. Validate chat context
            let chat = null;

            if (chat_id) {
                chat = await Chat.findByPk(
                    chat_id
                );

                if (!chat) {
                    return res.status(404).json({ error: "Chat not found", });
                }

                // Reporter must belong to chat
                const reporterMembership = await ChatParticipant.findOne({
                    where: {
                        chat_id,
                        user_id: reporterId,
                    },
                });

                if (!reporterMembership) {
                    return res.status(403).json({ error: "You are not part of this chat", });
                }

                // Reported user must also belong
                // to the same chat
                const reportedMembership = await ChatParticipant.findOne({
                    where: {
                        chat_id,
                        user_id: reported_user_id,
                    },
                });

                if (!reportedMembership) {
                    return res.status(400).json({ error: "Reported user is not part of this chat", });
                }


                // DIRECT chat:
                // reported person must be another participant.
                //
                // Self-chat cannot be used to report someone else.
                if (chat.chat_type === "DIRECT") {
                    const participantCount = await ChatParticipant.count({
                        where: {
                            chat_id,
                        },
                    });

                    if (participantCount < 2) {
                        return res.status(400).json({ error: "You cannot report another user from a self-chat", });
                    }
                }
            }


            // ======================================================
            // 5. Prevent duplicate active report for same message by same reporter
            if (message_id) {
                const existingReport = await Report.findOne({
                    where: {
                        reporter_id: reporterId,
                        message_id,
                        status: {
                            [Op.in]: ["PENDING", "UNDER_REVIEW"],
                        },
                    },
                });

                if (existingReport) {
                    return res.status(409).json({
                        error: "You have already reported this message",
                        report_id: existingReport.id,
                    });
                }
            }

            // ======================================================
            // 7. Create report
            const report = await Report.create({
                reporter_id: reporterId,
                reported_user_id,
                chat_id: chat_id || null,
                message_id: message_id || null,
                reason,
                description: description || null,
            });


            // ======================================================
            // 8. Notify all active SYSTEM_ADMIN users
            const systemAdmins = await User.findAll({
                where: {
                    system_role: "SYSTEM_ADMIN",
                    is_active: true,
                },
            });

            console.log(
                "SYSTEM_ADMIN users found:",
                systemAdmins.map(
                    (admin) => admin.phone_number
                )
            );

            if (systemAdmins.length > 0) {
                const createdNotifications = await Notification.bulkCreate(
                    systemAdmins.map(
                        (admin) => ({
                            user_id: admin.phone_number,
                            type: "NEW_REPORT",
                            report_id: report.id,
                            chat_id: chat_id || null,
                            message_id: message_id || null,
                            body: `New ${reason} report requires review`,
                            is_read: false,
                            is_mention: false,
                        })
                    )
                );

                try {
                    const io = getIO();
                    createdNotifications.forEach((notif) => {
                        emitNewNotification(
                            io,
                            notif.user_id,
                            notif.toJSON ? notif.toJSON() : notif
                        );
                    });
                    io.emit("newReportSubmitted", report.toJSON ? report.toJSON() : report);
                } catch (sErr) {
                    console.error("Failed to emit admin report notification socket event:", sErr.message);
                }
            }


            // ======================================================
            // 8. Optional Report + Block
            let blocked = false;

            if (block_user === true) {
                await BlockedUser.findOrCreate({
                    where: {
                        blocker: reporterId,
                        blocked: reported_user_id,
                    },
                });

                blocked = true;
            }

            // ======================================================
            // 9. Response
            return res.status(201).json({
                message: block_user
                    ? "User reported and blocked"
                    : "User reported successfully",

                report,
                blocked,
            });

        } catch (error) {
            console.error("POST /reports error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);


// ============================================================
// GET /reports/my
//
// Logged-in user can see only reports
// they personally submitted.

router.get("/my", async (req, res) => {
    try {
        const reporterId = req.user.phone_number;

        const reports = await Report.findAll({
            where: {
                reporter_id: reporterId,
            },

            include: [
                {
                    model: User,
                    as: "reportedUser",
                    attributes: [
                        "phone_number",
                        "display_name",
                        "avatar_url",
                    ],
                },

                {
                    model: Chat,
                    as: "chat",
                    attributes: [
                        "id",
                        "chat_type",
                        "group_name",
                    ],
                },

                {
                    model: Message,
                    as: "reportedMessage",
                    attributes: [
                        "id",
                        "chat_id",
                        "sender_id",
                        "type",
                        "content",
                        "created_at",
                    ],
                },
            ],

            order: [
                ["created_at", "DESC"],
            ],
        });

        return res.status(200).json({ reports, });

    } catch (error) {
        console.error("GET /reports/my error:", error);
        return res.status(500).json({ error: error.message, });
    }
}
);

module.exports = router;