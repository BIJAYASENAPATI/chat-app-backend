const express = require("express");
const router = express.Router();

const { param } = require("express-validator");
const { UserWarning, } = require("../db/db");

const authN = require("../middleware/authN");
const validate = require("../middleware/validate");


router.use(authN);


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
            // 3. Already acknowledged
            // Idempotent behavior

            if (warning.acknowledged === true) {
                return res.status(200).json({ message: "Warning already acknowledged", warning, });
            }

            // ========================================================
            // 4. Acknowledge warning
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