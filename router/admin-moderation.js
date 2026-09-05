const express = require("express");
const router = express.Router();

const { param, body } = require("express-validator");
const { User, Report, UserWarning, Notification, RefreshToken, AdminAuditLog, } = require("../db/db");

const authN = require("../middleware/authN");
const validate = require("../middleware/validate");

const { getIO } = require("../socket");
const { emitNewNotification } = require("../socket/notificationEvents");

router.use(authN);


router.use((req, res, next) => {
    if (req.user.system_role !== "SYSTEM_ADMIN") {
        return res.status(403).json({ error: "SYSTEM_ADMIN access required", });
    }

    next();
});


// ============================================================
// POST /admin/users/:userId/warn
router.post("/users/:userId/warn",
    [
        param("userId")
            .trim()
            .matches(/^\+91[6-9]\d{9}$/)
            .withMessage("userId must be a valid Indian mobile number with +91 country code"),

        body("report_id")
            .optional({ nullable: true })
            .isInt({ min: 1 })
            .withMessage("report_id must be a positive integer"),

        body("reason")
            .trim()
            .notEmpty()
            .withMessage("reason is required")
            .isLength({ max: 255 })
            .withMessage("reason must be 255 characters or fewer"),

        body("message")
            .trim()
            .notEmpty()
            .withMessage("message is required")
            .isLength({ max: 5000 })
            .withMessage("message must be 5000 characters or fewer"),

        validate,
    ],

    async (req, res) => {
        try {
            const targetUserId = req.params.userId;
            const { report_id, reason, message, } = req.body;
            const adminId = req.user.phone_number;

            // Target user must exist
            const targetUser = await User.findByPk(targetUserId);

            if (!targetUser) {
                return res.status(404).json({ error: "User not found", });
            }

            // Don't warn another SYSTEM_ADMIN
            if (targetUser.system_role === "SYSTEM_ADMIN") {
                return res.status(400).json({ error: "SYSTEM_ADMIN cannot be warned through this endpoint", });
            }

            // Validate optional report
            let report = null;

            if (report_id) {
                report = await Report.findByPk(report_id);

                if (!report) {
                    return res.status(404).json({ error: "Report not found", });
                }

                // report must concern target user
                if (report.reported_user_id !== targetUserId) {
                    return res.status(400).json({ error: "Report does not belong to this reported user", });
                }
            }

            // Create warning
            const warning = await UserWarning.create({
                user_id: targetUserId,
                issued_by: adminId,
                report_id: report_id || null,
                reason,
                message,
                acknowledged: false,
                acknowledged_at: null,
            });

            // Notify warned user
            const notification = await Notification.create({
                user_id: targetUserId,
                type: "ACCOUNT_WARNING",
                report_id: report_id || null,
                chat_id: report?.chat_id || null,
                message_id: report?.message_id || null,
                body: "You received an account warning",
                is_read: false,
                is_mention: false,
            });

            const io = getIO();
            emitNewNotification(io, targetUserId, notification);

            await AdminAuditLog.create({
                admin_id: adminId,
                action: "WARNING_ISSUED",
                target_user_id: targetUserId,
                report_id: report_id || null,
                reason,
            });

            return res.status(201).json({ message: "Warning issued successfully", warning, });

        } catch (error) {
            return res.status(500).json({ error: error.message, });
        }
    }
);


