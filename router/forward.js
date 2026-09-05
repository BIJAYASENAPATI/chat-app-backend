const express = require("express");
const router = express.Router();
const { Message, ChatParticipant } = require("../db/db");
const authN = require("../middleware/authN");

router.use(authN);

// POST /forward → { message_id, chat_id } copies an existing message into another conversation
router.post("/", async (req, res) => {
    try {
        const me = req.user.phone_number;
        const { message_id, chat_id } = req.body;

        if (!message_id || !chat_id) {
            return res.status(400).json({ error: "message_id and chat_id are required" });
        }

        const original = await Message.findByPk(message_id);
        if (!original) return res.status(404).json({ error: "Message not found" });

        // must belong to the chat the original message lives in, to read it
        const canRead = await ChatParticipant.findOne({
            where: { chat_id: original.chat_id, user_id: me },
        });
        if (!canRead) {
            return res.status(403).json({ error: "You are not part of the original conversation" });
        }

        // must also belong to the destination chat, to send into it
        const canSend = await ChatParticipant.findOne({ where: { chat_id, user_id: me } });
        if (!canSend) {
            return res.status(403).json({ error: "You are not part of the destination conversation" });
        }

        if (original.deleted_for_everyone) {
            return res.status(400).json({ error: "Cannot forward a deleted message" });
        }

        if (original.type === "SYSTEM") {
            return res.status(400).json({ error: "System messages cannot be forwarded" });
        }

        const forwarded = await Message.create({
            chat_id,
            sender_id: me,
            type: original.type,
            content: original.content,
            status: "SENT",
            reply_to_id: null, // forwarded copies don't carry the original chat's reply thread
            is_forwarded: true,
            forwarded_from_id: original.id,
        });

        res.status(201).json({ message: "Message forwarded", data: forwarded });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

module.exports = router;