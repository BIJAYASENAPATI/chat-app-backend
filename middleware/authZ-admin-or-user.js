const authZAdminOrUser = (req, res, next) => {

  const role = req.user?.system_role;

  if (role === "SYSTEM_ADMIN" || role === "USER") {
    return next();
  }

  return res.status(403).json({ message: "Forbidden", });
};

module.exports = authZAdminOrUser;