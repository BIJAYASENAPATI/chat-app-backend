const express = require("express");
const router = express.Router();
const { Op } = require("sequelize");

const { Chat, ChatParticipant, User, Message, MessageReaction, StarredMessage, Notification } = require("../db/db");

const { body, param } = require("express-validator");

const authN = require("../middleware/authN");
const validate = require("../middleware/validate");
const validators = require("../middleware/validators");
const { getIO } = require("../socket");
const { emitGroupUpdated, removeUserFromChatRoom, addUserToChatRoom } = require("../socket/groupEvents");


router.use(authN);


// Helper: get user's membership
async function getMembership(chatId, userId) {
  return await ChatParticipant.findOne({ where: { chat_id: chatId, user_id: userId, }, });
}

async function getActiveMembership(chatId, userId) {
  return await ChatParticipant.findOne({ where: { chat_id: chatId, user_id: userId, is_left: false, }, });
}

async function sendGroupNotification(chatId, targetUserId, bodyText) {
  try {
    const notif = await Notification.create({
      user_id: targetUserId,
      type: "NEW_MESSAGE",
      chat_id: chatId,
      body: bodyText,
      is_read: false,
    });
    const { emitNewNotification } = require("../socket/notificationEvents");
    const io = getIO();
    if (io) {
      emitNewNotification(io, targetUserId, notif.toJSON ? notif.toJSON() : notif);
    }
  } catch (err) {
    console.error("Failed to send group notification:", err.message);
  }
}

// Helper: create system message and broadcast via Socket.IO
async function createSystemMessage(chatId, senderId, actionData) {
  try {
    if (actionData.actor && !actionData.actor_name) {
      const actorUser = await User.findByPk(actionData.actor, { attributes: ["display_name"] });
      if (actorUser && actorUser.display_name) actionData.actor_name = actorUser.display_name;
    }
    if (actionData.target && !actionData.target_name) {
      const targetUser = await User.findByPk(actionData.target, { attributes: ["display_name"] });
      if (targetUser && targetUser.display_name) actionData.target_name = targetUser.display_name;
    }

    const message = await Message.create({
      chat_id: chatId,
      sender_id: senderId,
      type: "SYSTEM",
      content: JSON.stringify(actionData),
      status: "SENT",
    });

    const fullMessage = await Message.findByPk(message.id, {
      include: [
        {
          model: User,
          as: "sender",
          attributes: { exclude: ["password"] },
        },
      ],
    });

    try {
      const io = getIO();
      if (io) {
        const msgPayload = fullMessage ? fullMessage.toJSON() : message.toJSON();
        io.to(`chat:${chatId}`).emit("newMessage", { message: msgPayload });
        io.to(`chat:${chatId}`).emit("receiveMessage", msgPayload);

        const allParticipants = await ChatParticipant.findAll({ where: { chat_id: chatId } });
        allParticipants.forEach((p) => {
          io.to(`user:${p.user_id}`).emit("receiveMessage", msgPayload);
        });
      }
    } catch (socketErr) {
      console.error("Socket emit system message error:", socketErr.message);
    }
    return fullMessage;
  } catch (err) {
    console.error("Failed to create system message:", err);
  }
}

async function isGroupAdminOrSystemAdmin(chatId, user) {
  if (user.system_role === "SYSTEM_ADMIN") {
    return true;
  }

  const membership = await ChatParticipant.findOne({
    where: {
      chat_id: chatId,
      user_id: user.phone_number,
    },
  });

  return (membership?.role === "GROUP_ADMIN");
}

// Helper: can this user pin/unpin messages in this chat?
// GROUP chats → admins only. DIRECT (or self-chat) → any participant.
async function canManagePins(chatId, user) {
  const chat = await Chat.findByPk(chatId);

  if (!chat) {
    return {
      chat: null,
      allowed: false,
    };
  }

  if (user.system_role === "SYSTEM_ADMIN") {
    return { chat, allowed: true, };
  }

  const membership = await ChatParticipant.findOne({
    where: {
      chat_id: chatId,
      user_id: user.phone_number,
    },
  });

  if (!membership) {
    return { chat, allowed: false, };
  }

  if (chat.chat_type === "GROUP") {
    return {
      chat,
      allowed: membership.role === "GROUP_ADMIN",
    };
  }

  return { chat, allowed: true, };
}

