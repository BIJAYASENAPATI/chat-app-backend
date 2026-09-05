const crypto = require("crypto");
const { relayToUser, markBusy, clearBusy, isBusy } = require("../utils/call-helper");

const { User, Chat, Call, Notification, Message, BlockedUser, Sequelize } = require("../db/db");
const { Op } = Sequelize;


// ============================================================
// 1-to-1 call state + DB persistence

const activeCalls = new Map();
// callId -> call object

const userActiveCall = new Map();
// phone_number -> callId

const RING_TIMEOUT_MS = 40 * 1000;
const RECONNECT_GRACE_PERIOD_MS = 8000; // 8 seconds grace period for tab refresh
const reconnectTimers = new Map(); // phone_number -> timeout

// ============================================================
// HELPERS
function getCallFor(userId) {
    const callId = userActiveCall.get(userId);

    if (!callId) {
        return null;
    }

    return activeCalls.get(callId) || null;
}

function otherPartyOf(call, userId) {
    return call.caller === userId ? call.callee : call.caller;
}

function cleanupCall(callId) {
    const call = activeCalls.get(callId);

    if (!call) {
        return;
    }

    if (call.timeout) {
        clearTimeout(call.timeout);
    }

    if (reconnectTimers.has(call.caller)) {
        clearTimeout(reconnectTimers.get(call.caller));
        reconnectTimers.delete(call.caller);
    }

    if (reconnectTimers.has(call.callee)) {
        clearTimeout(reconnectTimers.get(call.callee));
        reconnectTimers.delete(call.callee);
    }

    userActiveCall.delete(call.caller);
    userActiveCall.delete(call.callee);
    activeCalls.delete(callId);

    clearBusy(call.caller);
    clearBusy(call.callee);
}

// ============================================================
// CREATE CALL MESSAGE IN CHAT
async function createCallMessage(io, { chatId, callerId, callType, status, duration }) {
    if (!chatId) return;

    try {
        const contentJson = JSON.stringify({
            callType: callType || "AUDIO",
            status: status || "MISSED",
            duration: duration || 0,
        });

        const newMessage = await Message.create({
            chat_id: chatId,
            sender_id: callerId,
            type: "CALL",
            content: contentJson,
            status: "SENT",
        });

        const fullMessage = await Message.findByPk(newMessage.id, {
            include: [
                {
                    model: User,
                    as: "sender",
                    attributes: ["phone_number", "display_name", "avatar_url"],
                },
            ],
        });

        await Chat.update({ updated_at: new Date() }, { where: { id: chatId } });

        if (io) {
            io.to(`chat:${chatId}`).emit("receiveMessage", fullMessage);
            io.to(`chat:${chatId}`).emit("newMessage", fullMessage);
        }
    } catch (err) {
        console.error("createCallMessage error:", err.message);
    }
}

// ============================================================
// FIND DIRECT CHAT BETWEEN TWO USERS
async function findDirectChatId(userA, userB) {
    try {
        const { ChatParticipant } = require("../db/db");
        const participants = await ChatParticipant.findAll({
            where: { user_id: [userA, userB] },
            attributes: ["chat_id", "user_id"],
        });

        const chatCounts = {};
        for (const p of participants) {
            chatCounts[p.chat_id] = (chatCounts[p.chat_id] || 0) + 1;
            if (chatCounts[p.chat_id] === 2) {
                return p.chat_id;
            }
        }
        return null;
    } catch (err) {
        console.error("findDirectChatId error:", err.message);
        return null;
    }
}

// ============================================================
// MISSED CALL NOTIFICATION
async function createMissedCallNotification({
    calleeId,
    callerId,
    chatId,
    callDbId,
}) {
    try {
        const caller = await User.findByPk(callerId);

        await Notification.create({
            user_id: calleeId,
            type: "MISSED_CALL",
            chat_id: chatId || null,
            call_id: callDbId || null,
            body: `Missed call from ${caller?.display_name || callerId}`,
            is_read: false,
        });

    } catch (error) {
        console.error("createMissedCallNotification error:", error.message);
    }
}