// ============================================================
// POST /admin/users/:userId/suspend
// SYSTEM_ADMIN temporarily suspends a USER
router.post("/users/:userId/suspend",

    [
        param("userId")
            .trim()
            .matches(/^\+91[6-9]\d{9}$/)
            .withMessage("userId must be a valid Indian mobile number with +91 country code"),

        body("report_id")
            .optional({ nullable: true })
            .isInt({ min: 1 })
            .withMessage("report_id must be a positive integer"),

        body("reason")
            .trim()
            .notEmpty()
            .withMessage("reason is required")
            .bail()
            .isLength({ max: 1000 })
            .withMessage("reason must be 1000 characters or fewer"),

        body("days")
            .isInt({
                min: 1,
                max: 365,
            })
            .withMessage("days must be between 1 and 365"),

        validate,
    ],

    async (req, res) => {
        try {
            const targetUserId = req.params.userId;
            const adminId = req.user.phone_number;
            const { report_id, reason, days, } = req.body;

            // ========================================================
            // SAFETY: SYSTEM_ADMIN cannot suspend themselves
            if (targetUserId === adminId) {
                return res.status(400).json({ error: "SYSTEM_ADMIN cannot suspend themselves", });
            }

            // ========================================================
            // 1. Target user must exist
            const targetUser = await User.findByPk(targetUserId);

            if (!targetUser) {
                return res.status(404).json({ error: "User not found", });
            }

            // ========================================================
            // 2. SYSTEM_ADMIN cannot be suspended
            if (targetUser.system_role === "SYSTEM_ADMIN") {
                return res.status(400).json({ error: "SYSTEM_ADMIN cannot be suspended through this endpoint", });
            }

            // ========================================================
            // 3. Validate optional report
            let report = null;

            if (report_id) {
                report = await Report.findByPk(report_id);

                if (!report) {
                    return res.status(404).json({ error: "Report not found", });
                }

                if (report.reported_user_id !== targetUserId) {
                    return res.status(400).json({ error: "Report does not belong to this reported user", });
                }
            }


            // ========================================================
            // 4. Calculate suspension expiration
            const suspendedUntil = new Date(
                Date.now() +
                Number(days) *
                24 *
                60 *
                60 *
                1000
            );


            // ========================================================
            // 5. Update user moderation state
            targetUser.account_status = "SUSPENDED";
            targetUser.moderation_reason = reason;
            targetUser.moderated_by = adminId;
            targetUser.moderated_at = new Date();
            targetUser.suspended_until = suspendedUntil;

            await targetUser.save();


            await AdminAuditLog.create({
                admin_id: adminId,
                action: "USER_SUSPENDED",
                target_user_id: targetUserId,
                report_id: report_id || null,
                reason,
            });


            // ========================================================
            // 6. Notify suspended user
            const suspendNotif = await Notification.create({
                user_id: targetUserId,
                type: "ACCOUNT_SUSPENDED",
                report_id: report_id || null,
                chat_id: report?.chat_id || null,
                message_id: report?.message_id || null,
                body: `Your account has been suspended until ${suspendedUntil.toISOString()}`,
                is_read: false,
                is_mention: false,
            });

            const io = getIO();
            emitNewNotification(io, targetUserId, suspendNotif);


            // ========================================================
            // 7. Revoke all active refresh tokens
            await RefreshToken.update(
                {
                    revoked_at: new Date(),
                },
                {
                    where: {
                        user_id: targetUserId,
                        revoked_at: null,
                    },
                }
            );


            // ========================================================
            // 8. Disconnect all active Socket.IO connections
            io.in(
                `user:${targetUserId}`
            ).disconnectSockets(true);


            // ========================================================
            // 9. Response
            return res.status(200).json({
                message: "User suspended successfully",

                data: {
                    user_id: targetUser.phone_number,
                    account_status: targetUser.account_status,
                    moderation_reason: targetUser.moderation_reason,
                    moderated_by: targetUser.moderated_by,
                    moderated_at: targetUser.moderated_at,
                    suspended_until: targetUser.suspended_until,
                    report_id: report_id || null,
                },
            });

        } catch (error) {
            console.error("POST /admin/users/:userId/suspend error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);


// ============================================================
// POST /admin/users/:userId/ban
// SYSTEM_ADMIN permanently bans a USER
router.post("/users/:userId/ban",

    [
        param("userId")
            .trim()
            .matches(/^\+91[6-9]\d{9}$/)
            .withMessage("userId must be a valid Indian mobile number with +91 country code"),

        body("report_id")
            .optional({ nullable: true })
            .isInt({ min: 1 })
            .withMessage("report_id must be a positive integer"),

        body("reason")
            .trim()
            .notEmpty()
            .withMessage("reason is required")
            .bail()
            .isLength({ max: 1000 })
            .withMessage("reason must be 1000 characters or fewer"),

        validate,
    ],

    async (req, res) => {
        try {
            const targetUserId = req.params.userId;
            const adminId = req.user.phone_number;

            // ========================================================
            // SAFETY: SYSTEM_ADMIN cannot ban themselves
            if (targetUserId === adminId) {
                return res.status(400).json({ error: "SYSTEM_ADMIN cannot ban themselves", });
            }

            const { report_id, reason, } = req.body;

            // 1. Target user must exist
            const targetUser = await User.findByPk(targetUserId);

            if (!targetUser) {
                return res.status(404).json({ error: "User not found", });
            }

            // 2. SYSTEM_ADMIN cannot be banned
            if (targetUser.system_role === "SYSTEM_ADMIN") {
                return res.status(400).json({ error: "SYSTEM_ADMIN cannot be banned through this endpoint", });
            }

            // 3. Already banned
            if (targetUser.account_status === "BANNED") {
                return res.status(200).json({
                    message: "User is already banned",
                    data: {
                        user_id: targetUser.phone_number,
                        account_status: targetUser.account_status,
                    },
                });
            }

            // 4. Validate optional report
            let report = null;

            if (report_id) {
                report = await Report.findByPk(report_id);

                if (!report) {
                    return res.status(404).json({ error: "Report not found", });
                }

                if (report.reported_user_id !== targetUserId) {
                    return res.status(400).json({ error: "Report does not belong to this reported user", });
                }
            }


            // 5. Ban user
            targetUser.account_status = "BANNED";
            targetUser.moderation_reason = reason;
            targetUser.moderated_by = adminId;
            targetUser.moderated_at = new Date();
            targetUser.suspended_until = null;

            await targetUser.save();

            // 6. Revoke all active refresh tokens
            await RefreshToken.update(
                {
                    revoked_at: new Date(),
                },
                {
                    where: {
                        user_id: targetUserId,
                        revoked_at: null,
                    },
                }
            );

            await AdminAuditLog.create({
                admin_id: adminId,
                action: "USER_BANNED",
                target_user_id: targetUserId,
                report_id: report_id || null,
                reason,
            });


            // 7. Notify banned user
            const banNotif = await Notification.create({
                user_id: targetUserId,
                type: "ACCOUNT_BANNED",
                report_id: report_id || null,
                chat_id: report?.chat_id || null,
                message_id: report?.message_id || null,
                body: "Your account has been permanently banned.",
                is_read: false,
                is_mention: false,
            });

            const io = getIO();
            emitNewNotification(io, targetUserId, banNotif);


            // ========================================================
            // 8. Disconnect all active Socket.IO connections
            io.in(
                `user:${targetUserId}`
            ).disconnectSockets(true);

            // 9. Response
            return res.status(200).json({
                message: "User banned successfully",

                data: {
                    user_id: targetUser.phone_number,
                    account_status: targetUser.account_status,
                    moderation_reason: targetUser.moderation_reason,
                    moderated_by: targetUser.moderated_by,
                    moderated_at: targetUser.moderated_at,
                    suspended_until: targetUser.suspended_until,
                    report_id: report_id || null,
                },
            });

        } catch (error) {
            console.error("POST /admin/users/:userId/ban error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);


// ============================================================
// POST /admin/users/:userId/unban
// SYSTEM_ADMIN restores a SUSPENDED or BANNED user
router.post("/users/:userId/unban",

    [
        param("userId")
            .trim()
            .matches(/^\+91[6-9]\d{9}$/)
            .withMessage("userId must be a valid Indian mobile number with +91 country code"),

        validate,
    ],

    async (req, res) => {
        try {
            const targetUserId = req.params.userId;
            const adminId = req.user.phone_number;

            // ========================================================
            // 1. Target user must exist
            const targetUser = await User.findByPk(
                targetUserId
            );

            if (!targetUser) {
                return res.status(404).json({ error: "User not found", });
            }


            // ========================================================
            // 2. Do not modify another SYSTEM_ADMIN
            if (targetUser.system_role === "SYSTEM_ADMIN") {
                return res.status(400).json({
                    error: "SYSTEM_ADMIN cannot be restored through this endpoint",
                });
            }


            // ========================================================
            // 3. User must currently be suspended or banned
            if (targetUser.account_status === "ACTIVE") {
                return res.status(200).json({
                    message: "User account is already active",

                    data: {
                        user_id: targetUser.phone_number,
                        account_status: targetUser.account_status,
                    },
                });
            }


            // ========================================================
            // 4. Remember previous moderation status
            const previousStatus = targetUser.account_status;


            // ========================================================
            // 5. Restore account
            targetUser.account_status = "ACTIVE";
            targetUser.moderation_reason = null;
            targetUser.moderated_by = null;
            targetUser.moderated_at = null;
            targetUser.suspended_until = null;

            await targetUser.save();

            await AdminAuditLog.create({
                admin_id: adminId,
                action: "USER_RESTORED",
                target_user_id: targetUserId,
                report_id: null,
                reason: `Restored from ${previousStatus}`,
            });


            // ========================================================
            // 6. Notify restored user
            await Notification.create({
                user_id: targetUserId,
                type: "ACCOUNT_RESTORED",
                body: "Your account access has been restored.",
                is_read: false,
                is_mention: false,
            });


            // ========================================================
            // 7. Response
            return res.status(200).json({
                message: "User account restored successfully",

                data: {
                    user_id: targetUser.phone_number,
                    previous_status: previousStatus,
                    account_status: targetUser.account_status,
                    moderation_reason: targetUser.moderation_reason,
                    moderated_by: targetUser.moderated_by,
                    moderated_at: targetUser.moderated_at,
                    suspended_until: targetUser.suspended_until,
                },
            });

        } catch (error) {
            console.error("POST /admin/users/:userId/unban error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);

module.exports = router;