// Create DIRECT or GROUP chat
router.post("/",
  [
    body("chat_type")
      .equals("GROUP")
      .withMessage( "This endpoint only creates GROUP chats" ),

    body("participant_ids")
      .isArray({ min: 1 })
      .withMessage("participant_ids must be a non-empty array"),

    body("participant_ids.*")
      .matches(/^\+91[6-9]\d{9}$/)
      .withMessage("Each participant must be a valid Indian mobile number with +91 country code"),

    body("group_name")
      .if(
        body("chat_type")
          .equals("GROUP")
      )
      .trim()
      .notEmpty()
      .withMessage(
        "group_name is required for GROUP chats"
      ),

    validate,
  ], async (req, res) => {
    try {
      const { chat_type, group_name, group_icon, participant_ids, } = req.body;
      const creator = req.user.phone_number;

      const chat = await Chat.create({
        chat_type,
        group_name: chat_type === "GROUP" ? group_name : null,
        group_icon: chat_type === "GROUP" ? group_icon || null : null,
        created_by: creator,
      });

      // Remove duplicate users and make creator part of chat
      const allParticipants = Array.from(
        new Set([...participant_ids, creator])
      );

      await ChatParticipant.bulkCreate(
        allParticipants.map((user_id) => ({
          chat_id: chat.id,
          user_id,

          role: chat_type === "GROUP" ? (
            user_id === creator
              ? "GROUP_ADMIN"
              : "GROUP_MEMBER"
          )
            : null,
        }))
      );

      const fullChat = await Chat.findByPk(chat.id, {
        include: [
          {
            model: User,
            as: "participants",
            attributes: { exclude: ["password"], },
          },
        ],
      });

      await createSystemMessage(chat.id, creator, {
        action: "CREATE_GROUP",
        actor: creator,
        group_name: chat_type === "GROUP" ? group_name : null,
      });

      return res.status(201).json({ message: "Chat created", chat: fullChat, });
    } catch (error) {
      console.error(error);

      return res.status(500).json({ error: error.message, });
    }
  });

async function expireStaleFlags(userId) {
  const now = new Date();

  await ChatParticipant.update(
    { is_pinned: false, pinned_until: null, },
    {
      where: {
        user_id: userId,
        is_pinned: true,
        pinned_until: { [Op.lte]: now, },
      },
    }
  );

  await ChatParticipant.update(
    { is_muted: false, mute_until: null, },
    {
      where: {
        user_id: userId,
        is_muted: true,
        mute_until: { [Op.lte]: now, },
      },
    }
  );
}

// Default:  GET /api/chats    → shows non-archived chats
// Archived:  GET /api/chats?archived=true  → shows only archived chats
router.get("/", async (req, res) => {
  try {
    const userId = req.user.phone_number;

    // Automatically clear expired pin/mute settings
    await expireStaleFlags(userId);

    const showArchived = req.query.archived === "true";

    const user = await User.findByPk(userId, {
      include: [
        {
          model: Chat,
          as: "chats",
          through: {
            where: { is_archived: showArchived, },
            attributes: [
              "chat_id",
              "user_id",
              "role",
              "joined_at",
              "is_archived",
              "is_pinned",
              "is_favourite",
              "pinned_until",
              "is_muted",
              "mute_until",
              "last_read_message_id",
            ],
          },
          include: [
            {
              model: User,
              as: "participants",
              attributes: { exclude: ["password"], },
            },
          ],
        },
      ],
    });

    const rawChats = user ? user.chats : [];
    const chatsWithUnread = await Promise.all(
      rawChats.map(async (c) => {
        const plain = c.toJSON ? c.toJSON() : c;
        const participant = plain.ChatParticipant || {};
        const lastReadVal = participant.last_read_message_id;

        let unread_count = 0;

        if (lastReadVal === 0) {
          // Manually marked as unread
          const msgCount = await Message.count({ where: { chat_id: c.id } });
          unread_count = msgCount > 0 ? msgCount : 1;
        } else if (lastReadVal === null || lastReadVal === undefined) {
          // New chat never read before
          unread_count = await Message.count({
            where: {
              chat_id: c.id,
              sender_id: { [Op.ne]: userId },
            },
          });
        } else {
          // Read up to lastReadVal
          unread_count = await Message.count({
            where: {
              chat_id: c.id,
              id: { [Op.gt]: Number(lastReadVal) },
              sender_id: { [Op.ne]: userId },
            },
          });
        }

        plain.unread_count = unread_count;
        plain.unreadCount = unread_count;
        return plain;
      })
    );


    return res.status(200).json({ chats: chatsWithUnread });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: error.message, });
  }
});

// PIN CHAT
// Allowed: 24h 7d 30d
router.patch("/:id/pin",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const userId = req.user.phone_number;
      const chatId = req.params.id;
      const { duration } = req.body;

      const durations = {
        "24h": 24 * 60 * 60 * 1000,
        "7d": 7 * 24 * 60 * 60 * 1000,
        "30d": 30 * 24 * 60 * 60 * 1000,
      };

      if (!durations[duration]) {
        return res.status(400).json({ error: 'duration must be "24h", "7d", or "30d"', });
      }

      const membership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: userId, },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      const pinnedUntil = new Date(Date.now() + durations[duration]);

      await membership.update({
        is_pinned: true,
        pinned_until: pinnedUntil,
      });

      return res.status(200).json({
        message: "Chat pinned",
        data: {
          chat_id: chatId,
          is_pinned: true,
          pinned_until: pinnedUntil,
        },
      });
    } catch (error) {
      console.error("Pin chat error:", error);
      return res.status(500).json({ error: error.message, });
    }
  });

// UNPIN CHAT
router.patch("/:id/unpin",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const userId = req.user.phone_number;
      const chatId = req.params.id;

      const membership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: userId, },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      await membership.update({ is_pinned: false, pinned_until: null, });

      return res.status(200).json({
        message: "Chat unpinned",
        data: {
          chat_id: chatId,
          is_pinned: false,
          pinned_until: null,
        },
      });
    } catch (error) {
      console.error("Unpin chat error:", error);
      return res.status(500).json({ error: error.message, });
    }
  });

