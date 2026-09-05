const { relayToUser, markBusy, clearBusy, isBusy } = require("../utils/call-helper");
const { ChatParticipant, Chat, Message, User, Sequelize } = require("../db/db");
const { Op } = Sequelize;

// Each participant creates one RTCPeerConnection per other participant.
// Group signaling uses its own events to avoid conflicts with 1:1 call handlers.

const rooms = new Map();

// ============================================================
// GROUP SCREEN SHARE STATE
//
// chat_id -> Set of users currently sharing their screen
const groupScreenSharers = new Map();

// Mesh becomes expensive quickly.
// Max 6 participants for this implementation.
const activeGroupCallDetails = new Map(); // String(chatId) -> { call_id, chat_id, call_type, initiator, initiator_name, started_at }

const MAX_MESH_PARTICIPANTS = 6;

// ============================================================
// ROOM HELPER

function getRoom(chatId) {
    const normId = String(chatId);
    if (!rooms.has(normId)) {
        rooms.set(normId, new Set());
    }
    return rooms.get(normId);
}

function getActiveGroupCalls() {
    const activeCalls = [];
    for (const [normId, room] of rooms) {
        if (room && room.size > 0) {
            const details = activeGroupCallDetails.get(normId) || {};
            activeCalls.push({
                chat_id: normId,
                participantCount: room.size,
                ...details,
            });
        }
    }
    return activeCalls;
}

// ============================================================
// GROUP SCREEN SHARE HELPER
function getScreenSharers(chatId) {

    if (!groupScreenSharers.has(chatId)) {
        groupScreenSharers.set(
            chatId,
            new Set()
        );
    }

    return groupScreenSharers.get(chatId);
}

// ============================================================
// REGISTER GROUP CALL HANDLERS

