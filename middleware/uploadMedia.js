const multer = require("multer");
const path = require("path");

const storage = multer.memoryStorage();

const ALLOWED_MIME_PREFIXES = [
    "image/",
    "video/",
    "audio/",
];

const ALLOWED_EXACT_MIMES = [
    "application/pdf",
];

const ALLOWED_EXTENSIONS = [
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".webp",

    ".mp4",
    ".mov",
    ".webm",

    ".mp3",
    ".wav",
    ".ogg",
    ".m4a",

    ".pdf",
];

const uploadMedia = multer({
    storage,

    limits: {
        fileSize: 50 * 1024 * 1024, // 50 MB
    },

    fileFilter: (req, file, cb) => {

        const mimetype = (file.mimetype || "").toLowerCase();

        const extension =
            path
                .extname(file.originalname)
                .toLowerCase();

        const validMime = ALLOWED_MIME_PREFIXES.some(
                (prefix) =>
                    mimetype.startsWith(prefix)
            ) ||
            ALLOWED_EXACT_MIMES.includes(
                mimetype
            );

        // Postman/other clients may send a valid file as
        // application/octet-stream.
        // In that case use our strict extension whitelist.
        const validOctetStream =  mimetype === "application/octet-stream" &&
            ALLOWED_EXTENSIONS.includes(
                extension
            );

        if ( !validMime && !validOctetStream ) {
            return cb(
                new Error( "Only images, videos, audio, or PDF files are allowed" )
            );
        }

        cb(null, true);
    },
});

module.exports = uploadMedia;