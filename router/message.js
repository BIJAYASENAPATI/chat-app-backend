const express = require("express");
const router = express.Router();

const { PassThrough } = require("stream");
const path = require("path");
const { Chat, Message, MessageReaction, User, ChatParticipant, Notification, BlockedUser, Sequelize, } = require("../db/db");
const { Op } = Sequelize;

const authN = require("../middleware/authN");
const uploadMedia = require("../middleware/uploadMedia");
const cloudinary = require("../config/cloudinary");

const { body, query, param } = require("express-validator");
const validate = require("../middleware/validate");
const validators = require("../middleware/validators");


// All routes below require a valid token
router.use(authN);


// Helper: check whether user belongs to chat
async function isParticipant(chatId, userId) {
  const membership = await ChatParticipant.findOne({
    where: { chat_id: chatId, user_id: userId, },
  });

  return !!membership;
}


// Helper:
// Check whether a DIRECT chat is blocked.
//
// GROUP chats return false because blocking does not affect
// shared GROUP chats.
async function isDirectChatBlocked(chatId, userId) {
  const chat = await Chat.findByPk(chatId, {
    include: [
      {
        model: User, as: "participants", attributes: ["phone_number"],
      },
    ],
  });

  if (!chat) {
    return false;
  }

  // GROUP chats are unaffected by blocking
  if (chat.chat_type !== "DIRECT") {
    return false;
  }

  const participantIds = chat.participants.map((participant) => participant.phone_number);

  // Find the other person
  const otherUser = participantIds.find((id) => id !== userId);

  // No other user means self-chat
  if (!otherUser) {
    return false;
  }

  // Check block in either direction
  const block = await BlockedUser.findOne({
    where: {
      [Op.or]: [
        { blocker: userId, blocked: otherUser, },
        { blocker: otherUser, blocked: userId, },
      ],
    },
  });

  return !!block;
}


// Helper: create notifications for offline users
// User.is_online is used as the REST source of truth.

async function createOfflineNotifications({
  chatId,
  messageId,
  senderId,
  senderName,
  mentions = [],
}) {
  const otherParticipants = await ChatParticipant.findAll({
    where: {
      chat_id: chatId,
      user_id: { [Op.ne]: senderId, },
    },

    include: [
      {
        model: User,
        attributes: ["phone_number", "display_name", "is_online",],
      },
    ],
  });

  const now = new Date();

  // Only offline users
  const offlineParticipants = otherParticipants.filter(
    (participant) => participant.User && participant.User.is_online === false
  );

  if (offlineParticipants.length === 0) {
    return;
  }

  const notifyList = offlineParticipants.filter((participant) => {
    const isMentioned = Array.isArray(mentions) && mentions.includes(participant.user_id);

    const isMuted = participant.is_muted === true &&
      (
        participant.mute_until === null || new Date(participant.mute_until) > now
      );

    // Mention overrides mute
    if (isMentioned) {
      return true;
    }

    // Normal message + muted = no notification
    if (isMuted) {
      return false;
    }

    return true;
  });

  if (notifyList.length === 0) {
    return;
  }

  await Notification.bulkCreate(
    notifyList.map((participant) => {
      const isMentioned = Array.isArray(mentions) && mentions.includes(participant.user_id);

      return {
        user_id: participant.user_id,
        type: "NEW_MESSAGE",
        chat_id: chatId,
        message_id: messageId,

        body: isMentioned
          ? `${senderName || senderId} mentioned you`
          : `New message from ${senderName || senderId}`,

        is_read: false,
        is_mention: isMentioned,
      };
    })
  );
}


// Cloudinary upload helper
function uploadBufferToCloudinary(buffer, folder, mimetype) {
  return new Promise((resolve, reject) => {
    const resourceType = mimetype === "application/pdf" ? "raw" : "auto";

    const uploadStream = cloudinary.uploader.upload_stream(
      { folder, resource_type: resourceType, },
      (error, result) => {
        if (error) return reject(error);

        resolve(result);
      }
    );

    const bufferStream = new PassThrough();
    bufferStream.end(buffer);
    bufferStream.pipe(uploadStream);
  });
}


