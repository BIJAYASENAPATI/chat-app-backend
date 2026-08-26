const express = require("express");
const router = express.Router();
const { Op } = require("sequelize");

const { Chat, ChatParticipant, User, Message } = require("../db/db");
const { body, param } = require("express-validator");

const authN = require("../middleware/authN");
const validate = require("../middleware/validate");
const validators = require("../middleware/validators");


router.use(authN);


// Helper: get user's membership
async function getMembership(chatId, userId) {
  return await ChatParticipant.findOne({ where: { chat_id: chatId, user_id: userId, }, });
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
              "pinned_until",
              "is_muted",
              "mute_until",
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

    return res.status(200).json({ chats: user ? user.chats : [], });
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

      const [participant, created] = await ChatParticipant.findOrCreate({
        where: {
          chat_id: chatId,
          user_id,
        },
        defaults: { role: "GROUP_MEMBER", },
      });

      if (!created) {
        return res.status(409).json({ error: "User already in chat", });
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

      if (!targetMembership) {
        return res.status(404).json({ error: "Participant not found", });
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
          },
        });

        const participantCount = await ChatParticipant.count({
          where: {
            chat_id: chatId,
          },
        });

        if (adminCount === 1 && participantCount > 1) {
          return res.status(400).json({ error: "Cannot remove the last group admin while other members remain", });
        }
      }

      await ChatParticipant.destroy({
        where: { chat_id: chatId, user_id: targetUser, },
      });

      // Check remaining participants
      const remainingParticipants =
        await ChatParticipant.count({ where: { chat_id: chatId, }, });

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

      if (!membership) {
        return res.status(404).json({ error: "You are not a participant of this group", });
      }

      if (membership.role === "GROUP_ADMIN") {
        const adminCount = await ChatParticipant.count({
          where: {
            chat_id: chatId,
            role: "GROUP_ADMIN",
          },
        });

        const memberCount = await ChatParticipant.count({
          where: {
            chat_id: chatId,
          },
        });

        if (adminCount === 1 && memberCount > 1) {
          return res.status(400).json({ error: "Promote another member to group admin before leaving", });
        }
      }

      // Remove current user
      await ChatParticipant.destroy({
        where: { chat_id: chatId, user_id: userId, },
      });

      // Check whether anyone remains
      const remainingCount = await ChatParticipant.count({
        where: { chat_id: chatId, },
      });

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
        where: { chat_id: chatId, user_id: targetUser, },
      });

      if (!targetMembership) {
        return res.status(404).json({ error: "Participant not found", });
      }

      if (
        targetMembership.role === "GROUP_ADMIN" && role === "GROUP_MEMBER" && !isSystemAdmin
      ) {
        const adminCount = await ChatParticipant.count({
          where: {
            chat_id: chatId,
            role: "GROUP_ADMIN",
          },
        });

        if (adminCount === 1) {
          return res.status(400).json({ error: "Cannot demote the last group admin", });
        }
      }

      targetMembership.role = role;
      await targetMembership.save();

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

      if (message.is_pinned) {
        return res.status(409).json({ error: "This message is already pinned" });
      }

      message.is_pinned = true;
      message.pinned_by = userId;
      message.pinned_at = new Date();
      message.pinned_until = new Date(Date.now() + MESSAGE_PIN_DURATIONS[duration]);
      await message.save();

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

    const membership = await ChatParticipant.findOne({ where: { chat_id: chatId, user_id: userId } });
    const isSystemAdmin = req.user.system_role === "SYSTEM_ADMIN";

    if (!membership && !isSystemAdmin) {
      return res.status(403).json({ error: "You are not a participant of this chat", });
    }

    await expireStaleMessagePins(chatId);

    const pinned = await Message.findAll({
      where: { chat_id: chatId, is_pinned: true },
      include: [{ model: User, as: "sender", attributes: ["phone_number", "display_name", "avatar_url"] }],
      order: [["pinned_at", "DESC"]],
    });

    return res.status(200).json(pinned);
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

      message.is_pinned = false;
      message.pinned_by = null;
      message.pinned_at = null;
      message.pinned_until = null;
      await message.save();

      return res.status(200).json({ message: "Message unpinned" });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

module.exports = router;