// FAVOURITE CHAT
router.patch("/:id/favourite",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const userId = req.user.phone_number;
      const chatId = req.params.id;

      const membership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: userId },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat" });
      }

      await membership.update({
        is_favourite: true,
      });

      return res.status(200).json({
        message: "Chat added to favourites",
        data: {
          chat_id: chatId,
          is_favourite: true,
        },
      });
    } catch (error) {
      console.error("Favourite chat error:", error);
      return res.status(500).json({ error: error.message });
    }
  });

// UNFAVOURITE CHAT
router.patch("/:id/unfavourite",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const userId = req.user.phone_number;
      const chatId = req.params.id;

      const membership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: userId },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat" });
      }

      await membership.update({ is_favourite: false });

      return res.status(200).json({
        message: "Chat removed from favourites",
        data: {
          chat_id: chatId,
          is_favourite: false,
        },
      });
    } catch (error) {
      console.error("Unfavourite chat error:", error);
      return res.status(500).json({ error: error.message });
    }
  });



// MUTE CHAT
router.patch("/:id/mute",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const userId = req.user.phone_number;
      const chatId = req.params.id;
      const { duration } = req.body;

      const durations = {
        "8h": 8 * 60 * 60 * 1000,
        "1w": 7 * 24 * 60 * 60 * 1000,
      };

      if (
        duration !== "always" && !durations[duration]
      ) {
        return res.status(400).json({ error: 'duration must be "8h", "1w", or "always"', });
      }

      const membership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: userId, },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      let muteUntil = null;

      if (duration !== "always") {
        muteUntil = new Date(Date.now() + durations[duration]);
      }

      await membership.update({ is_muted: true, mute_until: muteUntil, });

      return res.status(200).json({
        message: "Chat muted",
        data: {
          chat_id: chatId,
          is_muted: true,
          mute_until: muteUntil,
        },
      });
    } catch (error) {
      console.error("Mute chat error:", error);
      return res.status(500).json({ error: error.message, });
    }
  });

// UNMUTE CHAT
router.patch("/:id/unmute",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const userId = req.user.phone_number;
      const chatId = req.params.id;

      const membership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: userId, },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      await membership.update({ is_muted: false, mute_until: null, });

      return res.status(200).json({
        message: "Chat unmuted",
        data: { chat_id: chatId, is_muted: false, mute_until: null, },
      });
    } catch (error) {
      console.error("Unmute chat error:", error);
      return res.status(500).json({ error: error.message, });
    }
  });

// GET /api/chats/:id/mute → check YOUR OWN mute state for this chat
// (didn't exist before — only the two PATCH routes above did)
router.get("/:id/mute",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const membership =
        await ChatParticipant.findOne({
          where: {
            chat_id: req.params.id,
            user_id: req.user.phone_number,
          },
        });

      if (!membership) {
        return res.status(403).json({
          error: "You are not a participant of this chat",
        });
      }

      return res.status(200).json({
        chat_id: membership.chat_id,
        is_muted: membership.is_muted,
        mute_until: membership.mute_until,
      });
    } catch (error) {
      console.error("Get mute status error:", error);
      return res.status(500).json({ error: error.message });
    }
  });

// PATCH /api/chats/:id/archive
router.patch("/:id/archive",
  [
    validators.idParam("id"),

    body("archived")
      .optional()
      .isBoolean()
      .withMessage(
        "archived must be true or false"
      ),

    validate,
  ], async (req, res) => {
    try {
      const chatId = req.params.id;
      const userId = req.user.phone_number;
      const archived = req.body.archived === undefined ? true : req.body.archived;

      const membership = await ChatParticipant.findOne({
        where: {
          chat_id: chatId,
          user_id: userId,
        },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      membership.is_archived = archived;
      await membership.save();

      return res.status(200).json({
        message: archived ? "Chat archived" : "Chat unarchived",

        data: {
          chat_id: membership.chat_id,
          user_id: membership.user_id,
          is_archived: membership.is_archived,
        },
      });

    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: error.message, });
    }
  });

// Get single chat
router.get("/:id",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const me = req.user.phone_number;

      const membership = await ChatParticipant.findOne({
        where: { chat_id: req.params.id, user_id: me, },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat", });
      }

      const chat = await Chat.findByPk(req.params.id, {
        include: [
          {
            model: User,
            as: "participants",
            attributes: { exclude: ["password"], },
          },
        ],
      });

      if (!chat) {
        return res.status(404).json({ error: "Chat not found", });
      }

      return res.status(200).json(chat);
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: error.message, });
    }
  });


