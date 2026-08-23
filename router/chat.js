const express = require("express");
const router = express.Router();
const { Op } = require("sequelize");

const { Chat, ChatParticipant, User, Message } = require("../db/db");
const authN = require("../middleware/authN");

const { body, param, query, } = require("express-validator");
const validate = require("../middleware/validate");
const validators = require("../middleware/validators");


router.use(authN);

// Helper: check whether user is ADMIN or SUPER_ADMIN
async function requireAdmin(chatId, userId) {
  const membership = await ChatParticipant.findOne({
    where: { chat_id: chatId, user_id: userId, },
  });

  return (membership && ["ADMIN", "SUPER_ADMIN"].includes(membership.role));
}

// Helper: get user's membership
async function getMembership(chatId, userId) {
  return await ChatParticipant.findOne({ where: { chat_id: chatId, user_id: userId, }, });
}

// Helper: transfer SUPER_ADMIN before current admin leaves
//
// Priority:
// 1. Existing ADMIN
// 2. Earliest joined MEMBER
async function transferSuperAdmin(chatId, leavingUserId) {
  // 1. Prefer an existing ADMIN
  let newSuperAdmin = await ChatParticipant.findOne({
    where: {
      chat_id: chatId,
      role: "ADMIN",
      user_id: { [Op.ne]: leavingUserId, },
    },
    order: [["joined_at", "ASC"]],
  });

  // 2. If no ADMIN exists, select earliest remaining MEMBER
  if (!newSuperAdmin) {
    newSuperAdmin = await ChatParticipant.findOne({
      where: {
        chat_id: chatId,
        role: "MEMBER",
        user_id: { [Op.ne]: leavingUserId, },
      },
      order: [["joined_at", "ASC"]],
    });
  }

  // 3. Nobody available
  if (!newSuperAdmin) {
    return null;
  }

  // 4. Promote selected user
  await newSuperAdmin.update({ role: "SUPER_ADMIN", });
  return newSuperAdmin;
}

// Helper: can this user pin/unpin messages in this chat?
// GROUP chats → admins only. DIRECT (or self-chat) → any participant.
async function canManagePins(chatId, userId) {
  const chat = await Chat.findByPk(chatId);
  if (!chat) return { chat: null, allowed: false };

  const membership = await ChatParticipant.findOne({ where: { chat_id: chatId, user_id: userId } });
  if (!membership) return { chat, allowed: false };

  if (chat.chat_type === "GROUP") {
    return { chat, allowed: ["ADMIN", "SUPER_ADMIN"].includes(membership.role) };
  }
  return { chat, allowed: true };
}