// Determine message type from MIME
// If the client sends application/octet-stream,
// fall back to the validated file extension.
function messageTypeFromFile(file) {

  const mimetype =
    (file.mimetype || "").toLowerCase();

  const extension =
    path.extname(file.originalname || "").toLowerCase();


  // Normal MIME detection
  if (mimetype.startsWith("image/")) {
    return "IMAGE";
  }

  if (mimetype.startsWith("video/")) {
    return "VIDEO";
  }

  if (mimetype.startsWith("audio/")) {
    return "AUDIO";
  }

  if (mimetype === "application/pdf") {
    return "DOCUMENT";
  }


  // Fallback for application/octet-stream

  if (
    [
      ".jpg",
      ".jpeg",
      ".png",
      ".gif",
      ".webp",
    ].includes(extension)
  ) {
    return "IMAGE";
  }

  if (
    [
      ".mp4",
      ".mov",
      ".webm",
    ].includes(extension)
  ) {
    return "VIDEO";
  }

  if (
    [
      ".mp3",
      ".wav",
      ".ogg",
      ".m4a",
    ].includes(extension)
  ) {
    return "AUDIO";
  }

  return "DOCUMENT";
}


// Hide content of deleted messages
function maskDeleted(message) {
  const plain = message.toJSON ? message.toJSON() : message;

  if (plain.deleted_for_everyone) {
    plain.content = "This message was deleted.";
  }

  if (plain.repliedMessage?.deleted_for_everyone) {
    plain.repliedMessage.content = "This message was deleted.";
  }

  return plain;
}


// POST /api/messages/upload
// Send IMAGE / VIDEO / AUDIO / DOCUMENT
router.post("/upload", uploadMedia.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file provided", });
    }

    const { chat_id, reply_to_id, mentions, } = req.body;

    if (!chat_id) {
      return res.status(400).json({ error: "chat_id is required", });
    }

    // Check sender membership
    const allowed = await isParticipant(
      chat_id, req.user.phone_number
    );

    if (!allowed) {
      return res.status(403).json({ error: "You are not a participant of this chat", });
    }

    // Validate mentions
    let validMentions = [];

    try {
      validMentions = await validateMentions(
        chat_id, mentions
      );
    } catch (error) {
      return res.status(400).json({ error: error.message, });
    }

    // Block check for DIRECT chats
    const blocked = await isDirectChatBlocked(chat_id, req.user.phone_number);

    if (blocked) {
      return res.status(403).json({ error: "You cannot message this user", });
    }

    // Validate reply message
    if (reply_to_id) {
      const original = await Message.findOne({
        where: { id: reply_to_id, chat_id, },
      });

      if (!original) {
        return res.status(400).json({ error: "reply_to_id does not belong to this chat", });
      }
    }

    const type = messageTypeFromFile(req.file);

    // Upload file to Cloudinary
    const result = await uploadBufferToCloudinary(req.file.buffer, "chat-app/messages", req.file.mimetype);

    // Create message
    const message = await Message.create({
      chat_id,
      sender_id: req.user.phone_number,
      type,
      content: result.secure_url,
      status: "SENT",
      reply_to_id: reply_to_id || null,
      mentions: validMentions,
    });


    // Create notification for offline recipients
    await createOfflineNotifications({
      chatId: chat_id,
      messageId: message.id,
      senderId: req.user.phone_number,
      senderName: req.user.display_name || req.user.phone_number,
      mentions: validMentions,
    });

    return res.status(201).json({ message: "File uploaded and sent", data: message, });

  } catch (error) {
    console.error("Upload message error:", error);
    return res.status(400).json({ error: error.message, });
  }
}
);


