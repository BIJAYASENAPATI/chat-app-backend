const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");

const { User, Chat, ChatParticipant, Message, MessageReaction, Notification, BlockedUser, Sequelize, } = require("../db/db");

const { Op } = Sequelize;

// Socket feature modules
const { registerCallHandlers, handleCallDisconnect, } = require("./call");
const { registerGroupCallHandlers, handleGroupCallDisconnect } = require("./group-call");
const registerScreenShareHandlers = require("./screen-share");
const { registerWhiteboardHandlers, handleWhiteboardDisconnect, } = require("./whiteboard");

let ioInstance = null;

async function isDirectChatBlocked(chatId, userId) {
    const chat = await Chat.findByPk(chatId, {
        include: [
            {
                model: User,
                as: "participants",
                attributes: ["phone_number"],
            },
        ],
    });

    if (!chat) {
        return false;
    }

    // Blocking does not affect GROUP chats
    if (chat.chat_type !== "DIRECT") {
        return false;
    }

    const participantIds = chat.participants.map(
        (participant) => participant.phone_number
    );

    const otherUser = participantIds.find(
        (id) => id !== userId
    );

    // Self chat
    if (!otherUser) {
        return false;
    }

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

    const uniqueMentions = [...new Set(mentions)];

    const participants = await ChatParticipant.findAll({
        where: {
            chat_id: chatId,
            user_id: { [Op.in]: uniqueMentions, },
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
        throw new Error(`Invalid mention user(s): ${invalidMentions.join(", ")}`);
    }

    return uniqueMentions;
}

function initSocket(httpServer) {
    const io = new Server(httpServer, {
        cors: { origin: "*" }, // tighten this to your frontend's origin in production
    });

    ioInstance = io;

    // Tracks which socket ids belong to which user, so we only flip
    // is_online false once ALL of a user's tabs/devices have disconnected.
    const onlineUsers = new Map(); // phone_number -> Set<socket.id>


    // ============================================================
    // SOCKET AUTHENTICATION
    // Only ACCESS TOKEN is accepted here, Refresh tokens are used only by POST /auth/refresh.
    io.use(async (socket, next) => {
        try {
            const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.split(" ")[1];

            if (!token) {
                return next(new Error("No access token provided"));
            }

            // Verify JWT signature + expiration
            const decoded = jwt.verify(
                token,
                process.env.JWT_SECRET
            );

            if (!decoded.phone_number) {
                return next(new Error("Invalid access token payload"));
            }

            // Make sure user still exists
            const user = await User.findByPk(decoded.phone_number);

            if (!user) {
                return next(new Error("User no longer exists"));
            }

            // Prevent disabled accounts from connecting
            if (user.is_active === false) {
                return next(new Error("This account has been disabled"));
            }

            // ============================================================
            // ACCOUNT MODERATION STATUS

            // Permanent ban
            if (user.account_status === "BANNED") {
                return next(new Error("Your account has been banned"));
            }


            // Temporary suspension
            if (user.account_status === "SUSPENDED") {

                const now = new Date();

                // Invalid suspension state
                if (!user.suspended_until) {
                    return next(new Error("Your account is temporarily suspended"));
                }

                const suspendedUntil = new Date(user.suspended_until);

                // Suspension still active
                if (suspendedUntil > now) {
                    return next(new Error("Your account is temporarily suspended"));
                }

                // Suspension expired -> automatically reactivate
                user.account_status = "ACTIVE";
                user.suspended_until = null;
                user.moderation_reason = null;
                user.moderated_by = null;
                user.moderated_at = null;

                await user.save();
            }

            // Use current database values instead of stale JWT values
            socket.user = {
                phone_number: user.phone_number,
                display_name: user.display_name,
                system_role: user.system_role,
            };

            return next();

        } catch (error) {
            if (error.name === "TokenExpiredError") {
                return next(new Error("Access token expired"));
            }

            return next(new Error("Invalid access token"));
        }
    });


    // ============================================================
    // CONNECTION
    io.on("connection", async (socket) => {
        const me = socket.user.phone_number;

        // ============================================================
        // REGISTER SOCKET FEATURE MODULES — EXACTLY ONCE

        registerCallHandlers(io, socket);
        registerGroupCallHandlers(io, socket);
        registerScreenShareHandlers(io, socket);
        registerWhiteboardHandlers(io, socket);

        try {
            // Personal room — lets the server reach this user by phone_number
            // regardless of which chat screen they currently have open.
            socket.join(`user:${me}`);

            // Auto-join every chat this user already belongs to, so messages
            // arrive live without the client having to "join" each one manually.
            const memberships = await ChatParticipant.findAll({ where: { user_id: me } });
            memberships.forEach((m) => socket.join(`chat:${m.chat_id}`));

            // Presence: mark online only when this is the user's FIRST active socket
            if (!onlineUsers.has(me)) onlineUsers.set(me, new Set());
            onlineUsers.get(me).add(socket.id);

            if (onlineUsers.get(me).size === 1) {
                await User.update({ is_online: true }, { where: { phone_number: me } });
                io.emit("userOnline", { userId: me });
            }

            // Auto deliver pending messages when this user reconnects
            const myChatIds = memberships.map((m) => m.chat_id);

            if (myChatIds.length > 0) {

                const pendingMessages = await Message.findAll({
                    where: {
                        chat_id: { [Op.in]: myChatIds },
                        sender_id: { [Op.ne]: me },
                        status: "SENT"
                    },
                    attributes: ["id", "chat_id"]
                });

                if (pendingMessages.length > 0) {

                    const ids = pendingMessages.map((m) => m.id);
                    await Message.update(
                        { status: "DELIVERED" },
                        { where: { id: { [Op.in]: ids } } }
                    );

                    const affectedChats = [...new Set(pendingMessages.map((m) => m.chat_id)),];

                    affectedChats.forEach((chat_id) => {

                        io.to(`chat:${chat_id}`).emit("messageDelivered",
                            { chat_id, message_id: null, status: "DELIVERED", }
                        );
                    });
                }
            }
        } catch (err) {
            socket.emit("errorEvent", { error: err.message });
        }


        // ============================================================
        // join → explicitly join a chat room (e.g. right after creating a new
        // conversation, so you don't have to reconnect to start receiving it)
        socket.on("join", async ({ chat_id }) => {
            try {
                const membership = await ChatParticipant.findOne({ where: { chat_id, user_id: me } });
                if (!membership) {
                    return socket.emit("errorEvent", { error: "You are not a participant of this chat" });
                }
                socket.join(`chat:${chat_id}`);
            } catch (err) {
                socket.emit("errorEvent", { error: err.message });
            }
        });


        // ============================================================
        // SEND MESSAGE
        socket.on("sendMessage",
            async ({ chat_id, type, content, reply_to_id, mentions, }) => {
                try {
                    if (!chat_id || !content) {
                        return socket.emit("errorEvent", { error: "chat_id and content are required", });
                    }

                    // Check membership
                    const membership = await ChatParticipant.findOne({
                        where: { chat_id, user_id: me, },
                    });

                    if (!membership) {
                        return socket.emit("errorEvent", { error: "You are not a participant of this chat", });
                    }

                    // ------------------------------------------------
                    // BLOCK CHECK
                    // DIRECT -> blocked users cannot message
                    // GROUP  -> blocking does not affect messaging
                    const blocked = await isDirectChatBlocked(chat_id, me);

                    if (blocked) {
                        return socket.emit("errorEvent", { error: "You cannot message this user", });
                    }

                    // ------------------------------------------------
                    // VALIDATE MENTIONS
                    let validMentions = [];

                    try {
                        validMentions = await validateMentions(
                            chat_id, mentions
                        );
                    } catch (error) {
                        return socket.emit("errorEvent", { error: error.message, });
                    }

                    // ------------------------------------------------
                    // VALIDATE REPLY
                    if (reply_to_id) {
                        const original = await Message.findOne({
                            where: { id: reply_to_id, chat_id, },
                        });

                        if (!original) {
                            return socket.emit("errorEvent", { error: "reply_to_id does not belong to this chat", });
                        }
                    }

                    // ------------------------------------------------
                    // CREATE MESSAGE
                    const message = await Message.create({
                        chat_id,
                        sender_id: me,
                        type: type || "TEXT",
                        content,
                        status: "SENT",
                        reply_to_id: reply_to_id || null,

                        // IMPORTANT:  Your Message model must contain `mentions`
                        mentions: validMentions,
                    });

                    // ------------------------------------------------
                    // BROADCAST MESSAGE
                    io.to(`chat:${chat_id}`).emit("receiveMessage", message);

                    // ------------------------------------------------
                    // FIND OTHER PARTICIPANTS
                    const otherParticipants = await ChatParticipant.findAll({
                        where: {
                            chat_id,
                            user_id: { [Op.ne]: me, },
                        },
                        include: [
                            {
                                model: User,
                                attributes: ["phone_number", "display_name", "is_online",],
                            },
                        ],
                    });

                    // ------------------------------------------------
                    // ONLINE DELIVERY
                    const onlineParticipants = otherParticipants.filter(
                        (participant) => onlineUsers.has(
                            participant.user_id
                        ) &&
                            onlineUsers.get(
                                participant.user_id
                            ).size > 0
                    );

                    if (onlineParticipants.length > 0) {
                        await message.update({ status: "DELIVERED", });

                        io.to(`chat:${chat_id}`).emit("messageDelivered",
                            {
                                chat_id,
                                message_id: message.id,
                                status: "DELIVERED",
                            }
                        );
                    }

                    // ------------------------------------------------
                    // OFFLINE NOTIFICATIONS
                    const now = new Date();

                    const offlineParticipants = otherParticipants.filter(
                        (participant) => !onlineUsers.has(
                            participant.user_id
                        ) ||
                            onlineUsers.get(
                                participant.user_id
                            ).size === 0
                    );

                    const notifyList = offlineParticipants.filter(
                        (participant) => {
                            const isMentioned = validMentions.includes(participant.user_id);

                            const isMuted = participant.is_muted === true && (
                                participant.mute_until === null || new Date(participant.mute_until) > now
                            );

                            // Mention always overrides mute
                            if (isMentioned) {
                                return true;
                            }

                            // Muted users do not receive
                            // normal message notification
                            if (isMuted) {
                                return false;
                            }

                            return true;
                        }
                    );

                    if (notifyList.length > 0) {
                        await Notification.bulkCreate(
                            notifyList.map(
                                (participant) => {
                                    const isMentioned = validMentions.includes(participant.user_id);

                                    return {
                                        user_id: participant.user_id,
                                        type: "NEW_MESSAGE",
                                        chat_id,
                                        message_id: message.id,

                                        body: isMentioned
                                            ? `${socket.user.display_name || me} mentioned you`
                                            : `New message from ${socket.user.display_name || me}`,

                                        is_read: false,
                                        is_mention: isMentioned,
                                    };
                                }
                            )
                        );
                    }
                } catch (err) {
                    console.error("sendMessage error:", err);
                    socket.emit("errorEvent", { error: err.message, });
                }
            }
        );


        // typing → notify everyone else in the chat room that you're typing
        socket.on("typing", async ({ chat_id }) => {
            try {
                if (!chat_id) return socket.emit("errorEvent", { error: "chat_id is required" });

                const membership = await ChatParticipant.findOne({ where: { chat_id, user_id: me } });
                if (!membership) {
                    return socket.emit("errorEvent", { error: "You are not a participant of this chat" });
                }

                // broadcast, not emit — excludes the typer, so you don't see your own indicator
                socket.to(`chat:${chat_id}`).emit("typing", { chat_id, userId: me });
            } catch (err) {
                socket.emit("errorEvent", { error: err.message });
            }
        });

        // stopTyping → clear the indicator for everyone else in the room
        socket.on("stopTyping", async ({ chat_id }) => {
            try {
                if (!chat_id) {
                    return socket.emit("errorEvent", { error: "chat_id is required", });
                }

                const membership = await ChatParticipant.findOne({
                    where: { chat_id, user_id: me, },
                });

                if (!membership) {
                    return socket.emit("errorEvent", { error: "You are not a participant of this chat", });
                }

                socket.to(`chat:${chat_id}`).emit("stopTyping", { chat_id, userId: me, });

            } catch (err) {
                socket.emit("errorEvent", { error: err.message, });
            }
        });

        // ============================================================
        // MESSAGE SEEN
        socket.on("messageSeen", async ({ chat_id, message_id }) => {
            try {
                if (!chat_id) {
                    return socket.emit("errorEvent", {
                        error: "chat_id is required",
                    });
                }


                // ====================================================
                // 1. VERIFY CHAT MEMBERSHIP
                // ====================================================
                const membership = await ChatParticipant.findOne({
                    where: {
                        chat_id,
                        user_id: me,
                    },
                });


                if (!membership) {
                    return socket.emit("errorEvent", {
                        error: "You are not a participant of this chat",
                    });
                }


                // ====================================================
                // 2. SPECIFIC MESSAGE READ
                // ====================================================
                if (message_id) {
                    const message = await Message.findOne({
                        where: {
                            id: message_id,
                            chat_id,
                        },
                    });


                    if (!message) {
                        return socket.emit("errorEvent", {
                            error: "Message not found",
                        });
                    }


                    // Sender cannot mark their own message as READ
                    if (message.sender_id === me) {
                        return socket.emit("errorEvent", {
                            error: "Sender cannot mark own message as READ",
                        });
                    }


                    // =================================================
                    // 3. UPDATE PER-USER READ POINTER
                    //
                    // IMPORTANT:
                    // Never allow the pointer to move backwards.
                    // =================================================
                    const incomingMessageId = Number(message.id);

                    await ChatParticipant.update(
                        {
                            last_read_message_id: incomingMessageId,
                        },
                        {
                            where: {
                                chat_id,
                                user_id: me,

                                [Op.or]: [
                                    {
                                        last_read_message_id: null,
                                    },
                                    {
                                        last_read_message_id: {
                                            [Op.lt]: incomingMessageId,
                                        },
                                    },
                                ],
                            },
                        }
                    );


                    // =================================================
                    // 4. KEEP EXISTING MESSAGE STATUS BEHAVIOR
                    //
                    // The pointer above must be updated BEFORE this.
                    // =================================================
                    if (message.status !== "READ") {
                        message.status = "READ";

                        await message.save();


                        const seenAt = new Date();

                        io.to(`chat:${chat_id}`).emit("messageSeen",
                            {
                                chat_id,
                                message_id: message.id,
                                status: "READ",
                                seenBy: me,
                                seenAt,
                            }
                        );
                    }

                    return;
                }


                // ====================================================
                // 5. NO message_id
                //
                // Means: "I have read everything currently in this chat."
                // ====================================================
                const latestMessage = await Message.findOne({
                    where: { chat_id, },
                    attributes: ["id",],

                    order: [
                        [
                            "id",
                            "DESC",
                        ],
                    ],
                });


                // Move read pointer to latest message currently
                // present in the chat.
                if (latestMessage) {
                    const latestMessageId = Number(latestMessage.id);

                    await ChatParticipant.update(
                        {
                            last_read_message_id: latestMessageId,
                        },
                        {
                            where: {
                                chat_id,
                                user_id: me,

                                [Op.or]: [
                                    {
                                        last_read_message_id: null,
                                    },
                                    {
                                        last_read_message_id: {
                                            [Op.lt]: latestMessageId,
                                        },
                                    },
                                ],
                            },
                        }
                    );
                }


                // ====================================================
                // 6. KEEP EXISTING BULK READ UPDATE
                // ====================================================
                const where = {
                    chat_id,

                    sender_id: {
                        [Op.ne]: me,
                    },

                    status: {
                        [Op.ne]: "READ",
                    },
                };

                const seenAt = new Date();

                const [count] = await Message.update(
                    {
                        status: "READ",
                    },
                    {
                        where,
                    }
                );


                if (count > 0) {
                    io.to(`chat:${chat_id}`).emit("messageSeen",
                        {
                            chat_id,
                            message_id: null,
                            status: "READ",
                            seenBy: me,
                            seenAt,
                        }
                    );
                }

            } catch (err) {
                console.error("messageSeen error:", err);

                socket.emit("errorEvent",
                    {
                        error: err.message,
                    }
                );
            }
        });

        // Delete message for everyone
        socket.on("deleteMessage", async ({ message_id }) => {
            try {

                if (!message_id) {
                    return socket.emit("errorEvent", { error: "message_id is required", });
                }

                const message = await Message.findByPk(message_id);

                if (!message) {
                    return socket.emit("errorEvent", { error: "Message not found", });
                }

                const membership = await ChatParticipant.findOne({
                    where: { chat_id: message.chat_id, user_id: me, },
                });

                if (!membership) {
                    return socket.emit("errorEvent", { error: "You are not a participant of this chat", });
                }

                const meUser = await User.findByPk(me);
                const isOwner = message.sender_id === me;
                const isAdmin = meUser && meUser.system_role === "SYSTEM_ADMIN";

                if (!isOwner && !isAdmin) {
                    return socket.emit("errorEvent", { error: "You can only delete your own messages", });
                }

                if (message.deleted_for_everyone) {
                    return;
                }

                message.deleted_for_everyone = true;
                await message.save();

                io.to(`chat:${message.chat_id}`).emit("messageDeleted",
                    { chat_id: message.chat_id, message_id: message.id, }
                );

            } catch (err) {
                socket.emit("errorEvent", { error: err.message, });
            }
        });

        // React to a message
        socket.on("reactMessage", async ({ message_id, emoji }) => {
            try {

                if (!message_id || !emoji) {
                    return socket.emit("errorEvent", { error: "message_id and emoji are required", });
                }

                const message = await Message.findByPk(message_id);

                if (!message) {
                    return socket.emit("errorEvent", { error: "Message not found", });
                }

                const membership = await ChatParticipant.findOne({
                    where: { chat_id: message.chat_id, user_id: me, },
                });

                if (!membership) {
                    return socket.emit("errorEvent", { error: "You are not a participant of this chat", });
                }

                await MessageReaction.upsert({ message_id, user_id: me, emoji, });

                io.to(`chat:${message.chat_id}`).emit("messageReaction", {
                    chat_id: message.chat_id, message_id, userId: me, emoji, action: "added",
                });

            } catch (err) {
                socket.emit("errorEvent", { error: err.message, });
            }
        });


        // Remove reaction
        socket.on("removeReaction", async ({ message_id }) => {
            try {
                if (!message_id) {
                    return socket.emit("errorEvent", { error: "message_id is required", });
                }

                const message = await Message.findByPk(message_id);

                if (!message) {
                    return socket.emit("errorEvent", { error: "Message not found", });
                }

                const deleted = await MessageReaction.destroy({
                    where: { message_id, user_id: me, },
                });

                if (!deleted) {
                    return;
                }

                io.to(`chat:${message.chat_id}`).emit("messageReaction", {
                    chat_id: message.chat_id, message_id,
                    userId: me,
                    emoji: null,
                    action: "removed",
                });

            } catch (err) {
                socket.emit("errorEvent", { error: err.message, });
            }
        });

        // disconnecting → fires while the socket is still in its rooms, so we can
        // clear any typing indicator left behind if the tab closes mid-type
        socket.on("disconnecting", () => {
            for (const room of socket.rooms) {
                if (room.startsWith("chat:")) {
                    const chat_id = room.split(":")[1];
                    socket.to(room).emit("stopTyping", { chat_id, userId: me });
                }
            }
        });


        // DISCONNECT → only flip offline once the user's last socket closes
        // ============================================================
        // Only mark offline / clean up calls when the user's LAST
        // active socket disconnects.
        socket.on("disconnect", async () => {
            try {
                const sockets = onlineUsers.get(me);

                if (!sockets) {
                    return;
                }

                sockets.delete(socket.id);

                // User still has another tab/device connected
                if (sockets.size > 0) {
                    return;
                }

                onlineUsers.delete(me);

                // ====================================================
                // 1:1 CALL CLEANUP
                await handleCallDisconnect(io, me);

                // ====================================================
                // GROUP CALL CLEANUP
                handleGroupCallDisconnect(io, socket, me);

                // ====================================================
                // WHITEBOARD CLEANUP
                handleWhiteboardDisconnect(me);

                // ====================================================
                // PRESENCE
                const lastSeen = new Date();

                await User.update(
                    {
                        is_online: false,
                        last_seen: lastSeen,
                    },
                    {
                        where: { phone_number: me, },
                    }
                );

                io.emit("userOffline", {
                    userId: me,
                    lastSeen,
                });

            } catch (err) {
                console.error("disconnect handler error:", err.message);
            }
        });
    });

    return io;
}

function getIO() {

    if (!ioInstance) {
        throw new Error("Socket.IO has not been initialized");
    }

    return ioInstance;
}

module.exports = initSocket;
module.exports.getIO = getIO;