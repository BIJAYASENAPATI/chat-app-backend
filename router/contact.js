const express = require("express");
const router = express.Router();
const db = require("../db/db");
const { SavedContact } = db;
const authN = require("../middleware/authN");

router.use(authN);

/**
 * GET /api/contacts
 * Returns all saved contact aliases for the authenticated user.
 */
router.get("/", async (req, res) => {
  try {
    const userPhone = req.user.phone_number;
    const contacts = await SavedContact.findAll({
      where: { user_phone: userPhone },
      attributes: ["contact_phone", "saved_name", "updatedAt"],
    });

    const contactMap = {};
    contacts.forEach((c) => {
      contactMap[c.contact_phone] = c.saved_name;
    });

    return res.json({
      success: true,
      contacts,
      contactMap,
    });
  } catch (error) {
    console.error("Error fetching saved contacts:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch saved contacts.",
    });
  }
});

/**
 * POST /api/contacts
 * Create or update a custom contact name for a target user.
 * Body: { contact_phone, saved_name }
 */
router.post("/", async (req, res) => {
  try {
    const userPhone = req.user.phone_number;
    const { contact_phone, saved_name } = req.body;

    if (!contact_phone || typeof contact_phone !== "string") {
      return res.status(400).json({
        success: false,
        message: "Target contact phone number is required.",
      });
    }

    const trimmedName = typeof saved_name === "string" ? saved_name.trim() : "";
    if (!trimmedName) {
      // If empty name, remove saved contact
      await SavedContact.destroy({
        where: { user_phone: userPhone, contact_phone: contact_phone.trim() },
      });

      return res.json({
        success: true,
        message: "Saved contact name cleared.",
        savedContact: null,
      });
    }

    const [savedContact, created] = await SavedContact.findOrCreate({
      where: {
        user_phone: userPhone,
        contact_phone: contact_phone.trim(),
      },
      defaults: {
        saved_name: trimmedName,
      },
    });

    if (!created) {
      savedContact.saved_name = trimmedName;
      await savedContact.save();
    }

    return res.json({
      success: true,
      message: created
        ? "Contact name saved successfully."
        : "Contact name updated successfully.",
      savedContact,
    });
  } catch (error) {
    console.error("Error saving contact name:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to save contact name.",
    });
  }
});

/**
 * DELETE /api/contacts/:contact_phone
 * Remove custom contact name alias.
 */
router.delete("/:contact_phone", async (req, res) => {
  try {
    const userPhone = req.user.phone_number;
    const targetPhone = decodeURIComponent(req.params.contact_phone);

    await SavedContact.destroy({
      where: {
        user_phone: userPhone,
        contact_phone: targetPhone,
      },
    });

    return res.json({
      success: true,
      message: "Saved contact name deleted.",
    });
  } catch (error) {
    console.error("Error deleting saved contact:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to delete saved contact.",
    });
  }
});

module.exports = router;