// POST /api/messages
// Send TEXT message through REST
router.post("/",
  [
    validators.chatIdBody("chat_id"),
    validators.messageContent("content"),

    body("type")
      .optional()
      .isIn([
        "TEXT",
        "IMAGE",
        "VIDEO",
        "AUDIO",
        "DOCUMENT",
      ])
      .withMessage("Invalid message type"),

    body("reply_to_id")
      .optional({ nullable: true })
      .isInt({ min: 1 })
      .withMessage(
        "reply_to_id must be a positive integer"
      ),

    validate,
  ], async (req, res) => {
    try {
      const { chat_id, type, content, reply_to_id, mentions, } = req.body;

      // Check sender membership
      const allowed = await isParticipant(
        chat_id, req.user.phone_number
      );

      if (!allowed) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      // Validate mentions
      let validMentions = [];

      try {
        validMentions = await validateMentions(
          chat_id, mentions
        );
      } catch (error) {
        return res.status(400).json({ error: error.message, });
      }

      // BLOCK CHECK
      // DIRECT → blocked = cannot send
      // GROUP  → blocking does not matter
      const blocked = await isDirectChatBlocked(
        chat_id, req.user.phone_number
      );

      if (blocked) {
        return res.status(403).json({ error: "You cannot message this user", });
      }

      // Validate reply message
      if (reply_to_id) {
        const original = await Message.findOne({
          where: { id: reply_to_id, chat_id, },
        });

        if (!original) {
          return res.status(400).json({ error: "reply_to_id does not belong to this chat", });
        }
      }

      // Create message
      const message = await Message.create({
        chat_id,
        sender_id: req.user.phone_number,
        type: type || "TEXT",
        content,
        status: "SENT",
        reply_to_id: reply_to_id || null,
        mentions: validMentions,
      });

      // Notification for offline recipients
      await createOfflineNotifications({
        chatId: chat_id,
        messageId: message.id,
        senderId: req.user.phone_number,
        senderName: req.user.display_name || req.user.phone_number,
        mentions: validMentions,
      });

      return res.status(201).json({ message: "Message sent", data: message, });

    } catch (error) {
      console.error("Send message error:", error);
      return res.status(400).json({ error: error.message, });
    }
  });


// Get messages for a chat
router.get("/",
  [
    query("chat_id")
      .isInt({ min: 1 })
      .withMessage(
        "chat_id must be a positive integer"
      ),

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
      .isInt({ min: 0 })
      .withMessage(
        "offset must be 0 or greater"
      ),

    validate,
  ], async (req, res) => {
    try {
      const { chat_id } = req.query;

      const allowed = await isParticipant(chat_id, req.user.phone_number);

      if (!allowed) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      const limit = Math.min(parseInt(req.query.limit) || 50, 100);
      const offset = parseInt(req.query.offset) || 0;

      const messages = await Message.findAll({
        where: { chat_id, },

        include: [
          {
            model: User,
            as: "sender",
            attributes: ["phone_number", "display_name", "avatar_url",],
          },

          { model: Message, as: "repliedMessage", },

          {
            model: MessageReaction,
            as: "reactions",
            include: [
              { model: User, attributes: ["phone_number", "display_name",], },
            ],
          },
        ],

        order: [["created_at", "DESC"],],
        limit, offset,
      });

      res.status(200).json(messages.map(maskDeleted));

    } catch (error) {
      res.status(500).json({ error: error.message, });
    }
  });


// GET /api/messages/:id
router.get("/:id",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const message = await Message.findByPk(req.params.id,
        {
          include: [
            {
              model: User,
              as: "sender",
              attributes: ["phone_number", "display_name", "avatar_url",],
            },

            { model: Message, as: "repliedMessage", },

            {
              model: MessageReaction,
              as: "reactions",
              include: [
                { model: User, attributes: ["phone_number", "display_name",], },
              ],
            },
          ],
        }
      );

      if (!message) {
        return res.status(404).json({ error: "Message not found", });
      }

      const allowed = await isParticipant(message.chat_id, req.user.phone_number);

      if (!allowed) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      res.status(200).json(maskDeleted(message));

    } catch (error) {
      res.status(500).json({ error: error.message, });
    }
  });