// PATCH /api/chats/:id/read
// Monotonically advance last_read_message_id for current user in chat
router.patch("/:id/read", validators.idParam("id"), validate, async (req, res) => {
  try {
    const userId = req.user.phone_number;
    const chatId = req.params.id;
    const { message_id } = req.body;

    const participant = await ChatParticipant.findOne({
      where: { chat_id: chatId, user_id: userId },
    });

    if (!participant) {
      return res.status(403).json({ error: "You are not a participant of this chat" });
    }

    let targetMessageId = message_id ? Number(message_id) : null;

    if (!targetMessageId) {
      const latestMessage = await Message.findOne({
        where: { chat_id: chatId },
        order: [["id", "DESC"]],
      });
      targetMessageId = latestMessage ? Number(latestMessage.id) : 999999;
    }

    await participant.update({ last_read_message_id: targetMessageId });

    try {
      await Notification.update(
        { is_read: true },
        { where: { chat_id: chatId, user_id: userId, is_read: false } }
      );
      const { getIO } = require("../socket");
      const { emitNewNotification } = require("../socket/notificationEvents");
      const io = getIO();
      emitNewNotification(io, userId, { type: "NOTIFICATION_READ", chat_id: chatId });
    } catch (notifErr) {
      console.warn("Failed to mark notifications as read for chat:", notifErr.message);
    }

    return res.status(200).json({
      message: "Chat marked as read",
      data: {
        chat_id: chatId,
        user_id: userId,
        last_read_message_id: targetMessageId,
      },
    });
  } catch (error) {
    console.error("Mark as read error:", error);
    return res.status(500).json({ error: error.message });
  }
});



// PATCH /api/chats/:id
// Update GROUP metadata: group_name and/or group_icon
router.patch(
  "/:id",
  [
    validators.idParam("id"),

    body("group_name")
      .optional()
      .trim()
      .notEmpty()
      .withMessage(
        "group_name cannot be empty"
      ),

    body("group_icon")
      .optional({
        nullable: true,
      })
      .custom((value) => {
        if (
          value === null ||
          value === ""
        ) {
          return true;
        }

        if (
          typeof value !==
          "string"
        ) {
          throw new Error(
            "group_icon must be a string or null"
          );
        }

        return true;
      }),

    validate,
  ],

  async (req, res) => {
    try {
      const chatId = req.params.id;
      const requesterPhone = req.user.phone_number;
      const requesterSystemRole = req.user.system_role;

      const {
        group_name,
        group_icon,
      } = req.body;

      if (
        group_name === undefined &&
        group_icon === undefined
      ) {
        return res.status(400).json({
          message: "Provide group_name or group_icon",
          error: "Provide group_name or group_icon",
        });
      }

      const chat = await Chat.findByPk(chatId);

      if (!chat) {
        return res.status(404).json({
          message: "Chat not found",
          error: "Chat not found",
        });
      }

      if (chat.chat_type !== "GROUP") {
        return res.status(400).json({
          message: "Only group chats can be updated",
          error: "Only group chats can be updated",
        });
      }

      const requesterParticipant = await ChatParticipant.findOne({
        where: {
          chat_id: chatId,
          user_id: requesterPhone,
        },
      });

      const isSystemAdmin = requesterSystemRole === "SYSTEM_ADMIN";
      const isGroupAdmin = requesterParticipant?.role === "GROUP_ADMIN";

      if (!isSystemAdmin && !isGroupAdmin) {
        return res.status(403).json({
          message: "Only group admins can update group details",
          error: "Only group admins can update group details",
        });
      }

      if (group_name !== undefined && group_name.trim() !== chat.group_name) {
        chat.group_name = group_name.trim();
        await createSystemMessage(chatId, requesterPhone, {
          action: "CHANGE_GROUP_NAME",
          actor: requesterPhone,
          group_name: chat.group_name,
        });
      }

      if (group_icon !== undefined) {
        chat.group_icon = group_icon === "" ? null : group_icon;
      }

      await chat.save();

      const updatedChat = await Chat.findByPk(chatId, {
        include: [
          {
            model: User,
            as: "participants",
            attributes: { exclude: ["password"] },
          },
        ],
      });

      try {
        const io = getIO();
        emitGroupUpdated(io, chatId, {
          reason: "GROUP_METADATA_UPDATED",
          chat: updatedChat,
        });
      } catch (socketError) {
        console.error("Group update broadcast failed:", socketError);
      }

      return res.status(200).json({
        message: "Group updated",
        chat: updatedChat,
      });

    } catch (error) {
      console.error("Update group error:", error);
      return res.status(500).json({
        message: "Unable to update group",
        error: error.message || "Unable to update group",
      });
    }
  }
);


// ============================================================
// GROUP PERMISSION:
// Allow / disallow GROUP_MEMBER to add participants
router.patch("/:id/permissions/add-participants",
  [
    validators.idParam("id"),

    body("enabled")
      .isBoolean()
      .withMessage(
        "enabled must be true or false"
      ),

    validate,
  ],
  async (req, res) => {
    try {
      const chatId = req.params.id;
      const { enabled } = req.body;
      const chat = await Chat.findByPk(chatId);

      if (!chat) {
        return res.status(404).json({ error: "Chat not found", });
      }

      if (chat.chat_type !== "GROUP") {
        return res.status(400).json({ error: "This permission is only available for GROUP chats", });
      }

      const allowed = await isGroupAdminOrSystemAdmin(
        chatId,
        req.user
      );

      if (!allowed) {
        return res.status(403).json({ error: "Only a group admin or system admin can change this permission", });
      }

      chat.members_can_add_participants = enabled;
      await chat.save();

      await createSystemMessage(chatId, req.user.phone_number, {
        action: "CHANGE_PERMISSION",
        actor: req.user.phone_number,
        enabled,
      });

      try {
        const io = getIO();
        emitGroupUpdated(io, chatId, {
          reason: "GROUP_PERMISSION_UPDATED",
        });
      } catch (socketError) {
        console.error("Group update broadcast failed:", socketError);
      }

      return res.status(200).json({
        message: enabled
          ? "Group members can now add participants"
          : "Group members can no longer add participants",

        data: {
          chat_id: chat.id,
          members_can_add_participants:
            chat.members_can_add_participants,
        },
      });

    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: error.message, });
    }
  }
);


