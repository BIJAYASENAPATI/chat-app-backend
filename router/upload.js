const express = require("express");
const router = express.Router();
const { PassThrough } = require("stream");

const { User } = require("../db/db");
const authN = require("../middleware/authN");
const upload = require("../middleware/upload");
const cloudinary = require("../config/cloudinary");

router.use(authN);

function uploadBufferToCloudinary(buffer, folder) {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      { folder, resource_type: "image" },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );

    const bufferStream = new PassThrough();
    bufferStream.end(buffer);
    bufferStream.pipe(uploadStream);
  });
}

// POST /upload/profile → multipart/form-data, field name "image"
router.post("/profile", upload.single("image"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No image file provided (field name must be 'image')" });
    }

    const result = await uploadBufferToCloudinary(req.file.buffer, "chat-app/profile-pics");

    const user = await User.findByPk(req.user.phone_number);
    if (!user) return res.status(404).json({ error: "User not found" });

    user.avatar_url = result.secure_url;
    await user.save();

    res.status(200).json({ message: "Profile image uploaded", avatar_url: user.avatar_url });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;