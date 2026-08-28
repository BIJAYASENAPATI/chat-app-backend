const rateLimit = require("express-rate-limit");


// ============================================================
// PHASE 25.3 — GENERAL API RATE LIMIT
// 1000 requests per 15 minutes per client IP.

const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests. Please try again later.", },
});


// ============================================================
// STRICT RATE LIMIT
// For: signup login friend requests
// 100 requests / 15 minutes.

const strictLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many attempts. Please try again later.", },
});


const verifyEmailOtpLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,

    message: { error: "Too many OTP verification requests. Please try again later.", },
});


const resendEmailOtpLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,

    message: { error: "Too many OTP resend requests. Please try again later.", },
});


module.exports = { generalLimiter, strictLimiter, verifyEmailOtpLimiter, resendEmailOtpLimiter, };