// Add member
router.post("/:id/participants",
  [
    validators.idParam("id"),
    validators.userIdBody("user_id"),
    validate,
  ], async (req, res) => {
    try {
      const chatId = req.params.id;
      const { user_id } = req.body;

      const chat = await Chat.findByPk(chatId);

      if (!chat) {
        return res.status(404).json({ error: "Chat not found", });
      }

      if (chat.chat_type !== "GROUP") {
        return res.status(400).json({ error: "Can only add participants to GROUP chats", });
      }

      const requesterMembership = await ChatParticipant.findOne({
        where: {
          chat_id: chatId,
          user_id: req.user.phone_number,
        },
      });

      const isSystemAdmin = req.user.system_role === "SYSTEM_ADMIN";
      const isGroupAdmin = requesterMembership?.role === "GROUP_ADMIN";
      const isGroupMember = requesterMembership?.role === "GROUP_MEMBER";
      const membersCanAdd = chat.members_can_add_participants === true;

      if (!isSystemAdmin && !isGroupAdmin && !(isGroupMember && membersCanAdd)) {
        return res.status(403).json({ error: "You do not have permission to add participants", });
      }

      // Make sure user exists
      const user = await User.findByPk(user_id);

      if (!user) {
        return res.status(404).json({ error: "User not found", });
      }

      let existingParticipant = await ChatParticipant.findOne({
        where: {
          chat_id: chatId,
          user_id,
        },
      });

      let participant;
      if (existingParticipant && !existingParticipant.is_left) {
        return res.status(409).json({ error: "User already in chat", });
      }

      if (existingParticipant && existingParticipant.is_left) {
        existingParticipant.is_left = false;
        existingParticipant.left_at = null;
        existingParticipant.role = "GROUP_MEMBER";
        existingParticipant.joined_at = new Date();
        await existingParticipant.save();
        participant = existingParticipant;
      } else {
        participant = await ChatParticipant.create({
          chat_id: chatId,
          user_id,
          role: "GROUP_MEMBER",
          is_left: false,
          left_at: null,
        });
      }

      await createSystemMessage(chatId, req.user.phone_number, {
        action: "ADD_PARTICIPANT",
        actor: req.user.phone_number,
        target: user_id,
      });

      await sendGroupNotification(
        chatId,
        user_id,
        `You were added to group "${chat.group_name || "Group"}"`
      );

      try {
        const io = getIO();
        await addUserToChatRoom(io, chatId, user_id);
        emitGroupUpdated(io, chatId, {
          reason: "PARTICIPANT_ADDED",
        });
      } catch (socketError) {
        console.error("Group update broadcast failed:", socketError);
      }

      return res.status(201).json({ message: "Participant added", participant, });
    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  });

router.delete("/:id/participants/:userId",
  [
    validators.idParam("id"),

    param("userId")
      .trim()
      .matches(/^\+91[6-9]\d{9}$/)
      .withMessage(
        "userId must be a valid Indian mobile number with +91 country code"
      ),

    validate,
  ], async (req, res) => {
    try {
      const chatId = req.params.id;
      const targetUser = req.params.userId;
      const requester = req.user.phone_number;
      const chat = await Chat.findByPk(chatId);

      if (!chat) {
        return res.status(404).json({ error: "Chat not found", });
      }

      if (chat.chat_type !== "GROUP") {
        return res.status(400).json({ error: "This operation is only available for GROUP chats", });
      }

      const targetMembership = await getMembership(chatId, targetUser);

      if (!targetMembership || targetMembership.is_left) {
        return res.status(404).json({ error: "Participant not found or already left", });
      }

      const requesterMembership = await getMembership(
        chatId,
        requester
      );

      const isSelf = targetUser === requester;
      const isSystemAdmin = req.user.system_role === "SYSTEM_ADMIN";
      const isGroupAdmin = requesterMembership?.role === "GROUP_ADMIN";

      if (!isSelf && !isSystemAdmin && !isGroupAdmin) {
        return res.status(403).json({ error: "Only a group admin or system admin can remove members", });
      }

      if (targetMembership.role === "GROUP_ADMIN" && !isSystemAdmin) {
        const adminCount = await ChatParticipant.count({
          where: {
            chat_id: chatId,
            role: "GROUP_ADMIN",
            is_left: false,
          },
        });

        const participantCount = await ChatParticipant.count({
          where: {
            chat_id: chatId,
            is_left: false,
          },
        });

        if (adminCount === 1 && participantCount > 1) {
          return res.status(400).json({ error: "Cannot remove the last group admin while other members remain", });
        }
      }

      if (isSelf) {
        await createSystemMessage(chatId, requester, {
          action: "LEAVE_GROUP",
          actor: requester,
        });
        await sendGroupNotification(
          chatId,
          targetUser,
          `You left group "${chat.group_name || "Group"}"`
        );
      } else {
        await createSystemMessage(chatId, requester, {
          action: "REMOVE_PARTICIPANT",
          actor: requester,
          target: targetUser,
        });
        await sendGroupNotification(
          chatId,
          targetUser,
          `You were removed from group "${chat.group_name || "Group"}"`
        );
      }

      targetMembership.is_left = true;
      targetMembership.left_at = new Date();
      targetMembership.role = null;
      await targetMembership.save();

      // Check remaining active participants
      const remainingParticipants =
        await ChatParticipant.count({ where: { chat_id: chatId, is_left: false, }, });

      try {
        const io = getIO();
        await removeUserFromChatRoom(io, chatId, targetUser);
        emitGroupUpdated(io, chatId, {
          reason: "PARTICIPANT_REMOVED",
        });
      } catch (socketError) {
        console.error("Group update broadcast failed:", socketError);
      }

      // If nobody remains, delete the chat.
      if (remainingParticipants === 0) {
        await Chat.destroy({
          where: { id: chatId, },
        });

        return res.status(200).json({ message: "Group deleted because no participants remain", });
      }

      return res.status(200).json({ message: isSelf ? "Left group" : "Participant removed", });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: error.message, });
    }
  });