function registerGroupCallHandlers(io, socket) {
    const me = socket.user.phone_number;

    // ========================================================
    // START GROUP CALL (Initiates call & emits incomingGroupCall to participants)

    socket.on("startGroupCall", async ({ chat_id, call_type = "VIDEO" }) => {
        try {
            if (!chat_id) {
                return socket.emit("errorEvent", { error: "chat_id is required" });
            }

            const normChatId = String(chat_id);
            const chat = await Chat.findByPk(chat_id);
            if (!chat) {
                return socket.emit("errorEvent", { error: "Chat not found" });
            }

            if (chat.chat_type !== "GROUP") {
                return socket.emit("errorEvent", { error: "Group calls require a GROUP chat" });
            }

            const membership = await ChatParticipant.findOne({
                where: { chat_id, user_id: me },
            });

            if (!membership) {
                return socket.emit("errorEvent", { error: "You are not a participant of this chat" });
            }

            if (isBusy(me)) {
                return socket.emit("errorEvent", { error: "You are already in a call" });
            }

            const room = getRoom(normChatId);

            // Create or retrieve call session details
            let callDetails = activeGroupCallDetails.get(normChatId);
            const isNewCall = !callDetails || room.size === 0;

            if (isNewCall) {
                let messageDbId = null;
                try {
                    const contentJson = JSON.stringify({
                        callType: call_type.toUpperCase(),
                        status: "ACCEPTED",
                        duration: 0,
                        isGroup: true,
                    });

                    const newMessage = await Message.create({
                        chat_id,
                        sender_id: me,
                        type: "CALL",
                        content: contentJson,
                        status: "SENT",
                    });
                    messageDbId = newMessage.id;

                    const fullMessage = await Message.findByPk(newMessage.id, {
                        include: [
                            {
                                model: User,
                                as: "sender",
                                attributes: ["phone_number", "display_name", "avatar_url"],
                            },
                        ],
                    });

                    await Chat.update({ updated_at: new Date() }, { where: { id: chat_id } });

                    if (io && fullMessage) {
                        io.to(`chat:${normChatId}`).emit("receiveMessage", fullMessage);
                        io.to(`chat:${normChatId}`).emit("newMessage", fullMessage);
                    }
                } catch (msgErr) {
                    console.error("Group call message creation error:", msgErr.message);
                }

                callDetails = {
                    call_id: `group-${normChatId}-${Date.now()}`,
                    chat_id: normChatId,
                    call_type: call_type.toUpperCase(),
                    initiator: me,
                    initiator_name: socket.user.display_name || me,
                    started_at: new Date().toISOString(),
                    messageDbId,
                };
                activeGroupCallDetails.set(normChatId, callDetails);
            }

            // Join initiator into call room
            room.add(me);
            markBusy(me, "GROUP", normChatId);
            socket.join(`call:${normChatId}`);

            socket.emit("groupCallStarted", callDetails);

            // Ring other group participants ONLY if starting a brand new call
            if (isNewCall) {
                const otherParticipants = await ChatParticipant.findAll({
                    where: {
                        chat_id,
                        user_id: { [Op.ne]: me },
                    },
                    attributes: ["user_id"],
                });

                // Emit incomingGroupCall to each member's personal room
                otherParticipants.forEach((p) => {
                    io.to(`user:${p.user_id}`).emit("incomingGroupCall", callDetails);
                });
            }

        } catch (err) {
            console.error("startGroupCall error:", err);
            socket.emit("errorEvent", { error: err.message });
        }
    });

    // ========================================================
    // DISCOVER ACTIVE GROUP CALLS (For reconnected / discovering users)

    socket.on("discoverGroupCalls", async () => {
        try {
            const memberships = await ChatParticipant.findAll({
                where: { user_id: me },
                attributes: ["chat_id"],
            });

            const myChatIds = memberships.map((m) => String(m.chat_id));
            const activeCalls = [];

            for (const [chatId, room] of rooms) {
                const normId = String(chatId);
                if (myChatIds.includes(normId) && room.size > 0) {
                    const details = activeGroupCallDetails.get(normId) || {};
                    activeCalls.push({
                        chat_id: normId,
                        participantCount: room.size,
                        isInCall: room.has(me),
                        ...details,
                    });
                }
            }

            socket.emit("activeGroupCalls", { calls: activeCalls });
        } catch (err) {
            console.error("discoverGroupCalls error:", err);
            socket.emit("errorEvent", { error: err.message });
        }
    });

    // ========================================================
    // JOIN GROUP CALL

    socket.on("joinCall", async ({ chat_id }) => {
        try {
            if (!chat_id) {
                return socket.emit("errorEvent", { error: "chat_id is required" });
            }

            const normChatId = String(chat_id);
            const chat = await Chat.findByPk(chat_id);
            if (!chat) {
                return socket.emit("errorEvent", { error: "Chat not found" });
            }

            if (chat.chat_type !== "GROUP") {
                return socket.emit("errorEvent", { error: "Group calls require a GROUP chat" });
            }

            const membership = await ChatParticipant.findOne({
                where: {
                    chat_id,
                    user_id: me,
                },
            });

            if (!membership) {
                return socket.emit("errorEvent", { error: "You are not a participant of this chat" });
            }

            const room = getRoom(normChatId);

            // -----------------------------------------------
            // Already joined
            if (room.has(me)) {

                return socket.emit("existingParticipants", {
                    chat_id,

                    participants:
                        [...room].filter(
                            (id) => id !== me
                        ),
                }
                );
            }

            // -----------------------------------------------
            // Busy check
            if (isBusy(me)) {
                return socket.emit("errorEvent", { error: "You are already in a call" });
            }

            if (room.size >= MAX_MESH_PARTICIPANTS) {
                return socket.emit("errorEvent", {
                    error: `This call is full (mesh calls are capped at ${MAX_MESH_PARTICIPANTS} participants)`,
                });
            }

            const existing = [...room];

            // -----------------------------------------------
            // Tell newcomer who's already here
            const key = `${normChatId}:${me}`;
            if (disconnectGraceTimeouts.has(key)) {
                clearTimeout(disconnectGraceTimeouts.get(key));
                disconnectGraceTimeouts.delete(key);
            }

            room.add(me);
            markBusy(me, "GROUP", normChatId);
            socket.join(`call:${normChatId}`);

            socket.emit("existingParticipants", {
                chat_id: normChatId,
                participants: existing,
                callDetails: activeGroupCallDetails.get(normChatId) || null,
            });

            socket.to(`call:${normChatId}`).emit("userJoinedCall", {
                chat_id: normChatId,
                userId: me,
            });
        } catch (err) {
            console.error("joinCall error:", err);
            socket.emit("errorEvent", { error: err.message });
        }
    });


    // ========================================================
    // LEAVE GROUP CALL
    socket.on("leaveCall", ({ chat_id }) => {
        if (!chat_id) {
            return socket.emit("errorEvent", { error: "chat_id is required" });
        }
        leaveRoom(io, socket, chat_id, me);
    });

    // ========================================================
    // START GROUP SCREEN SHARE
    //
    // Actual screen video/audio travels through WebRTC.
    // Backend only validates the active group call and
    // notifies the other participants.
    socket.on("groupScreenShareStart",
        ({
            chat_id,
            includeAudio = false,
        }) => {

            try {

                if (!chat_id) {
                    return socket.emit("errorEvent",
                        {
                            error: "chat_id is required",
                        }
                    );
                }

                const normChatId = String(chat_id);

                // User must actually be inside this
                // active group call.
                const room = rooms.get(normChatId);

                if (!room || !room.has(me)) {
                    return socket.emit("errorEvent",
                        {
                            error: "You are not in this group call",
                        }
                    );
                }

                const sharers = getScreenSharers(normChatId);

                // Already sharing -> do nothing.
                // Prevent duplicate start events.
                if (sharers.has(me)) {
                    return;
                }

                sharers.add(me);

                // Notify everyone else already
                // inside the active call.
                socket
                    .to(
                        `call:${normChatId}`
                    )
                    .emit("groupScreenShareStarted",
                        {
                            chat_id: normChatId,
                            userId: me,
                            includeAudio: !!includeAudio,
                        }
                    );

            } catch (err) {
                console.error("groupScreenShareStart error:", err);

                socket.emit("errorEvent", {
                    error: err.message,
                }
                );
            }
        }
    );


    // ========================================================
    // STOP GROUP SCREEN SHARE
    socket.on("groupScreenShareStop", ({ chat_id }) => {
        try {
            if (!chat_id) {
                return socket.emit("errorEvent", {
                    error: "chat_id is required",
                });
            }

            const normChatId = String(chat_id);

            const room = rooms.get(normChatId);

            if (!room || !room.has(me)) {
                return socket.emit("errorEvent", {
                    error: "You are not in this group call",
                });
            }

            const sharers = groupScreenSharers.get(normChatId);

            // User wasn't sharing.
            if (!sharers || !sharers.has(me)) {
                return;
            }

            sharers.delete(me);

            if (sharers.size === 0) {
                groupScreenSharers.delete(normChatId);
            }

            socket
                .to(`call:${normChatId}`)
                .emit("groupScreenShareStopped", {
                    chat_id: normChatId,
                    userId: me,
                });

        } catch (err) {
            console.error("groupScreenShareStop error:", err);

            socket.emit("errorEvent", {
                error: err.message,
            });
        }
    });


    // ========================================================
    // GROUP WEBRTC OFFER
    socket.on("groupWebrtcOffer", ({ chat_id, to, offer }) => {
        if (!chat_id || !to || !offer) {
            return socket.emit("errorEvent", { error: "chat_id, to and offer are required" });
        }
        const normChatId = String(chat_id);
        const room = rooms.get(normChatId);
        if (!room || !room.has(me) || !room.has(to)) {
            return socket.emit("errorEvent", { error: "Not both in this call" });
        }
        relayToUser(io, me, to, "groupWebrtcOffer", { chat_id: normChatId, offer });
    });


    // ========================================================
    // GROUP WEBRTC ANSWER

    socket.on("groupWebrtcAnswer", ({ chat_id, to, answer }) => {
        if (!chat_id || !to || !answer) {
            return socket.emit("errorEvent", { error: "chat_id, to and answer are required" });
        }
        const normChatId = String(chat_id);
        const room = rooms.get(normChatId);
        if (!room || !room.has(me) || !room.has(to)) {
            return socket.emit("errorEvent", { error: "Not both in this call" });
        }
        relayToUser(io, me, to, "groupWebrtcAnswer", { chat_id: normChatId, answer });
    });

    // ========================================================
    // GROUP ICE

    socket.on("groupIceCandidate", ({ chat_id, to, candidate }) => {
        if (!chat_id || !to || !candidate) {
            return socket.emit("errorEvent", { error: "chat_id, to and candidate are required" });
        }
        const normChatId = String(chat_id);
        const room = rooms.get(normChatId);
        if (!room || !room.has(me) || !room.has(to)) {
            return socket.emit("errorEvent", { error: "Not both in this call" });
        }
        relayToUser(io, me, to, "groupIceCandidate", { chat_id: normChatId, candidate });
    });
}