// ============================================================
// FINALIZE CALL DATABASE ROW
async function finalizeCallRow(io, call, status) {
    if (!call) {
        return;
    }

    try {
        const endedAt = new Date();

        const duration = call.acceptedAt ? Math.max(
            0,
            Math.round(
                (endedAt.getTime() - call.acceptedAt.getTime()) / 1000
            )
        )
            : null;

        if (call.dbId) {
            await Call.update(
                {
                    status,
                    ended_at: endedAt,
                    duration,
                },
                { where: { id: call.dbId, }, }
            );
        }

        if (status === "MISSED") {
            await createMissedCallNotification({
                calleeId: call.callee,
                callerId: call.caller,
                chatId: call.chatId,
                callDbId: call.dbId,
            });
        }

        // Create or update call message in chat history
        if (call.messageDbId) {
            try {
                const contentJson = JSON.stringify({
                    callType: call.callType,
                    status,
                    duration: duration || 0,
                });
                await Message.update(
                    { content: contentJson },
                    { where: { id: call.messageDbId } }
                );
                const updatedMsg = await Message.findByPk(call.messageDbId, {
                    include: [
                        {
                            model: User,
                            as: "sender",
                            attributes: ["phone_number", "display_name", "avatar_url"],
                        },
                    ],
                });
                if (io && call.chatId && updatedMsg) {
                    io.to(`chat:${call.chatId}`).emit("updateMessage", updatedMsg);
                    io.to(`chat:${call.chatId}`).emit("receiveMessage", updatedMsg);
                }
            } catch (err) {
                console.error("finalizeCallRow message update error:", err.message);
            }
        } else if (call.chatId) {
            await createCallMessage(io, {
                chatId: call.chatId,
                callerId: call.caller,
                callType: call.callType,
                status,
                duration: duration || 0,
            });
        }
    } catch (err) {
        console.error("finalizeCallRow error:", err.message);
    }
}



