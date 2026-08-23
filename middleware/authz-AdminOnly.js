const authZAdminOnly = (req, res, next) => {

  const role = req.user?.system_role;

  if (role === "SYSTEM_ADMIN") {
    return next();
  }

  return res.status(403).json({ message: "Forbidden — admin only", });
};

module.exports = authZAdminOnly;