// ============================================================
// LEAVE ROOM
function leaveRoom(io, socket, chatId, userId) {
    const normChatId = String(chatId);
    const room = rooms.get(normChatId);
    const details = activeGroupCallDetails.get(normChatId);
    const isInitiator = details && String(details.initiator) === String(userId);

    if (!room) return;
    if (!room.has(userId) && !isInitiator) return;

    // ------------------------------------------------------------
    // Stop screen sharing automatically if this user
    // leaves/disconnects while sharing.
    const sharers = groupScreenSharers.get(normChatId);

    if (sharers && sharers.has(userId)) {
        sharers.delete(userId);

        io.to(`call:${normChatId}`).emit("groupScreenShareStopped", {
            chat_id: normChatId,
            userId,
        });

        if (sharers.size === 0) {
            groupScreenSharers.delete(normChatId);
        }
    }
    room.delete(userId);
    clearBusy(userId);
    if (socket) {
        try {
            socket.leave(`call:${normChatId}`);
        } catch (_) { }
    }

    io.to(`call:${normChatId}`).emit("userLeftCall", {
        chat_id: normChatId,
        userId,
    });

    if (room.size === 0 || isInitiator) {
        const remainingUsers = [...room];

        if (isInitiator && room.size > 0) {
            for (const remainingUserId of room) {
                clearBusy(remainingUserId);
            }
            room.clear();
        }

        rooms.delete(normChatId);
        groupScreenSharers.delete(normChatId);
        activeGroupCallDetails.delete(normChatId);

        const endPayload = {
            chat_id: normChatId,
            call_id: details ? details.call_id : null,
        };

        // Broadcast groupCallEnded to call room, chat room, and all participant user channels
        io.to(`call:${normChatId}`).emit("groupCallEnded", endPayload);
        io.to(`chat:${normChatId}`).emit("groupCallEnded", endPayload);
        for (const pid of remainingUsers) {
            io.to(`user:${pid}`).emit("groupCallEnded", endPayload);
        }
        if (userId) {
            io.to(`user:${userId}`).emit("groupCallEnded", endPayload);
        }

        const duration = details?.started_at
            ? Math.max(0, Math.round((Date.now() - new Date(details.started_at).getTime()) / 1000))
            : 0;

        (async () => {
            try {
                let targetMessageId = details?.messageDbId;
                if (!targetMessageId) {
                    const latestCallMsg = await Message.findOne({
                        where: { chat_id: normChatId, type: "CALL" },
                        order: [["created_at", "DESC"]],
                    });
                    if (latestCallMsg) {
                        targetMessageId = latestCallMsg.id;
                    }
                }

                if (targetMessageId) {
                    const existingMsg = await Message.findByPk(targetMessageId);
                    let finalDuration = duration;

                    if (existingMsg && existingMsg.content) {
                        try {
                            const parsed = typeof existingMsg.content === "string" ? JSON.parse(existingMsg.content) : existingMsg.content;
                            if (parsed.status === "ENDED" && Number(parsed.duration) > 0 && finalDuration === 0) {
                                finalDuration = Number(parsed.duration);
                            }
                        } catch (_) { }
                    }

                    const contentJson = JSON.stringify({
                        callType: details?.call_type || "VIDEO",
                        status: "ENDED",
                        duration: finalDuration,
                        isGroup: true,
                    });

                    await Message.update(
                        { content: contentJson },
                        { where: { id: targetMessageId } }
                    );

                    const updatedMsg = await Message.findByPk(targetMessageId, {
                        include: [
                            {
                                model: User,
                                as: "sender",
                                attributes: ["phone_number", "display_name", "avatar_url"],
                            },
                        ],
                    });

                    await Chat.update({ updated_at: new Date() }, { where: { id: normChatId } });

                    const allGroupParticipants = await ChatParticipant.findAll({
                        where: { chat_id: normChatId },
                        attributes: ["user_id"],
                    });

                    if (io && updatedMsg) {
                        io.to(`chat:${normChatId}`).emit("updateMessage", updatedMsg);
                        io.to(`chat:${normChatId}`).emit("receiveMessage", updatedMsg);
                        for (const member of allGroupParticipants) {
                            io.to(`user:${member.user_id}`).emit("updateMessage", updatedMsg);
                        }
                    }
                }

                if (io) {
                    io.emit("activeGroupCalls", { calls: getActiveGroupCalls() });
                }
            } catch (err) {
                console.error("Finalize group call message error:", err.message);
            }
        })();
    }
}

