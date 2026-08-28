const nodemailer = require("nodemailer");


// ============================================================
// MAIL CONFIGURATION
const transporter = nodemailer.createTransport({
    service: "gmail",

    auth: {
        user: process.env.MAIL_USER,
        pass: process.env.MAIL_APP_PASSWORD,
    },
});


async function verifyMailConnection() {

    await transporter.verify();
    console.log("✅ Mail server connection verified");
}


// ============================================================
// PASSWORD RESET
// Keep password reset link-based
async function sendPasswordResetEmail(toEmail, resetLink) {
    const subject = "Reset your Baat-Cheet password";

    const text = ` Baat-Cheet Password Reset
We received a request to reset your password.
Open the link below to reset your password: ${resetLink}

This password reset link expires in 30 minutes.
If you did not request a password reset,
you can safely ignore this email. `.trim();


    await transporter.sendMail({
        from: process.env.MAIL_FROM,
        to: toEmail,
        subject,
        text,
    });
}


// ============================================================
// EMAIL VERIFICATION
// OTP-based email verification
async function sendEmailVerificationEmail(toEmail, otp) {
    const subject = "Verify your Baat-Cheet email";

    const text = ` Baat-Cheet Verify your email 
    address Your verification code is: ${otp}

    This code expires in 1 minute. If you did not create this account, 
    you can ignore this email. `.trim();


    await transporter.sendMail({
        from: process.env.MAIL_FROM,
        to: toEmail,
        subject,
        text,
    });
}

// EXPORT
module.exports = { sendPasswordResetEmail, sendEmailVerificationEmail, verifyMailConnection, };