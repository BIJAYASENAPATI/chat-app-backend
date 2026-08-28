const crypto = require("crypto");


// ============================================================
// GENERATE SECURE 6-DIGIT OTP
// Returns a STRING so leading zeros are preserved.
// Example: "004821"

const generateOtp = () => {
    const number = crypto.randomInt(0, 1000000);

    return number
        .toString()
        .padStart(6, "0");
};


// ============================================================
// HASH OTP USING SHA-256:- Never store the plain OTP in the database.

const hashOtp = (otp) => {
    return crypto
        .createHash("sha256")
        .update(String(otp))
        .digest("hex");
};


// ============================================================
// OTP EXPIRY:- OTP remains valid for 60 seconds.

const getOtpExpiry = () => {
    return new Date( Date.now() + 60 * 1000 );
};


// EXPORT
module.exports = { generateOtp, hashOtp, getOtpExpiry, };