const express = require("express");
const router = express.Router();

const authN = require("../middleware/authN");

const { Call, User, Chat, Sequelize, } = require("../db/db");
const { Op } = Sequelize;


// ============================================================
// ALLOWED FILTER VALUES
const CALL_TYPES = [ "AUDIO", "VIDEO", ];

const CALL_STATUSES = [ "RINGING", "ACCEPTED", "REJECTED", "MISSED", "ENDED", ];


// ============================================================
// Get call history for logged-in user.

// GET /api/calls
// GET /api/calls?type=AUDIO
// GET /api/calls?status=MISSED
// GET /api/calls?type=VIDEO&status=ENDED
// GET /api/calls?limit=10&offset=0
// ============================================================

router.get("/", authN, async (req, res) => {
    try {
        const me = req.user.phone_number;

        const { type, status, limit, offset, } = req.query;

        // ----------------------------------------------------
        // Validate type

        if ( type && !CALL_TYPES.includes(type) ) {
            return res.status(400).json({ error: 'Invalid type. Allowed values: AUDIO, VIDEO', });
        }

        // ----------------------------------------------------
        // Validate status

        if ( status && !CALL_STATUSES.includes(status) ) {
            return res.status(400).json({ error: "Invalid status. Allowed values: RINGING, ACCEPTED, REJECTED, MISSED, ENDED", });
        }

        // ----------------------------------------------------
        // Pagination

        let parsedLimit = 20;
        let parsedOffset = 0;

        if (limit !== undefined) {
            parsedLimit = Number(limit);

            if ( !Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100 ) {
                return res.status(400).json({ error: "limit must be an integer between 1 and 100", });
            }
        }


        if (offset !== undefined) {
            parsedOffset = Number(offset);

            if ( !Number.isInteger(parsedOffset) || parsedOffset < 0 ) {
                return res.status(400).json({ error: "offset must be a non-negative integer", });
            }
        }

        // ----------------------------------------------------
        // Build query

        const where = {
            [Op.or]: [
                { caller_id: me, },
                { receiver_id: me, },
            ],
        };


        if (type) {
            where.type = type;
        }

        if (status) {
            where.status = status;
        }

        // ----------------------------------------------------
        // Find calls

        const result = await Call.findAndCountAll({
                where,
                include: [
                    {
                        model: User,
                        as: "caller",
                        attributes: [ "phone_number", "display_name", "avatar_url", ],
                    },
                    {
                        model: User,
                        as: "receiver",
                        attributes: [ "phone_number", "display_name", "avatar_url", ],
                    },
                    {
                        model: Chat,
                        as: "chat",
                        attributes: [ "id", "chat_type", ],
                        required: false,
                    },
                ],

                order: [
                    [ "started_at", "DESC", ],
                ],
                limit: parsedLimit,
                offset: parsedOffset,
                distinct: true,
            });


        return res.status(200).json({
            total: result.count,
            limit: parsedLimit,
            offset: parsedOffset,
            data: result.rows,
        });

    } catch (err) {
        console.error( "GET /api/calls error:", err );
        return res.status(500).json({ error: "Failed to get call history", });
    }
});


// ============================================================
// GET /api/calls/:id   Get one call.
// Only the caller or receiver may access it.

router.get("/:id", authN, async (req, res) => {
    try {
        const me = req.user.phone_number;
        const callId = Number(req.params.id);

        // ----------------------------------------------------
        // Validate ID

        if ( !Number.isInteger(callId) || callId < 1 ) {
            return res.status(400).json({ error: "Invalid call ID", });
        }

        // ----------------------------------------------------
        // Find call

        const call = await Call.findByPk(callId, {
                include: [
                    {
                        model: User,
                        as: "caller",
                        attributes: [ "phone_number", "display_name", "avatar_url", ],
                    },
                    {
                        model: User,
                        as: "receiver",
                        attributes: [ "phone_number", "display_name", "avatar_url", ],
                    },
                    {
                        model: Chat,
                        as: "chat",
                        attributes: [ "id", "chat_type", ],
                        required: false,
                    },
                ],
            });


        if (!call) {
            return res.status(404).json({ error: "Call not found", });
        }


        // ----------------------------------------------------
        // Authorization
        // Only call participants may see it.

        const isParticipant = call.caller_id === me || call.receiver_id === me;

        if (!isParticipant) {
            return res.status(403).json({ error: "You are not a participant of this call", });
        }

        return res.status(200).json({ data: call, });

    } catch (err) {
        console.error( "GET /api/calls/:id error:", err );
        return res.status(500).json({ error: "Failed to get call details", });
    }
});


module.exports = router;