// ============================================================
// REGISTER CALL HANDLERS
function registerCallHandlers(io, socket) {
    const me = socket.user.phone_number;

    // Check if user reconnected after tab refresh during active call
    if (reconnectTimers.has(me)) {
        clearTimeout(reconnectTimers.get(me));
        reconnectTimers.delete(me);

        const activeCall = getCallFor(me);
        if (activeCall && activeCall.status === "ACCEPTED") {
            const other = otherPartyOf(activeCall, me);
            relayToUser(io, me, other, "peerReconnected", { userId: me, callId: activeCall.callId });

            socket.emit("activeCallState", {
                callId: activeCall.callId,
                caller: activeCall.caller,
                callee: activeCall.callee,
                callType: activeCall.callType,
                status: activeCall.status,
                chatId: activeCall.chatId,
                otherParticipant: other,
                connectedAt: activeCall.acceptedAt ? new Date(activeCall.acceptedAt).getTime() : Date.now(),
            });
        }
    }

    socket.on("getCallState", () => {
        const activeCall = getCallFor(me);
        if (activeCall && activeCall.status === "ACCEPTED") {
            const other = otherPartyOf(activeCall, me);
            socket.emit("activeCallState", {
                callId: activeCall.callId,
                caller: activeCall.caller,
                callee: activeCall.callee,
                callType: activeCall.callType,
                status: activeCall.status,
                chatId: activeCall.chatId,
                otherParticipant: other,
                connectedAt: activeCall.acceptedAt ? new Date(activeCall.acceptedAt).getTime() : Date.now(),
            });
        }
    });

    // ========================================================
    // CALL USER
    socket.on("callUser", async ({ to, callType, chatId }) => {
        try {

            if (!to) {
                return socket.emit("errorEvent", { error: "to (target phone_number) is required", });
            }

            if (to === me) { return socket.emit("errorEvent", { error: "You cannot call yourself", }); }

            const finalCallType = callType || "AUDIO";

            if (!["AUDIO", "VIDEO"].includes(finalCallType)) {
                return socket.emit("errorEvent", { error: 'callType must be "AUDIO" or "VIDEO"', });
            }

            // Caller already busy
            if (getCallFor(me) || isBusy(me)) {
                return socket.emit("errorEvent", { error: "You are already in a call", });
            }

            // Callee already busy
            if (getCallFor(to) || isBusy(to)) {
                return socket.emit("errorEvent", { error: "This user is busy on another call", });
            }

            // Verify callee
            const callee = await User.findByPk(to);

            if (!callee) {
                return socket.emit("errorEvent", { error: "User not found", });
            }

            // Check if user is blocked in either direction
            const isBlocked = await BlockedUser.findOne({
                where: {
                    [Op.or]: [
                        { blocker: me, blocked: to },
                        { blocker: to, blocked: me },
                    ],
                },
            });

            if (isBlocked) {
                return socket.emit("errorEvent", {
                    error: "Cannot place call. Communication between these users is blocked.",
                });
            }

            const calleeRoom = io.sockets.adapter.rooms.get(`user:${to}`);
            const calleeOnline = calleeRoom && calleeRoom.size > 0;

            if (!calleeOnline) {
                const chat_id = chatId || (await findDirectChatId(
                    me,
                    to
                ));

                try {
                    const dbCall = await Call.create({
                        caller_id: me,
                        receiver_id: to,
                        chat_id,
                        type: finalCallType,
                        status: "MISSED",
                        started_at: new Date(),
                        ended_at: new Date(),
                        duration: null,
                    });

                    await createMissedCallNotification({
                        calleeId: to,
                        callerId: me,
                        chatId: chat_id,
                        callDbId: dbCall.id,
                    });

                    if (chat_id) {
                        await createCallMessage(io, {
                            chatId: chat_id,
                            callerId: me,
                            callType: finalCallType,
                            status: "MISSED",
                            duration: 0,
                        });
                    }


                } catch (error) {
                    console.error("Offline-call logging error:", error.message);
                }

                return socket.emit("errorEvent", { error: "User is offline. They'll see a missed call notification.", });
            }

            // =================================================
            // CREATE IN-MEMORY CALL
            const chat_id = chatId || (await findDirectChatId(
                me,
                to
            ));

            const callId = crypto.randomUUID();

            const call = {
                callId,
                caller: me,
                callee: to,
                callType: finalCallType,
                status: "RINGING",
                startedAt: new Date(),
                acceptedAt: null,
                timeout: null,
                dbId: null,
                chatId: chat_id,
            };


            // Store immediately
            activeCalls.set(callId, call);
            userActiveCall.set(me, callId);
            userActiveCall.set(to, callId);
            markBusy(me, "1:1", callId);
            markBusy(to, "1:1", callId);

            // =================================================
            // CREATE CALL DATABASE ROW
            try {
                const dbCall = await Call.create({
                    caller_id: me,
                    receiver_id: to,
                    chat_id,
                    type: finalCallType,
                    status: "RINGING",
                    started_at: call.startedAt,

                });

                call.dbId = dbCall.id;
            } catch (dbError) {
                console.error("Call.create error:", dbError.message);
                // Do not kill live call if history persistence fails.
            }

            // =================================================
            // 45 SECOND MISSED-CALL TIMEOUT
            call.timeout = setTimeout(async () => {
                const currentCall = activeCalls.get(
                    callId
                );

                if (!currentCall || currentCall.status !== "RINGING") {
                    return;
                }

                // Emit to callee (to)
                relayToUser(
                    io,
                    me,
                    to,
                    "rejectCall",
                    {
                        callId,
                        reason: "timeout",
                    }
                );

                // Emit to caller (me)
                relayToUser(
                    io,
                    to,
                    me,
                    "rejectCall",
                    {
                        callId,
                        reason: "timeout",
                    }
                );

                await finalizeCallRow(io, call, "MISSED");
                cleanupCall(callId);
            },
                RING_TIMEOUT_MS
            );


            // Fetch caller user info
            const callerUser = await User.findByPk(me);

            // =================================================
            // SEND INCOMING CALL
            relayToUser(
                io,
                me,
                to,
                "incomingCall",
                {
                    callType: finalCallType,
                    callId,
                    caller: {
                        phone_number: me,
                        display_name: callerUser?.display_name || me,
                        avatar_url: callerUser?.avatar_url || null,
                    },
                }
            );

        } catch (err) {
            console.error("callUser error:", err);
            socket.emit("errorEvent", { error: err.message, });
        }
    });

    // ========================================================
    // ACCEPT CALL
    socket.on("acceptCall", async ({ to }) => {
        try {
            if (!to) {
                return socket.emit("errorEvent", { error: "to is required", });
            }

            const call = getCallFor(me);

            if (!call || call.callee !== me || call.caller !== to) {
                return socket.emit("errorEvent", { error: "No matching incoming call from this user", });
            }

            if (call.status !== "RINGING") {
                return socket.emit("errorEvent", { error: `Call is already ${call.status.toLowerCase()}`, });
            }

            if (call.timeout) {
                clearTimeout(call.timeout);
            }

            call.status = "ACCEPTED";
            call.acceptedAt = new Date();

            // Update database
            if (call.dbId) {
                await Call.update(
                    { status: "ACCEPTED", },
                    { where: { id: call.dbId, }, }
                );
            }

            // Create initial ongoing call message in chat thread
            if (call.chatId) {
                try {
                    const contentJson = JSON.stringify({
                        callType: call.callType || "AUDIO",
                        status: "ACCEPTED",
                        duration: 0,
                    });

                    const newMessage = await Message.create({
                        chat_id: call.chatId,
                        sender_id: call.caller,
                        type: "CALL",
                        content: contentJson,
                        status: "SENT",
                    });

                    call.messageDbId = newMessage.id;

                    const fullMessage = await Message.findByPk(newMessage.id, {
                        include: [
                            {
                                model: User,
                                as: "sender",
                                attributes: ["phone_number", "display_name", "avatar_url"],
                            },
                        ],
                    });

                    await Chat.update({ updated_at: new Date() }, { where: { id: call.chatId } });

                    if (io) {
                        io.to(`chat:${call.chatId}`).emit("receiveMessage", fullMessage);
                        io.to(`chat:${call.chatId}`).emit("newMessage", fullMessage);
                    }
                } catch (err) {
                    console.error("Failed to create initial ongoing call message:", err);
                }
            }

            relayToUser(
                io,
                me,
                to,
                "acceptCall",
                { callId: call.callId, }
            );

        } catch (err) {
            console.error("acceptCall error:", err.message);
            socket.emit("errorEvent", { error: err.message, });
        }
    }
    );

    // ========================================================
    // REJECT CALL
    socket.on("rejectCall", async ({ to }) => {
        try {
            if (!to) {
                return socket.emit("errorEvent", { error: "to is required", });
            }

            const call = getCallFor(me);

            if (!call || call.callee !== me || call.caller !== to) {
                return socket.emit("errorEvent", { error: "No matching incoming call from this user", });
            }

            if (call.status !== "RINGING") {
                return socket.emit("errorEvent", { error: "Call is no longer ringing", });
            }

            relayToUser(
                io,
                me,
                to,
                "rejectCall",
                {
                    callId: call.callId,
                    reason: "declined",
                }
            );

            await finalizeCallRow(io, call, "REJECTED");

            cleanupCall(call.callId);


        } catch (err) {
            console.error("rejectCall error:", err.message);
            socket.emit("errorEvent", { error: err.message, });
        }
    }
    );

    // ========================================================
    // WEBRTC OFFER
    socket.on("webrtcOffer", ({ to, offer }) => {
        if (!to || !offer) {
            return socket.emit("errorEvent", { error: "to and offer are required", });
        }

        const call = getCallFor(me);

        if (
            !call || (call.status !== "ACCEPTED" && call.status !== "RINGING") || otherPartyOf(
                call,
                me
            ) !== to
        ) {
            return socket.emit("errorEvent", { error: "No active or ringing call with this user", });
        }

        relayToUser(
            io,
            me,
            to,
            "webrtcOffer",
            {
                callId: call.callId,
                offer,
            }
        );
    }
    );

    // ========================================================
    // WEBRTC ANSWER
    socket.on("webrtcAnswer", ({ to, answer }) => {
        if (!to || !answer) {
            return socket.emit("errorEvent", { error: "to and answer are required", });
        }

        const call = getCallFor(me);

        if (
            !call || (call.status !== "ACCEPTED" && call.status !== "RINGING") || otherPartyOf(
                call,
                me
            ) !== to
        ) {
            return socket.emit("errorEvent", { error: "No active or ringing call with this user", });
        }

        relayToUser(
            io,
            me,
            to,
            "webrtcAnswer",
            {
                callId: call.callId,
                answer,
            }
        );
    }
    );

    // ========================================================
    // ICE CANDIDATE
    socket.on("iceCandidate", ({ to, candidate }) => {
        if (!to || !candidate) {
            return socket.emit("errorEvent", { error: "to and candidate are required", });
        }

        const call = getCallFor(me);

        if (
            !call || (call.status !== "ACCEPTED" && call.status !== "RINGING") || otherPartyOf(
                call,
                me
            ) !== to
        ) {
            return socket.emit("errorEvent", { error: "No active or ringing call with this user", });
        }

        relayToUser(
            io,
            me,
            to,
            "iceCandidate",
            {
                callId: call.callId,
                candidate,
            }
        );
    }
    )

    // ========================================================
    // TOGGLE MIC

    socket.on("toggleMic", ({ to, micOn }) => {
        if (!to) {
            return socket.emit("errorEvent", { error: "to is required", });
        }

        const call = getCallFor(me);

        if (
            !call || (call.status !== "ACCEPTED" && call.status !== "RINGING") || otherPartyOf(
                call,
                me
            ) !== to
        ) {
            return socket.emit("errorEvent", { error: "No active or ringing call with this user", });
        }

        relayToUser(
            io,
            me,
            to,
            "toggleMic",
            {
                callId: call.callId,
                micOn: !!micOn,
            }
        );
    }
    );

    // ========================================================
    // TOGGLE CAMERA

    socket.on("toggleCamera", ({ to, cameraOn }) => {
        if (!to) {
            return socket.emit("errorEvent", { error: "to is required", });
        }

        const call = getCallFor(me);

        if (
            !call || (call.status !== "ACCEPTED" && call.status !== "RINGING") || otherPartyOf(
                call,
                me
            ) !== to
        ) {
            return socket.emit("errorEvent", { error: "No active or ringing call with this user", });
        }

        relayToUser(
            io,
            me,
            to,
            "toggleCamera",
            {
                callId: call.callId,
                cameraOn: !!cameraOn,
            }
        );
    }
    );

    // ========================================================
    // END CALL

    socket.on("endCall", async ({ to }) => {
        try {
            if (!to) {

                return socket.emit("errorEvent", { error: "to is required", });
            }

            const call = getCallFor(me);

            if (
                !call || otherPartyOf(
                    call,
                    me
                ) !== to
            ) {
                return socket.emit("errorEvent", { error: "No call with this user", });
            }

            relayToUser(
                io,
                me,
                to,
                "endCall",
                { callId: call.callId, }
            );

            const finalStatus = call.status === "ACCEPTED" ? "ENDED" : "MISSED";

            await finalizeCallRow(
                io,
                call,
                finalStatus
            );

            cleanupCall(call.callId);

        } catch (err) {
            console.error("endCall error:", err.message);
            socket.emit("errorEvent", { error: err.message, });
        }
    }
    );
}

