const multer = require("multer");

// Memory storage: file stays in a buffer (req.file.buffer), never touches disk.
// We stream that buffer straight to Cloudinary in router/upload.js.
const storage = multer.memoryStorage();

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error("Only jpeg, png, webp, or gif images are allowed"));
    }
    cb(null, true);
  },
});

module.exports = upload;