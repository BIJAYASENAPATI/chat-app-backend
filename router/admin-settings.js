const express = require("express");
const router = express.Router();
const { SystemSetting } = require("../db/db");
const authN = require("../middleware/authN");
const { getIO } = require("../socket");

// In-memory cache for ultra-fast middleware checks
const DEFAULT_SETTINGS = {
  maintenance_mode: false,
  allow_registration: true,
  max_attachment_mb: 25,
  auto_flag_threshold: 3,
  otp_cooldown_seconds: 60,
  email_alerts: true,
  report_alerts: true,
};

global.systemSettings = { ...DEFAULT_SETTINGS };

// Load settings from DB on startup
async function initSystemSettings() {
  try {
    const settings = await SystemSetting.findAll();
    settings.forEach((s) => {
      let val;
      try {
        val = JSON.parse(s.value);
      } catch (e) {
        val = s.value;
      }
      global.systemSettings[s.key] = val;
    });
    console.log("⚙️ System settings initialized:", global.systemSettings);
  } catch (err) {
    console.error("⚠️ Failed to load system settings from DB:", err.message);
  }
}

initSystemSettings();

// ============================================================
// PUBLIC ROUTE: GET /api/system/status
// Returns public status (maintenance_mode, allow_registration)
// ============================================================
router.get("/system/status", (req, res) => {
  return res.status(200).json({
    maintenance_mode: Boolean(global.systemSettings.maintenance_mode),
    allow_registration: Boolean(global.systemSettings.allow_registration),
  });
});

// Admin-only middleware for the remaining settings endpoints
const requireAdmin = (req, res, next) => {
  if (req.user?.system_role !== "SYSTEM_ADMIN") {
    return res.status(403).json({ error: "SYSTEM_ADMIN access required" });
  }
  next();
};

// ============================================================
// ADMIN ROUTE: GET /api/admin/settings or /admin/settings
// ============================================================
router.get(["/admin/settings", "/system/admin/settings"], authN, requireAdmin, async (req, res) => {
  try {
    return res.status(200).json({
      data: global.systemSettings,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ============================================================
// ADMIN ROUTE: PUT /api/admin/settings or /admin/settings
// Update system settings and trigger real-time maintenance alerts
// ============================================================
router.put(["/admin/settings", "/system/admin/settings"], authN, requireAdmin, async (req, res) => {
  try {
    const newSettings = req.body;
    const previousMaintenance = Boolean(global.systemSettings.maintenance_mode);

    for (const [key, val] of Object.entries(newSettings)) {
      global.systemSettings[key] = val;
      await SystemSetting.upsert({
        key,
        value: JSON.stringify(val),
      });
    }

    const currentMaintenance = Boolean(global.systemSettings.maintenance_mode);

    // If Maintenance Mode status changed, trigger Socket.IO notification
    if (previousMaintenance !== currentMaintenance) {
      try {
        const io = getIO();
        if (io) {
          io.emit("maintenanceModeAlert", {
            maintenance_mode: currentMaintenance,
            message: currentMaintenance
              ? "System Maintenance Mode Enabled. Access restricted to administrators."
              : "System Maintenance Mode Completed. Normal operations restored.",
          });
        }
      } catch (socketErr) {
        console.error("Socket notification error on maintenance toggle:", socketErr.message);
      }
    }

    return res.status(200).json({
      message: "System settings updated successfully",
      data: global.systemSettings,
    });
  } catch (err) {
    console.error("PUT /admin/settings error:", err);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