// Create DIRECT or GROUP chat
router.post("/",
  [
    body("chat_type")
      .isIn([
        "DIRECT",
        "GROUP",
      ])
      .withMessage(
        "chat_type must be DIRECT or GROUP"
      ),

    body("participant_ids")
      .isArray({ min: 1 })
      .withMessage(
        "participant_ids must be a non-empty array"
      ),

    body("participant_ids.*")
      .matches(
        /^\+?[1-9]\d{7,14}$/
      )
      .withMessage(
        "Each participant must be a valid phone number"
      ),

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

      // if (!chat_type || !["DIRECT", "GROUP"].includes(chat_type)) {
      //   return res.status(400).json({ error: "chat_type must be DIRECT or GROUP", });
      // }

      // if (
      //   !Array.isArray(participant_ids) ||
      //   participant_ids.length === 0
      // ) {
      //   return res.status(400).json({ error: "participant_ids (array of phone_numbers) is required", });
      // }

      // if (chat_type === "GROUP" && !group_name) {
      //   return res.status(400).json({ error: "group_name is required for GROUP chats", });
      // }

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

          // Creator becomes SUPER_ADMIN in groups
          role: user_id === creator && chat_type === "GROUP" ? "SUPER_ADMIN" : "MEMBER",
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
    const showArchived = req.query.archived === "true";

    const user = await User.findByPk(req.user.phone_number, {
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
// PATCH /api/chats/:id/pin
// Body:
// { "duration": "24h" }
// Allowed:
// 24h
// 7d
// 30d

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
// PATCH /api/chats/:id/unpin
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
// PATCH /api/chats/:id/mute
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
// PATCH /api/chats/:id/unmute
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
      const membership = await ChatParticipant.findOne({
        where: { chat_id: req.params.id, user_id: req.user.phone_number },
      });

      if (!membership) {
        return res.status(403).json({ error: "You are not a participant of this chat" });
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
        where: { chat_id: chatId, user_id: userId, },
      });

      if (!membership) {
        return res.status(404).json({ error: "You are not a participant of this chat", });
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

// GET /api/chats/:id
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

// POST /api/chats/:id/participants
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

      // if (!user_id) {
      //   return res.status(400).json({ error: "user_id is required", });
      // }

      const chat = await Chat.findByPk(chatId);

      if (!chat) {
        return res.status(404).json({ error: "Chat not found", });
      }

      if (chat.chat_type !== "GROUP") {
        return res.status(400).json({ error: "Can only add participants to GROUP chats", });
      }

      const isAdmin = await requireAdmin(
        chatId, req.user.phone_number
      );

      if (!isAdmin) {
        return res.status(403).json({ error: "Only group admins can add members", });
      }

      // Make sure user exists
      const user = await User.findByPk(user_id);

      if (!user) {
        return res.status(404).json({ error: "User not found", });
      }

      const [participant, created] =
        await ChatParticipant.findOrCreate({
          where: {
            chat_id: chatId,
            user_id,
          },
          defaults: { role: "MEMBER", },
        });

      if (!created) {
        return res.status(409).json({ error: "User already in chat", });
      }

      return res.status(201).json({ message: "Participant added", participant, });
    } catch (error) {
      return res.status(500).json({ error: error.message, });
    }
  });

// Remove another member OR leave using this endpoint.
//
// IMPORTANT: If SUPER_ADMIN removes/leaves, transfer SUPER_ADMIN first.
router.delete("/:id/participants/:userId",
  [
    validators.idParam("id"),

    param("userId")
      .trim()
      .matches(/^\+?[1-9]\d{7,14}$/)
      .withMessage(
        "userId must be a valid phone number"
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

      const requesterMembership = await getMembership(chatId, requester);
      const isSelf = targetUser === requester;
      const isAdmin = requesterMembership && ["ADMIN", "SUPER_ADMIN"].includes(requesterMembership.role);

      // User can remove themselves.
      // Removing another user requires ADMIN/SUPER_ADMIN.
      if (!isSelf && !isAdmin) {
        return res.status(403).json({ error: "Only group admins can remove other members", });
      }

      // ADMIN cannot remove SUPER_ADMIN
      if (
        !isSelf && targetMembership.role === "SUPER_ADMIN" && requesterMembership?.role !== "SUPER_ADMIN"
      ) {
        return res.status(403).json({ error: "Only the super admin can remove the super admin", });
      }

      // If SUPER_ADMIN is leaving/removing themselves,
      // transfer ownership first.
      if (
        isSelf && targetMembership.role === "SUPER_ADMIN"
      ) {
        const remainingCount = await ChatParticipant.count({
          where: { chat_id: chatId, },
        });

        // If other members exist, promote another user.
        if (remainingCount > 1) {
          await transferSuperAdmin(chatId, targetUser);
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

      // Count current members
      const memberCount = await ChatParticipant.count({
        where: { chat_id: chatId, },
      });

      // If SUPER_ADMIN is leaving
      if (membership.role === "SUPER_ADMIN") {
        // Other members exist → transfer SUPER_ADMIN
        if (memberCount > 1) {
          await transferSuperAdmin(chatId, userId);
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

// PATCH /api/chats/:id/participants/:userId/role
//
// Change MEMBER / ADMIN / SUPER_ADMIN
// Only SUPER_ADMIN can change roles.
router.patch("/:id/participants/:userId/role",
  [
    validators.idParam("id"),

    param("userId")
      .trim()
      .matches(/^\+?[1-9]\d{7,14}$/)
      .withMessage(
        "userId must be a valid phone number"
      ),

    body("role")
      .isIn([
        "MEMBER",
        "ADMIN",
        "SUPER_ADMIN",
      ])
      .withMessage(
        "role must be MEMBER, ADMIN, or SUPER_ADMIN"
      ),

    validate,
  ], async (req, res) => {
    try {
      const chatId = req.params.id;
      const targetUser = req.params.userId;
      const { role } = req.body;

      // if (
      //   !["MEMBER", "ADMIN", "SUPER_ADMIN"].includes(role)
      // ) {
      //   return res.status(400).json({ error: "Invalid role", });
      // }

      const requesterMembership = await ChatParticipant.findOne({
        where: {
          chat_id: chatId,
          user_id: req.user.phone_number,
        },
      });

      if (!requesterMembership || requesterMembership.role !== "SUPER_ADMIN") {
        return res.status(403).json({ error: "Only the super admin can change roles", });
      }

      const targetMembership = await ChatParticipant.findOne({
        where: { chat_id: chatId, user_id: targetUser, },
      });

      if (!targetMembership) {
        return res.status(404).json({ error: "Participant not found", });
      }

      // If assigning SUPER_ADMIN to another user,
      // demote current SUPER_ADMIN to ADMIN first.
      if (role === "SUPER_ADMIN") {
        await ChatParticipant.update(
          { role: "ADMIN", },
          {
            where: { chat_id: chatId, role: "SUPER_ADMIN", },
          }
        );
      }

      targetMembership.role = role;
      await targetMembership.save();

      return res.status(200).json({ message: "Role updated", participant: targetMembership, });
    } catch (error) {
      console.error(error);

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

// POST /api/chats/:chatId/messages/:messageId/pin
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

      const { chat, allowed } = await canManagePins(chatId, userId);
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
      console.error("Pin message error:", error);
      return res.status(500).json({ error: error.message });
    }
  });

// GET /api/chats/:chatId/pinned-messages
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
    if (!membership) {
      return res.status(403).json({ error: "You are not a participant of this chat" });
    }

    await expireStaleMessagePins(chatId);

    const pinned = await Message.findAll({
      where: { chat_id: chatId, is_pinned: true },
      include: [{ model: User, as: "sender", attributes: ["phone_number", "display_name", "avatar_url"] }],
      order: [["pinned_at", "DESC"]],
    });

    return res.status(200).json(pinned);
  } catch (error) {
    console.error("Get pinned messages error:", error);
    return res.status(500).json({ error: error.message });
  }
});

// DELETE /api/chats/:chatId/messages/:messageId/pin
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

      const { chat, allowed } = await canManagePins(chatId, userId);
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
      console.error("Unpin message error:", error);
      return res.status(500).json({ error: error.message });
    }
  });

module.exports = router;