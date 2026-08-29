const { relayToUser, markBusy, clearBusy, isBusy, } = require("../utils/call-helper");

const { ChatParticipant, Chat, } = require("../db/db");


// Each participant creates one RTCPeerConnection per other participant.
//
// Important: Group signaling uses its own events
//
// This avoids conflicts with the 1:1 call.js handlers.
// ============================================================


const rooms = new Map();

// ============================================================
// GROUP SCREEN SHARE STATE
//
// chat_id -> Set of users currently sharing their screen
const groupScreenSharers = new Map();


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
            const isStartingNewCall = room.size === 0;

            // ============================================================
            // INVITE GROUP MEMBERS TO A NEW GROUP CALL
            async function inviteGroupMembers(
                io,
                socket,
                chatId,
                initiator
            ) {

                const participants = await ChatParticipant.findAll({
                    where: { chat_id: chatId, },
                    attributes: ["user_id",],
                });

                for (const participant of participants) {

                    // Never invite the person who started the call
                    if (participant.user_id === initiator) {
                        continue;
                    }

                    io
                        .to(
                            `user:${participant.user_id}`
                        )
                        .emit("incomingGroupCall",
                            {
                                chat_id: chatId,
                                call_type: "GROUP",
                                initiator,
                                initiator_name: socket.user.display_name || initiator,
                            }
                        );
                }
            }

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
            socket.join(`call:${chat_id}`);

            // -----------------------------------------------
            // Incoming group-call invitations
            //
            // Only the FIRST participant starts the call.
            // Later participants are joining an existing call.

            if (isStartingNewCall) {

                await inviteGroupMembers(
                    io,
                    socket,
                    chat_id,
                    me
                );
            }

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
    // DISCOVER ACTIVE GROUP CALLS
    socket.on(
        "discoverGroupCalls",
        async () => {

            try {

                const memberships = await ChatParticipant.findAll({
                    where: { user_id: me, },
                    attributes: ["chat_id",],
                });

                const activeCalls = [];

                for (const membership of memberships) {

                    const room = rooms.get(
                        membership.chat_id
                    );

                    // No active call in this chat
                    if (!room || room.size === 0) {
                        continue;
                    }

                    // User is already in this call
                    if (room.has(me)) {
                        continue;
                    }

                    activeCalls.push({
                        chat_id: membership.chat_id,
                        call_type: "GROUP",
                        participants: [...room],
                    });
                }

                socket.emit("activeGroupCalls",
                    {
                        calls: activeCalls,
                    }
                );

            } catch (err) {
                console.error("discoverGroupCalls error:", err);

                socket.emit("errorEvent",
                    {
                        error: err.message,
                    }
                );
            }
        }
    );


    // ========================================================
    // LEAVE GROUP CALL
    socket.on("leaveCall", ({ chat_id }) => {

        if (!chat_id) {
            return socket.emit("errorEvent", { error: "chat_id is required", });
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

                // User must actually be inside this
                // active group call.
                const room = rooms.get(chat_id);

                if (!room || !room.has(me)) {
                    return socket.emit("errorEvent",
                        {
                            error: "You are not in this group call",
                        }
                    );
                }

                const sharers = getScreenSharers(chat_id);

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
                        `call:${chat_id}`
                    )
                    .emit("groupScreenShareStarted",
                        {
                            chat_id,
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
                }
                );
            }

            const room = rooms.get(chat_id);

            if (!room || !room.has(me)) {
                return socket.emit("errorEvent", {
                    error: "You are not in this group call",
                }
                );
            }

            const sharers = groupScreenSharers.get(chat_id);

            // User wasn't sharing.
            if (!sharers || !sharers.has(me)) {
                return;
            }

            sharers.delete(me);

            if (sharers.size === 0) {
                groupScreenSharers.delete(chat_id);
            }

            socket
                .to(
                    `call:${chat_id}`
                )
                .emit("groupScreenShareStopped", {
                    chat_id,
                    userId: me,
                }
                );

        } catch (err) {

            console.error("groupScreenShareStop error:", err);
            socket.emit("errorEvent", {
                error: err.message,
            }
            );
        }
    }
    );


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

    // ------------------------------------------------------------
    // Stop screen sharing automatically if this user
    // leaves/disconnects while sharing.
    const sharers = groupScreenSharers.get(chatId);

    if (sharers && sharers.has(userId)) {

        sharers.delete(userId);

        io
            .to(
                `call:${chatId}`
            )
            .emit("groupScreenShareStopped",
                {
                    chat_id: chatId,
                    userId,
                }
            );

        if (
            sharers.size === 0
        ) {
            groupScreenSharers.delete(chatId);
        }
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
        groupScreenSharers.delete(chatId);

        io
            .to(
                `chat:${chatId}`
            )
            .emit("groupCallEnded",
                { chat_id: chatId, }
            );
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