// Dedicated Leave Group endpoint
router.post("/:id/leave",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const chatId = req.params.id;
      const userId = req.user.phone_number;
      const chat = await Chat.findByPk(chatId);

      if (!chat) {
        return res.status(404).json({ error: "Chat not found", });
      }

      if (chat.chat_type !== "GROUP") {
        return res.status(400).json({ error: "Only GROUP chats can be left using this endpoint", });
      }

      const membership = await getMembership(chatId, userId);

      if (!membership || membership.is_left) {
        return res.status(404).json({ error: "You are not a participant of this group", });
      }

      if (membership.role === "GROUP_ADMIN") {
        const adminCount = await ChatParticipant.count({
          where: {
            chat_id: chatId,
            role: "GROUP_ADMIN",
            is_left: false,
          },
        });

        const memberCount = await ChatParticipant.count({
          where: {
            chat_id: chatId,
            is_left: false,
          },
        });

        if (adminCount === 1 && memberCount > 1) {
          return res.status(400).json({ error: "Promote another member to group admin before leaving", });
        }
      }

      await createSystemMessage(chatId, userId, {
        action: "LEAVE_GROUP",
        actor: userId,
      });

      await sendGroupNotification(
        chatId,
        userId,
        `You left group "${chat.group_name || "Group"}"`
      );

      // Mark user as left
      membership.is_left = true;
      membership.left_at = new Date();
      membership.role = null;
      await membership.save();

      // Check whether anyone remains active
      const remainingCount = await ChatParticipant.count({
        where: { chat_id: chatId, is_left: false, },
      });

      try {
        const io = getIO();
        await removeUserFromChatRoom(io, chatId, userId);
        emitGroupUpdated(io, chatId, {
          reason: "PARTICIPANT_LEFT",
        });
      } catch (socketError) {
        console.error("Group update broadcast failed:", socketError);
      }

      // Delete empty group
      if (remainingCount === 0) {
        await Chat.destroy({
          where: { id: chatId, },
        });

        return res.status(200).json({ message: "Group deleted because no participants remain", });
      }

      return res.status(200).json({ message: "Left the group", });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: error.message, });
    }
  });

// Change MEMBER / ADMIN 
router.patch("/:id/participants/:userId/role",
  [
    validators.idParam("id"),

    param("userId")
      .trim()
      .matches(/^\+91[6-9]\d{9}$/)
      .withMessage(
        "userId must be a valid Indian mobile number with +91 country code"
      ),

    body("role")
      .isIn([
        "GROUP_MEMBER",
        "GROUP_ADMIN",
      ])
      .withMessage(
        "role must be GROUP_MEMBER or GROUP_ADMIN"
      ),

    validate,
  ],
  async (req, res) => {
    try {
      const chatId = req.params.id;
      const targetUser = req.params.userId;
      const { role } = req.body;

      const requesterMembership = await ChatParticipant.findOne({
        where: {
          chat_id: chatId,
          user_id: req.user.phone_number,
        },
      });

      const isSystemAdmin = req.user.system_role === "SYSTEM_ADMIN";
      const isGroupAdmin = requesterMembership?.role === "GROUP_ADMIN";

      if (!isSystemAdmin && !isGroupAdmin) {
        return res.status(403).json({ error: "Only a group admin or system admin can change roles", });
      }

      if (!isSystemAdmin && targetUser === req.user.phone_number) {
        return res.status(400).json({ error: "A group admin cannot change their own role", });
      }

      const targetMembership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: targetUser, is_left: false, },
      });

      if (!targetMembership) {
        return res.status(404).json({ error: "Participant not found", });
      }

      const chat = await Chat.findByPk(chatId);

      if (
        targetMembership.role === "GROUP_ADMIN" && role === "GROUP_MEMBER" && !isSystemAdmin
      ) {
        const adminCount = await ChatParticipant.count({
          where: {
            chat_id: chatId,
            role: "GROUP_ADMIN",
            is_left: false,
          },
        });

        if (adminCount === 1) {
          return res.status(400).json({ error: "Cannot demote the last group admin", });
        }
      }

      targetMembership.role = role;
      await targetMembership.save();

      if (role === "GROUP_ADMIN") {
        await createSystemMessage(chatId, req.user.phone_number, {
          action: "MAKE_ADMIN",
          actor: req.user.phone_number,
          target: targetUser,
        });
        await sendGroupNotification(
          chatId,
          targetUser,
          `You are now an admin of group "${chat?.group_name || "Group"}"`
        );
      } else if (role === "GROUP_MEMBER") {
        await createSystemMessage(chatId, req.user.phone_number, {
          action: "DEMOTE_ADMIN",
          actor: req.user.phone_number,
          target: targetUser,
        });
        await sendGroupNotification(
          chatId,
          targetUser,
          `You are no longer an admin of group "${chat?.group_name || "Group"}"`
        );
      }

      try {
        const io = getIO();
        emitGroupUpdated(io, chatId, {
          reason: "PARTICIPANT_ROLE_UPDATED",
        });
      } catch (socketError) {
        console.error("Group update broadcast failed:", socketError);
      }

      return res.status(200).json({ message: "Role updated", participant: targetMembership, });
    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  });


