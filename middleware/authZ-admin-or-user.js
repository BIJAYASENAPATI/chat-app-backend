const authZAdminOrStudent = (req, res, next) => {
  const role = req.user?.role;
  if (role === "admin" || role === "user") {
    return next();
  }
  return res.status(403).json({ message: "Forbidden" });
};

module.exports = authZAdminOrStudent;