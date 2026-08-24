const { body, param, query, } = require("express-validator");


// ============================================================
// PHONE NUMBER
const phoneNumber = (field = "phone_number") =>
    body(field)
        .trim()
        .matches(/^\+91[6-9]\d{9}$/)
        .withMessage(
            `${field} must be a valid Indian mobile number with +91 country code`
        );


// ============================================================
// EMAIL
const email = ( field = "email" ) =>
    body(field)
        .optional({
            nullable: true,
            checkFalsy: true,
        })
        .trim()
        .isEmail()
        .withMessage(
            `${field} must be a valid email`
        )
        .normalizeEmail();



// ============================================================
// REQUIRED EMAIL
const requiredEmail = (field = "email") =>
    body(field)
        .trim()
        .notEmpty()
        .withMessage(
            `${field} is required`
        )
        .bail()
        .isEmail()
        .withMessage(
            `${field} must be a valid email`
        )
        .normalizeEmail();


// ============================================================
// DISPLAY NAME
const displayName = ( field = "display_name" ) =>
    body(field)
        .trim()
        .isLength({
            min: 1,
            max: 100,
        })
        .withMessage(
            `${field} is required and must be 1-100 characters`
        );


// ============================================================
// PASSWORD
const password = ( field = "password" ) =>
    body(field)
        .isLength({
            min: 8,
            max: 128,
        })
        .withMessage(
            `${field} must be 8-128 characters`
        );


// ============================================================
// MESSAGE CONTENT
const messageContent = ( field = "content" ) =>
    body(field)
        .trim()
        .isLength({
            min: 1,
            max: 10000,
        })
        .withMessage(
            `${field} is required and must be under 10000 characters`
        );


// ============================================================
// CHAT ID IN BODY
const chatIdBody = ( field = "chat_id" ) =>
    body(field)
        .isInt({
            min: 1,
        })
        .withMessage(
            `${field} must be a positive integer`
        );


// ============================================================
// NUMERIC ID IN PARAMS
const idParam = ( field = "id" ) =>
    param(field)
        .isInt({
            min: 1,
        })
        .withMessage(
            `${field} must be a positive integer`
        );


// ============================================================
// USER ID / PHONE IN BODY
const userIdBody = (field = "user_id") =>
    body(field)
        .trim()
        .matches(/^\+91[6-9]\d{9}$/)
        .withMessage(
            `${field} must be a valid Indian mobile number with +91 country code`
        );


// ============================================================
// PAGINATION QUERY
const paginationQuery = () => [

    query("limit")
        .optional()
        .isInt({
            min: 1,
            max: 100,
        })
        .withMessage(
            "limit must be between 1 and 100"
        ),

    query("offset")
        .optional()
        .isInt({
            min: 0,
        })
        .withMessage(
            "offset must be 0 or greater"
        ),
];


module.exports = {
    phoneNumber,
    email,
    requiredEmail,
    displayName,
    password,
    messageContent,
    chatIdBody,
    idParam,
    userIdBody,
    paginationQuery,
};