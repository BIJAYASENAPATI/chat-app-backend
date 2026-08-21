const { relayToUser, markBusy, clearBusy, isBusy, } = require("../utils/call-helper");

const { ChatParticipant, Chat, } = require("../db/db");


// Each participant creates one RTCPeerConnection per other participant.
//
// Important: Group signaling uses its own events
//
// This avoids conflicts with the 1:1 call.js handlers.
// ============================================================


const rooms = new Map();


// Mesh becomes expensive quickly.
// Max 6 participants for this implementation.

const MAX_MESH_PARTICIPANTS = 6;

// ============================================================
// ROOM HELPER

function getRoom(chatId) {

    if (!rooms.has(chatId)) {
        rooms.set(chatId, new Set());
    }

    return rooms.get(chatId);
}

// ============================================================
// REGISTER GROUP CALL HANDLERS

function registerGroupCallHandlers(io, socket) {

    const me = socket.user.phone_number;

    // ========================================================
    // JOIN GROUP CALL

    socket.on("joinCall", async ({ chat_id }) => {

        try {
            if (!chat_id) {
                return socket.emit("errorEvent", { error: "chat_id is required", });
            }

            // -----------------------------------------------
            // Check chat

            const chat = await Chat.findByPk(chat_id);

            if (!chat) {
                return socket.emit("errorEvent", { error: "Chat not found", });
            }

            // Only GROUP chats
            if (chat.chat_type !== "GROUP") {
                return socket.emit("errorEvent", { error: "Group calls require a GROUP chat", });
            }


            // -----------------------------------------------
            // Check membership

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

            const room = getRoom(chat_id);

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
                return socket.emit("errorEvent", { error: "You are already in a call", });
            }

            // -----------------------------------------------
            // Mesh limit

            if (room.size >= MAX_MESH_PARTICIPANTS) {

                return socket.emit(
                    "errorEvent",
                    { error: `This call is full (mesh calls are capped at ${MAX_MESH_PARTICIPANTS} participants)`, }
                );
            }

            // Everyone already in room
            const existing = [...room];

            // -----------------------------------------------
            // Join

            room.add(me);
            markBusy(me, "GROUP", chat_id);

            socket.join(
                `call:${chat_id}`
            );

            // -----------------------------------------------
            // Tell newcomer who's already here

            socket.emit("existingParticipants", {
                chat_id,
                participants: existing,
            }
            );

            // -----------------------------------------------
            // Tell existing participants

            socket
                .to(`call:${chat_id}`)
                .emit("userJoinedCall",
                    { chat_id, userId: me, }
                );


        } catch (err) {
            console.error("joinCall error:", err);
            socket.emit("errorEvent", { error: err.message, });
        }
    });

    // ========================================================
    // LEAVE GROUP CALL

    socket.on("leaveCall", ({ chat_id }) => {

        if (!chat_id) {
            return socket.emit("errorEvent", { error: "chat_id is required", });
        }

        leaveRoom(io, socket, chat_id, me);
    });

    // ========================================================
    // GROUP WEBRTC OFFER

    socket.on("groupWebrtcOffer", ({
        chat_id,
        to,
        offer,
    }) => {

        if (!chat_id || !to || !offer) {
            return socket.emit("errorEvent", { error: "chat_id, to and offer are required", });
        }

        const room = rooms.get(chat_id);

        if (!room || !room.has(me) || !room.has(to)) {
            return socket.emit("errorEvent", { error: "Not both in this call", });
        }

        relayToUser(
            io,
            me,
            to,
            "groupWebrtcOffer",
            { chat_id, offer, }
        );
    }
    );

    // ========================================================
    // GROUP WEBRTC ANSWER

    socket.on("groupWebrtcAnswer", ({
        chat_id,
        to,
        answer,
    }) => {

        if (!chat_id || !to || !answer) {
            return socket.emit("errorEvent", { error: "chat_id, to and answer are required", });
        }

        const room = rooms.get(chat_id);

        if (!room || !room.has(me) || !room.has(to)) {
            return socket.emit("errorEvent", { error: "Not both in this call", });
        }


        relayToUser(
            io,
            me,
            to,
            "groupWebrtcAnswer",
            { chat_id, answer, }
        );
    }
    );

    // ========================================================
    // GROUP ICE

    socket.on("groupIceCandidate", ({
        chat_id,
        to,
        candidate,
    }) => {

        if (!chat_id || !to || !candidate) {
            return socket.emit("errorEvent", { error: "chat_id, to and candidate are required", });
        }

        const room = rooms.get(chat_id);

        if (!room || !room.has(me) || !room.has(to)) {
            return socket.emit("errorEvent", { error: "Not both in this call", });
        }

        relayToUser(
            io,
            me,
            to,
            "groupIceCandidate",
            { chat_id, candidate, }
        );
    }
    );
}

// ============================================================
// LEAVE ROOM

function leaveRoom(io, socket, chatId, userId) {

    const room = rooms.get(chatId);

    if (!room || !room.has(userId)) {
        return;
    }


    room.delete(userId);
    clearBusy(userId);

    socket.leave(`call:${chatId}`);

    // Notify remaining participants
    io
        .to(`call:${chatId}`)
        .emit("userLeftCall", {
            chat_id: chatId,
            userId,
        }
        );

    // Remove empty room
    if (room.size === 0) {
        rooms.delete(chatId);
    }
}

// ============================================================
// DISCONNECT CLEANUP

function handleGroupCallDisconnect(
    io,
    socket,
    userId
) {

    for (
        const [
            chatId,
            participants,
        ]
        of rooms
    ) {

        if (
            participants.has(userId)
        ) {

            leaveRoom(io, socket, chatId, userId);
        }
    }
}

module.exports = { registerGroupCallHandlers, handleGroupCallDisconnect, };