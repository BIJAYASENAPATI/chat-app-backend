const requiredEnvVariables = [
    "JWT_SECRET",
    "MAIL_USER",
    "MAIL_APP_PASSWORD",
    "MAIL_FROM",
];


function validateEnv() {

    const missingVariables = requiredEnvVariables.filter(
        (name) => !process.env[name] || !process.env[name].trim()
    );


    if (missingVariables.length > 0) {
        throw new Error(
            `Missing required environment variables: ${missingVariables.join(", ")}`
        );
    }

    console.log("✅ Environment configuration validated");
}


module.exports = validateEnv;