// ============================================================
// MESSAGE PIN (chat-wide, not per-user — different feature from
// PATCH /:id/pin above, which pins the whole chat in your own list)
const MESSAGE_PIN_DURATIONS = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

// Lazy expiry, scoped to one chat — clears any message pin in this chat whose
// pinned_until has passed. No "always" option for message pins, so a forgotten
// unpin always self-clears eventually, same guarantee as the per-user chat pin.
async function expireStaleMessagePins(chatId) {
  const now = new Date();
  await Message.update(
    { is_pinned: false, pinned_by: null, pinned_at: null, pinned_until: null },
    { where: { chat_id: chatId, is_pinned: true, pinned_until: { [Op.lte]: now } } }
  );
}

// Body: { "duration": "24h" | "7d" | "30d" } — required, no permanent pin option
// GROUP → admins only. DIRECT/self-chat → any participant.
router.post("/:chatId/messages/:messageId/pin",
  [
    param("chatId")
      .isInt({ min: 1 })
      .withMessage("chatId must be a positive integer"),

    param("messageId")
      .isInt({ min: 1 })
      .withMessage("messageId must be a positive integer"),

    validate,
  ], async (req, res) => {
    try {
      const { chatId, messageId } = req.params;
      const userId = req.user.phone_number;
      const { duration } = req.body;

      if (!MESSAGE_PIN_DURATIONS[duration]) {
        return res.status(400).json({ error: 'duration must be "24h", "7d", or "30d"' });
      }

      const { chat, allowed } = await canManagePins(chatId, req.user);
      if (!chat) return res.status(404).json({ error: "Chat not found" });
      if (!allowed) {
        return res.status(403).json({
          error: chat.chat_type === "GROUP"
            ? "Only group admins can pin messages"
            : "You are not a participant of this chat",
        });
      }

      // Clear this chat's stale pins first, so an already-expired pin doesn't
      // falsely trigger the duplicate-pin check below.
      await expireStaleMessagePins(chatId);

      const message = await Message.findOne({ where: { id: messageId, chat_id: chatId } });
      if (!message) return res.status(404).json({ error: "Message not found in this chat" });
      if (message.deleted_for_everyone) {
        return res.status(400).json({ error: "Cannot pin a deleted message" });
      }

      const isPinner = message.pinned_by === userId;
      const isSystemAdmin = req.user.system_role === "SYSTEM_ADMIN";

      if (message.is_pinned) {
        if (!isPinner && !isSystemAdmin) {
          return res.status(403).json({ error: "Only the user who pinned this message can modify its duration" });
        }

        // Update pin duration for pinner
        message.pinned_until = new Date(Date.now() + MESSAGE_PIN_DURATIONS[duration]);
        await message.save();

        try {
          const io = getIO();
          if (io) {
            io.to(`chat:${chatId}`).emit("messagePinned", {
              chatId: Number(chatId),
              messageId: Number(messageId),
              pinned_by: userId,
              duration,
              message: message.toJSON(),
            });
          }
        } catch (socketError) {
          console.error("Socket emit messagePinned error:", socketError);
        }

        return res.status(200).json({ message: `Pin duration updated to ${duration}`, data: message });
      }

      message.is_pinned = true;
      message.pinned_by = userId;
      message.pinned_at = new Date();
      message.pinned_until = new Date(Date.now() + MESSAGE_PIN_DURATIONS[duration]);
      await message.save();

      try {
        const io = getIO();
        if (io) {
          io.to(`chat:${chatId}`).emit("messagePinned", {
            chatId: Number(chatId),
            messageId: Number(messageId),
            pinned_by: userId,
            duration,
            message: message.toJSON(),
          });
        }
      } catch (socketError) {
        console.error("Socket emit messagePinned error:", socketError);
      }

      return res.status(200).json({ message: `Message pinned for ${duration}`, data: message });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

// Any participant can view what's pinned.
router.get("/:chatId/pinned-messages", [
  param("chatId")
    .isInt({ min: 1 })
    .withMessage("chatId must be a positive integer"),

  validate,
], async (req, res) => {
  try {
    const { chatId } = req.params;
    const userId = req.user.phone_number;

    const chat = await Chat.findByPk(chatId);
    if (!chat) return res.status(404).json({ error: "Chat not found" });

    const membership = await ChatParticipant.findOne({
      where: { chat_id: chatId, user_id: userId },
    });
    if (!membership && req.user.system_role !== "SYSTEM_ADMIN") {
      return res.status(403).json({ error: "Access denied" });
    }

    await expireStaleMessagePins(chatId);

    const pinnedMessages = await Message.findAll({
      where: { chat_id: chatId, is_pinned: true },
      order: [["pinned_at", "DESC"]],
    });

    return res.status(200).json({ data: pinnedMessages });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// DELETE  messages/:messageId/pin
router.delete("/:chatId/messages/:messageId/pin",
  [
    param("chatId")
      .isInt({ min: 1 })
      .withMessage("chatId must be a positive integer"),

    param("messageId")
      .isInt({ min: 1 })
      .withMessage("messageId must be a positive integer"),

    validate,
  ], async (req, res) => {
    try {
      const { chatId, messageId } = req.params;
      const userId = req.user.phone_number;

      const { chat, allowed } = await canManagePins(chatId, req.user);
      if (!chat) return res.status(404).json({ error: "Chat not found" });
      if (!allowed) {
        return res.status(403).json({
          error: chat.chat_type === "GROUP"
            ? "Only group admins can unpin messages"
            : "You are not a participant of this chat",
        });
      }

      await expireStaleMessagePins(chatId);
      const message = await Message.findOne({ where: { id: messageId, chat_id: chatId } });
      if (!message) return res.status(404).json({ error: "Message not found in this chat" });

      if (!message.is_pinned) {
        return res.status(400).json({ error: "This message isn't pinned" });
      }

      const isPinner = message.pinned_by === userId;
      const isSystemAdmin = req.user.system_role === "SYSTEM_ADMIN";
      const isGroupAdmin = allowed && chat.chat_type === "GROUP";

      if (!isPinner && !isSystemAdmin && !isGroupAdmin) {
        return res.status(403).json({ error: "Only the user who pinned this message can unpin it" });
      }

      message.is_pinned = false;
      message.pinned_by = null;
      message.pinned_at = null;
      message.pinned_until = null;
      await message.save();

      try {
        const io = getIO();
        if (io) {
          io.to(`chat:${chatId}`).emit("messageUnpinned", {
            chatId: Number(chatId),
            messageId: Number(messageId),
          });
        }
      } catch (socketError) {
        console.error("Socket emit messageUnpinned error:", socketError);
      }

      return res.status(200).json({ message: "Message unpinned" });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

// PATCH /api/chats/:id/unread → Mark chat as unread
router.patch("/:id/unread",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const userId = req.user.phone_number;
      const chatId = req.params.id;

      const participant = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: userId },
      });

      if (!participant) {
        return res.status(403).json({ error: "You are not a participant of this chat" });
      }

      await participant.update({ last_read_message_id: 0 });

      return res.status(200).json({
        message: "Chat marked as unread",
        data: {
          chat_id: chatId,
          user_id: userId,
          last_read_message_id: 0,
        },
      });
    } catch (error) {
      console.error("Mark as unread error:", error);
      return res.status(500).json({ error: error.message });
    }
  });

// DELETE /api/chats/:id/clear → Clear all messages in chat
router.delete("/:id/clear",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const chatId = req.params.id;
      const userId = req.user.phone_number;

      const membership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: userId },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat" });
      }

      const messages = await Message.findAll({ where: { chat_id: chatId }, attributes: ["id"] });
      const messageIds = messages.map((m) => m.id);

      if (messageIds.length > 0) {
        await MessageReaction.destroy({ where: { message_id: { [Op.in]: messageIds } } });
        await StarredMessage.destroy({ where: { message_id: { [Op.in]: messageIds } } });
        await Message.update({ reply_to_id: null }, { where: { chat_id: chatId } });
        await Message.destroy({ where: { chat_id: chatId } });
      }

      return res.status(200).json({ message: "Chat messages cleared successfully" });
    } catch (error) {
      console.error("Clear chat error:", error);
      return res.status(500).json({ error: error.message });
    }
  });

