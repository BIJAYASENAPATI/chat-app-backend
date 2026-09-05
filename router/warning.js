const express = require("express");
const router = express.Router();

const { param } = require("express-validator");
const { UserWarning, Notification } = require("../db/db");

const authN = require("../middleware/authN");
const validate = require("../middleware/validate");


router.use(authN);


// ============================================================
// GET /warnings
// Get warnings for the authenticated user
router.get("/", async (req, res) => {
    try {
        const userId = req.user.phone_number;

        const {
            acknowledged,
            limit = 50,
            offset = 0,
        } = req.query;

        const parsedLimit = Math.min(
            Math.max(
                Number.parseInt(limit, 10) || 50,
                1
            ),
            100
        );

        const parsedOffset = Math.max(
            Number.parseInt(offset, 10) || 0,
            0
        );

        const where = {
            user_id: userId,
        };

        if (acknowledged !== undefined) {
            if (
                acknowledged !== "true" &&
                acknowledged !== "false"
            ) {
                return res.status(400).json({
                    error: "acknowledged must be true or false",
                });
            }

            where.acknowledged = acknowledged === "true";
        }

        const warnings = await UserWarning.findAll({
            where,
            order: [["created_at", "DESC"]],
            limit: parsedLimit,
            offset: parsedOffset,
        });

        // Automatically mark warning-related notifications as read when user views warnings
        try {
            await Notification.update(
                { is_read: true },
                {
                    where: {
                        user_id: userId,
                        type: ["ACCOUNT_WARNING", "ACCOUNT_SUSPENDED", "ACCOUNT_BANNED", "ACCOUNT_RESTORED"],
                        is_read: false,
                    },
                }
            );
        } catch (nErr) {
            console.error("Failed to auto mark warning notifications as read:", nErr.message);
        }

        return res.status(200).json(warnings);
    } catch (error) {
        console.error("Get warnings error:", error);
        return res.status(500).json({
            error: "Failed to fetch warnings",
        });
    }
});


// ============================================================
// PATCH /warnings/:id/acknowledge
// Logged-in user can acknowledge ONLY their own warning
router.patch("/:id/acknowledge",
    [
        param("id")
            .isInt({ min: 1 })
            .withMessage("id must be a positive integer"),

        validate,
    ],

    async (req, res) => {
        try {
            const warningId = req.params.id;
            const userId = req.user.phone_number;


            // ========================================================
            // 1. Warning must exist

            const warning = await UserWarning.findByPk(
                warningId
            );

            if (!warning) {
                return res.status(404).json({ error: "Warning not found", });
            }

            // ========================================================
            // 2. User can acknowledge only their own warning

            if (warning.user_id !== userId) {
                return res.status(403).json({ error: "This warning does not belong to you", });
            }


            // ========================================================
            // 3. Mark warning notifications as read
            try {
                await Notification.update(
                    { is_read: true },
                    {
                        where: {
                            user_id: userId,
                            type: ["ACCOUNT_WARNING", "ACCOUNT_SUSPENDED", "ACCOUNT_BANNED", "ACCOUNT_RESTORED"],
                            is_read: false,
                        },
                    }
                );
            } catch (nErr) {
                console.error("Failed to mark warning notifications as read on acknowledge:", nErr.message);
            }

            // ========================================================
            // 4. Already acknowledged
            if (warning.acknowledged === true) {
                return res.status(200).json({ message: "Warning already acknowledged", warning, });
            }

            // ========================================================
            // 5. Acknowledge warning
            warning.acknowledged = true;
            warning.acknowledged_at = new Date();
            await warning.save();
            return res.status(200).json({ message: "Warning acknowledged", warning, });

        } catch (error) {
            console.error("PATCH /warnings/:id/acknowledge error:", error);
            return res.status(500).json({ error: error.message, });
        }
    }
);


module.exports = router;