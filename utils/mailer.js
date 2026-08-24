//  Password Reset
async function sendPasswordResetEmail(
    toEmail,
    resetLink
) {
    console.log( `\n📧 [DEV] Password reset link for ${toEmail}:\n${resetLink}\n` );
}


// Email Verification
async function sendEmailVerificationEmail(
    toEmail,
    verificationLink
) {
    console.log( `\n📧 [DEV] Email verification link for ${toEmail}:\n${verificationLink}\n` );
}


module.exports = { sendPasswordResetEmail, sendEmailVerificationEmail, };