const GROUP_RECONNECT_GRACE_MS = 10000;
const disconnectGraceTimeouts = new Map();

// ============================================================
// DISCONNECT CLEANUP

function handleGroupCallDisconnect(io, socket, userId) {
    for (const [chatId, participants] of rooms) {
        if (participants.has(userId)) {
            const normChatId = String(chatId);
            let hasOtherCallSocket = false;

            if (io && socket) {
                const roomSockets = io.sockets.adapter.rooms.get(`call:${normChatId}`);
                if (roomSockets) {
                    for (const socketId of roomSockets) {
                        if (socketId !== socket.id) {
                            const otherSock = io.sockets.sockets.get(socketId);
                            if (otherSock && otherSock.user && String(otherSock.user.phone_number) === String(userId)) {
                                hasOtherCallSocket = true;
                                break;
                            }
                        }
                    }
                }
            }

            if (!hasOtherCallSocket) {
                const key = `${normChatId}:${userId}`;
                if (disconnectGraceTimeouts.has(key)) {
                    clearTimeout(disconnectGraceTimeouts.get(key));
                }

                // 10s grace period for browser tab refresh / temporary network blips
                const timer = setTimeout(() => {
                    disconnectGraceTimeouts.delete(key);
                    leaveRoom(io, null, normChatId, userId);
                }, GROUP_RECONNECT_GRACE_MS);

                disconnectGraceTimeouts.set(key, timer);
            }
        }
    }
}

module.exports = { registerGroupCallHandlers, handleGroupCallDisconnect };