const authZAdminOnly = (req, res, next) => {
  const role = req.user?.role;
  if (role === "admin") {
    return next();
  }
  return res.status(403).json({ message: "Forbidden — admin only" });
};

module.exports = authZAdminOnly;