// PATCH /api/messages/:id/status
router.patch("/:id/status",
  [
    validators.idParam("id"),

    body("status")
      .isIn([
        "SENT",
        "DELIVERED",
        "READ",
      ])
      .withMessage("Invalid status"),

    validate,
  ], async (req, res) => {
    try {
      const { status } = req.body;

      const message = await Message.findByPk(req.params.id);

      if (!message) {
        return res.status(404).json({ error: "Message not found", });
      }

      const allowed = await isParticipant(message.chat_id, req.user.phone_number);

      if (!allowed) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      message.status = status;
      await message.save();
      res.status(200).json({ message: "Status updated", data: message, });

    } catch (error) {
      res.status(500).json({ error: error.message, });
    }
  });


// DELETE /api/messages/:id
router.delete("/:id",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const message = await Message.findByPk(req.params.id);

      if (!message) {
        return res.status(404).json({ error: "Message not found", });
      }

      const isOwner = message.sender_id === req.user.phone_number;

      if (
        !isOwner && req.user.system_role !== "SYSTEM_ADMIN"
      ) {
        return res.status(403).json({ error: "You can only delete your own messages", });
      }

      if (message.deleted_for_everyone) {
        return res.status(200).json({ message: "Message already deleted", data: maskDeleted(message), });
      }

      message.deleted_for_everyone = true;
      await message.save();

      res.status(200).json({ message: "Message deleted for everyone", data: maskDeleted(message), });

    } catch (error) {
      res.status(500).json({ error: error.message, });
    }
  });


// POST /api/messages/:id/react
router.post("/:id/react",
  [
    validators.idParam("id"),

    body("emoji")
      .trim()
      .notEmpty()
      .withMessage("emoji is required"),

    validate,
  ], async (req, res) => {
    try {
      const { emoji } = req.body;

      const message = await Message.findByPk(req.params.id);

      if (!message) {
        return res.status(404).json({ error: "Message not found", });
      }

      const allowed = await isParticipant(message.chat_id, req.user.phone_number);

      if (!allowed) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      const [reaction] = await MessageReaction.upsert({
        message_id: message.id,
        user_id: req.user.phone_number,
        emoji,
      });

      res.status(200).json({ message: "Reaction saved", data: reaction, });

    } catch (error) {
      res.status(400).json({ error: error.message, });
    }
  }
);

// DELETE /api/messages/:id/react
router.delete("/:id/react",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const message = await Message.findByPk(req.params.id);

      if (!message) {
        return res.status(404).json({ error: "Message not found", });
      }

      const allowed = await isParticipant(message.chat_id, req.user.phone_number);

      if (!allowed) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      const deleted = await MessageReaction.destroy({
        where: {
          message_id: message.id,
          user_id: req.user.phone_number,
        },
      });

      if (!deleted) {
        return res.status(404).json({ error: "You haven't reacted to this message", });
      }

      res.status(200).json({ message: "Reaction removed", });

    } catch (error) {
      res.status(500).json({ error: error.message, });
    }
  }
);

// --------------------------------------------------
// VALIDATE MENTIONS
// Mentions must contain valid users who are participants
// of the same chat.
async function validateMentions(chatId, mentions) {
  if (!mentions) {
    return [];
  }

  if (!Array.isArray(mentions)) {
    throw new Error("mentions must be an array");
  }

  if (mentions.length === 0) {
    return [];
  }

  // Remove duplicate users
  const uniqueMentions = [...new Set(mentions)];

  const participants = await ChatParticipant.findAll({
    where: {
      chat_id: chatId,
      user_id: {
        [Op.in]: uniqueMentions,
      },
    },

    attributes: ["user_id"],
  });

  const participantIds = participants.map(
    (participant) => participant.user_id
  );

  const invalidMentions = uniqueMentions.filter(
    (userId) => !participantIds.includes(userId)
  );

  if (invalidMentions.length > 0) {
    throw new Error(
      `Invalid mention user(s): ${invalidMentions.join(", ")}`
    );
  }

  return uniqueMentions;
}

module.exports = router;  