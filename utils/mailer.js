async function sendPasswordResetEmail(
    toEmail,
    resetLink
) {
    console.log(
        `\n📧 [DEV] Password reset link for ${toEmail}:\n${resetLink}\n`
    );
}

module.exports = {
    sendPasswordResetEmail,
};