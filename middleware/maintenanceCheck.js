const maintenanceCheck = (req, res, next) => {
  if (global.systemSettings?.maintenance_mode) {
    if (req.user && req.user.system_role !== "SYSTEM_ADMIN") {
      return res.status(503).json({
        error: "MAINTENANCE_MODE",
        message: "System is currently under maintenance. Only administrators can access at this time. Please try again later.",
      });
    }
  }
  next();
};

module.exports = maintenanceCheck;