// ============================================================
// DISCONNECT CLEANUP
async function handleCallDisconnect(
    io,
    userId
) {
    const call = getCallFor(userId);

    if (!call) {
        return;
    }

    const other = otherPartyOf(call, userId);

    // If active call (ACCEPTED), set 8s grace period for tab refresh / reconnect
    if (call.status === "ACCEPTED") {
        if (reconnectTimers.has(userId)) {
            return;
        }

        relayToUser(
            io,
            userId,
            other,
            "peerReconnecting",
            {
                callId: call.callId,
                userId,
            }
        );

        const timer = setTimeout(async () => {
            reconnectTimers.delete(userId);
            // User did not reconnect within grace period (actually closed tab / left)
            relayToUser(
                io,
                userId,
                other,
                "endCall",
                {
                    callId: call.callId,
                    reason: "peer disconnected",
                }
            );

            await finalizeCallRow(
                io,
                call,
                "ENDED"
            );

            cleanupCall(call.callId);
        }, RECONNECT_GRACE_PERIOD_MS);

        reconnectTimers.set(userId, timer);
        return;
    }

    // For non-accepted calls (e.g. RINGING when tab closed): end immediately
    relayToUser(
        io,
        userId,
        other,
        "endCall",
        {
            callId: call.callId,
            reason: "peer disconnected",
        }
    );

    await finalizeCallRow(
        io,
        call,
        "MISSED"
    );

    cleanupCall(call.callId);
}



module.exports = { registerCallHandlers, handleCallDisconnect, };