// DELETE /api/chats/:id → Remove user from chat or delete chat
router.delete("/:id",
  [
    validators.idParam("id"),
    validate,
  ], async (req, res) => {
    try {
      const chatId = req.params.id;
      const userId = req.user.phone_number;

      const membership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: userId },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat" });
      }

      await ChatParticipant.destroy({ where: { chat_id: chatId, user_id: userId } });

      const remaining = await ChatParticipant.count({ where: { chat_id: chatId } });
      if (remaining === 0) {
        const messages = await Message.findAll({ where: { chat_id: chatId }, attributes: ["id"] });
        const messageIds = messages.map((m) => m.id);
        if (messageIds.length > 0) {
          await MessageReaction.destroy({ where: { message_id: { [Op.in]: messageIds } } });
          await StarredMessage.destroy({ where: { message_id: { [Op.in]: messageIds } } });
          await Message.update({ reply_to_id: null }, { where: { chat_id: chatId } });
          await Message.destroy({ where: { chat_id: chatId } });
        }
        await Chat.destroy({ where: { id: chatId } });
      }

      return res.status(200).json({ message: "Chat deleted successfully" });
    } catch (error) {
      console.error("Delete chat error:", error);
      return res.status(500).json({ error: error.message });
    }
  });

module.exports = router;