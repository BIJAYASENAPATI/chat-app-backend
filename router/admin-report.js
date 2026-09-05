const express = require("express");
const router = express.Router();

const { query, param, body } = require("express-validator");
const { Report, User, Chat, Message, AdminAuditLog, Notification, } = require("../db/db");

const authN = require("../middleware/authN");
const validate = require("../middleware/validate");

const { getIO } = require("../socket");
const { emitNewNotification } = require("../socket/notificationEvents");

router.use(authN);


// ============================================================
// SYSTEM_ADMIN ONLY MIDDLEWARE
function systemAdminOnly(req, res, next) {
    if (req.user.system_role !== "SYSTEM_ADMIN") {
        return res.status(403).json({ error: "SYSTEM_ADMIN access required", });
    }
    next();
}

router.use(systemAdminOnly);


// ============================================================
// GET /admin/reports
//
// Examples:
// GET /admin/reports?status=PENDING
// GET /admin/reports?status=UNDER_REVIEW

router.get("/",
    [
        query("status")
            .optional()
            .isIn([
                "PENDING",
                "UNDER_REVIEW",
                "RESOLVED",
                "DISMISSED",
            ])
            .withMessage("status must be PENDING, UNDER_REVIEW, RESOLVED, or DISMISSED"),

        query("limit")
            .optional()
            .isInt({ min: 1, max: 100, })
            .withMessage("limit must be between 1 and 100"),

        query("offset")
            .optional()
            .isInt({ min: 0, })
            .withMessage("offset must be 0 or greater"),

        validate,
    ],

    async (req, res) => {
        try {
            const where = {};

            if (req.query.status) {
                where.status = req.query.status;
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

            const reports = await Report.findAll({
                where,

                include: [
                    {
                        model: User,
                        as: "reporter",
                        attributes: ["phone_number", "display_name", "email", "avatar_url",],
                    },

                    {
                        model: User,
                        as: "reportedUser",
                        attributes: [
                            "phone_number",
                            "display_name",
                            "email",
                            "avatar_url",
                            "system_role",
                            "is_active",
                        ],
                    },

                    {
                        model: User,
                        as: "reviewer",
                        attributes: ["phone_number", "display_name",],
                        required: false,
                    },

                    {
                        model: Chat,
                        as: "chat",
                        attributes: ["id", "chat_type", "group_name",],
                        required: false,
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
                            "status",
                            "created_at",
                        ],
                        required: false,
                    },
                ],

                order: [
                    ["created_at", "DESC"],
                ],
                limit,
                offset,
            });

            return res.status(200).json({ reports, });

        } catch (error) {
            console.error("GET /admin/reports error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);


// ============================================================
// GET /admin/reports/:id
router.get("/:id",
    [
        param("id")
            .isInt({ min: 1 })
            .withMessage("id must be a positive integer"),
        validate,
    ],

    async (req, res) => {
        try {
            const report = await Report.findByPk(req.params.id, {
                include: [
                    {
                        model: User,
                        as: "reporter",
                        attributes: ["phone_number", "display_name", "email", "avatar_url",],
                    },

                    {
                        model: User,
                        as: "reportedUser",
                        attributes: [
                            "phone_number",
                            "display_name",
                            "email",
                            "avatar_url",
                            "system_role",
                            "is_active",
                        ],
                    },

                    {
                        model: User,
                        as: "reviewer",
                        attributes: ["phone_number", "display_name",],
                        required: false,
                    },

                    {
                        model: Chat,
                        as: "chat",
                        attributes: ["id", "chat_type", "group_name",],
                        required: false,
                    },

                    {
                        model: Message,
                        as: "reportedMessage",
                        attributes: ["id", "chat_id", "sender_id", "type", "content", "status", "created_at",],
                        required: false,
                    },
                ],
            }
            );

            if (!report) {
                return res.status(404).json({ error: "Report not found", });
            }

            return res.status(200).json({ report, });

        } catch (error) {
            console.error("GET /admin/reports/:id error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);


// ============================================================
// PATCH /admin/reports/:id/status
router.patch("/:id/status",

    [
        param("id")
            .isInt({ min: 1 })
            .withMessage("id must be a positive integer"),

        body("status")
            .isIn([
                "PENDING",
                "UNDER_REVIEW",
                "RESOLVED",
                "DISMISSED",
            ])
            .withMessage("status must be PENDING, UNDER_REVIEW, RESOLVED, or DISMISSED"),

        body("admin_note")
            .optional({ nullable: true })
            .trim()
            .isLength({ max: 5000, })
            .withMessage("admin_note must be 5000 characters or fewer"),

        validate,
    ],

    async (req, res) => {
        try {
            const { status, admin_note } = req.body;

            // Find report
            const report = await Report.findByPk(req.params.id);

            if (!report) {
                return res.status(404).json({ error: "Report not found", });
            }

            // ====================================================
            // ADD THIS NEW PART
            const allowedTransitions = {
                PENDING: ["UNDER_REVIEW", "DISMISSED",],
                UNDER_REVIEW: ["RESOLVED", "DISMISSED",],
                RESOLVED: [],
                DISMISSED: [],
            };

            // Check whether status change is allowed
            if (status !== report.status && !allowedTransitions[report.status].includes(status)) {
                return res.status(400).json({ error: `Cannot change report status from ${report.status} to ${status}`, });
            }

            const previousStatus = report.status;
            report.status = status;
            report.reviewed_by = req.user.phone_number;
            report.reviewed_at = new Date();

            if (admin_note !== undefined) {
                report.admin_note = admin_note || null;
            }

            await report.save();


            // ====================================================
            // ADMIN AUDIT LOG & NOTIFY REPORTER
            if (previousStatus !== status) {
                if (status === "RESOLVED") {
                    await AdminAuditLog.create({
                        admin_id: req.user.phone_number,
                        action: "REPORT_RESOLVED",
                        target_user_id: report.reported_user_id,
                        report_id: report.id,
                        reason: admin_note || null,
                    });
                } else if (status === "DISMISSED") {
                    await AdminAuditLog.create({
                        admin_id: req.user.phone_number,
                        action: "REPORT_DISMISSED",
                        target_user_id: report.reported_user_id,
                        report_id: report.id,
                        reason: admin_note || null,
                    });
                }

                if (report.reporter_id) {
                    try {
                        const notif = await Notification.create({
                            user_id: report.reporter_id,
                            type: "REPORT_STATUS_UPDATED",
                            report_id: report.id,
                            chat_id: report.chat_id || null,
                            message_id: report.message_id || null,
                            body: `Your report status was updated to ${status.replace(/_/g, " ")}.`,
                            is_read: false,
                            is_mention: false,
                        });

                        const io = getIO();
                        emitNewNotification(io, report.reporter_id, notif);
                        io.to(`user:${report.reporter_id}`).emit("reportUpdated", {
                            id: report.id,
                            status: report.status,
                            admin_note: report.admin_note,
                        });
                    } catch (notifErr) {
                        console.error("Failed to notify reporter on status update:", notifErr);
                    }
                }
            }

            const updatedReport = await Report.findByPk(report.id, {
                include: [
                    {
                        model: User,
                        as: "reporter",
                        attributes: [
                            "phone_number",
                            "display_name",
                        ],
                    },

                    {
                        model: User,
                        as: "reportedUser",
                        attributes: [
                            "phone_number",
                            "display_name",
                        ],
                    },

                    {
                        model: User,
                        as: "reviewer",
                        attributes: [
                            "phone_number",
                            "display_name",
                        ],
                        required: false,
                    },

                    {
                        model: Chat,
                        as: "chat",
                        attributes: [
                            "id",
                            "chat_type",
                            "group_name",
                        ],
                        required: false,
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
                        ],
                        required: false,
                    },
                ],
            }
            );

            return res.status(200).json({ message: "Report status updated", report: updatedReport, });

        } catch (error) {
            console.error("PATCH /admin/reports/:id/status error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);


module.exports = router;