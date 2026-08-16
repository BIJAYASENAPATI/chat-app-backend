const multer = require("multer");

const storage = multer.memoryStorage();

const ALLOWED_MIME_PREFIXES = [
    "image/",
    "video/",
    "audio/",
];

const ALLOWED_EXACT_MIMES = ["application/pdf",];

const uploadMedia = multer({ storage,

    limits: {
        fileSize: 50 * 1024 * 1024, // 50 MB
    },

    fileFilter: (req, file, cb) => {
        const allowed =
            ALLOWED_MIME_PREFIXES.some((prefix) =>
                file.mimetype.startsWith(prefix)
            ) || ALLOWED_EXACT_MIMES.includes(file.mimetype);

        if (!allowed) {
            return cb(
                new Error( "Only images, videos, audio, or PDF files are allowed" )
            );
        }

        cb(null, true);
    },
});

module.exports = uploadMedia;