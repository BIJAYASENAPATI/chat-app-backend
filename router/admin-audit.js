const express = require("express");
const { Op } = require("sequelize");
const router = express.Router();

const { AdminAuditLog, User, Report } = require("../db/db");
const authN = require("../middleware/authN");

const AUDIT_ACTIONS = [
    "WARNING_ISSUED",
    "USER_SUSPENDED",
    "USER_BANNED",
    "USER_RESTORED",
    "REPORT_RESOLVED",
    "REPORT_DISMISSED",
];

const requireSystemAdmin = (req, res, next) => {
    if (req.user?.system_role !== "SYSTEM_ADMIN") {
        return res.status(403).json({
            error: "SYSTEM_ADMIN access required",
        });
    }

    next();
};

router.use(authN, requireSystemAdmin);

const REPORT_ATTRIBUTES = [
    "id",
    "reporter_id",
    "reported_user_id",
    "chat_id",
    "message_id",
    "reason",
    "description",
    "status",
    "reviewed_by",
    "reviewed_at",
    "admin_note",
    "created_at",
];

/*
|--------------------------------------------------------------------------
| GET /admin/audit-logs
|--------------------------------------------------------------------------
*/
router.get("/", async (req, res) => {
    try {
        const { action, admin_id, target_user_id, report_id, from, to } = req.query;

        const parsedLimit = Number.parseInt(req.query.limit, 10);
        const parsedOffset = Number.parseInt(req.query.offset, 10);

        const limit = Number.isInteger(parsedLimit) ? parsedLimit : 50;
        const offset = Number.isInteger(parsedOffset) ? parsedOffset : 0;

        if (limit < 1 || limit > 100) {
            return res.status(400).json({ error: "limit must be between 1 and 100" });
        }

        if (offset < 0) {
            return res.status(400).json({ error: "offset must be 0 or greater" });
        }

        const where = {};

        if (action) {
            if (!AUDIT_ACTIONS.includes(action)) {
                return res.status(400).json({ error: "Invalid audit action" });
            }
            where.action = action;
        }

        if (admin_id) {
            where.admin_id = admin_id;
        }

        if (target_user_id) {
            where.target_user_id = target_user_id;
        }

        if (report_id !== undefined) {
            const parsedReportId = Number.parseInt(report_id, 10);
            if (!Number.isInteger(parsedReportId) || parsedReportId < 1) {
                return res.status(400).json({ error: "report_id must be a positive integer" });
            }
            where.report_id = parsedReportId;
        }

        const createdAtFilter = {};

        if (from) {
            const fromDate = new Date(from);
            if (Number.isNaN(fromDate.getTime())) {
                return res.status(400).json({ error: "Invalid from date" });
            }
            createdAtFilter[Op.gte] = fromDate;
        }

        if (to) {
            const toDate = new Date(to);
            if (Number.isNaN(toDate.getTime())) {
                return res.status(400).json({ error: "Invalid to date" });
            }
            createdAtFilter[Op.lte] = toDate;
        }

        if (from && to && new Date(from) > new Date(to)) {
            return res.status(400).json({ error: "from date must be before or equal to to date" });
        }

        if (Object.keys(createdAtFilter).length > 0) {
            where.created_at = createdAtFilter;
        }

        const { count, rows: logs } = await AdminAuditLog.findAndCountAll({
            where,
            distinct: true,

            include: [
                {
                    model: User,
                    as: "admin",
                    attributes: ["phone_number", "display_name", "email", "avatar_url", "system_role"],
                },
                {
                    model: User,
                    as: "targetUser",
                    attributes: ["phone_number", "display_name", "email", "avatar_url", "system_role", "account_status"],
                    required: false,
                },
                {
                    model: Report,
                    as: "report",
                    attributes: REPORT_ATTRIBUTES,
                    required: false,
                },
            ],

            order: [
                ["created_at", "DESC"],
                ["id", "DESC"],
            ],

            limit,
            offset,
        });

        return res.status(200).json({
            logs,
            pagination: {
                total: count,
                limit,
                offset,
                has_more: offset + logs.length < count,
            },
        });
    } catch (error) {
        console.error("GET admin audit logs error:", error);
        return res.status(500).json({ error: "Failed to fetch audit logs" });
    }
});

/*
|--------------------------------------------------------------------------
| GET /admin/audit-logs/:id
|--------------------------------------------------------------------------
*/
router.get("/:id", async (req, res) => {
    try {
        const id = Number.parseInt(req.params.id, 10);

        if (!Number.isInteger(id) || id < 1) {
            return res.status(400).json({ error: "Invalid audit log id" });
        }

        const log = await AdminAuditLog.findByPk(id, {
            include: [
                {
                    model: User,
                    as: "admin",
                    attributes: ["phone_number", "display_name", "email", "avatar_url", "system_role"],
                },
                {
                    model: User,
                    as: "targetUser",
                    attributes: ["phone_number", "display_name", "email", "avatar_url", "system_role", "account_status"],
                    required: false,
                },
                {
                    model: Report,
                    as: "report",
                    attributes: REPORT_ATTRIBUTES,
                    required: false,
                },
            ],
        });

        if (!log) {
            return res.status(404).json({ error: "Audit log not found" });
        }

        return res.status(200).json({ log });
    } catch (error) {
        console.error("GET admin audit log error:", error);
        return res.status(500).json({ error: "Failed to fetch audit log" });
    }
});

module.exports = router;
