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

// POST /upload/profile or /upload/avatar → multipart/form-data, field name "image" or "avatar"
const avatarUpload = upload.fields([{ name: "image", maxCount: 1 }, { name: "avatar", maxCount: 1 }]);

router.post(["/profile", "/avatar"], avatarUpload, async (req, res) => {
  try {
    const file = req.file || req.files?.image?.[0] || req.files?.avatar?.[0];
    if (!file) {
      return res.status(400).json({ error: "No image file provided (field name must be 'image' or 'avatar')" });
    }

    const result = await uploadBufferToCloudinary(file.buffer, "chat-app/profile-pics");

    const user = await User.findByPk(req.user.phone_number);
    if (!user) return res.status(404).json({ error: "User not found" });

    user.avatar_url = result.secure_url;
    await user.save();

    try {
      const { getIO } = require("../socket");
      const io = getIO();
      io.emit("userUpdated", {
        userId: user.phone_number,
        phone_number: user.phone_number,
        display_name: user.display_name,
        avatar_url: user.avatar_url,
        status_bio: user.status_bio,
        user: user.toJSON ? user.toJSON() : user,
      });
    } catch (sErr) {
      console.warn("Socket emit error on avatar upload:", sErr.message);
    }

    res.status(200).json({ message: "Profile image uploaded", avatar_url: user.avatar_url, user });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/upload/group-icon
// multipart/form-data
// field: icon
router.post("/group-icon", upload.single("icon"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No group icon provided" });
    }

    const result = await uploadBufferToCloudinary(
      req.file.buffer,
      "chat-app/group-icons"
    );

    return res.status(200).json({
      message: "Group icon uploaded",
      url: result.secure_url,
    });

  } catch (error) {
    console.error("Group icon upload error:", error);
    return res.status(500).json({
      error: "Unable to upload group icon",
    });
  }
});

module.exports = router;