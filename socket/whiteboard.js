const { ChatParticipant } = require("../db/db");

// ============================================================
// PHASE  COLLABORATIVE WHITEBOARD
//
// Backend responsibilities:
//
// 1. Validate chat membership
// 2. Join whiteboard room
// 3. Relay drawing operations
// 4. Keep temporary in-memory history
// 5. Replay history to new joiners
// 6. Clear board
// 7. Remove disconnected users
//
// IMPORTANT:
// The server does NOT send the whole canvas image.
// It only sends small drawing operation objects.
//
// History is currently IN MEMORY.
// Server restart = whiteboard history is lost.
// ============================================================

// ============================================================
// IN-MEMORY WHITEBOARD ROOMS

const rooms = new Map();

// Maximum number of operations kept per board
const MAX_HISTORY = 5000;

// Allowed operation types
const VALID_TYPES = [
    "DRAW",
    "ERASE",
    "TEXT",
    "RECTANGLE",
    "CIRCLE",
    "LINE",
    "ARROW",
];

// ============================================================
// GET / CREATE ROOM

function getRoom(chatId) {

    if (!rooms.has(chatId)) {

        rooms.set(
            chatId,
            {
                operations: [],
                participants: new Set(),
            }
        );
    }
    return rooms.get(chatId);
}

// ============================================================
// VALIDATE OPERATION

function validateOperation(operation) {

    if ( !operation || typeof operation !== "object" ) {
        return "Operation payload is required";
    }


    if (
        !VALID_TYPES.includes(
            operation.type
        )
    ) {
        return (`type must be one of: ${VALID_TYPES.join(", ")}`);
    }


    const isNumber = (value) =>
        typeof value === "number" && Number.isFinite(value);

    // Every operation needs start position
    if (!isNumber(operation.x1) || !isNumber(operation.y1)) {
        return "x1 and y1 are required numbers";
    }

    // TEXT only requires x1/y1.
    // Other operations require x2/y2.
    if (
        operation.type !== "TEXT" &&
        (
            !isNumber(operation.x2) || !isNumber(operation.y2)
        )
    ) {
        return ("x2 and y2 are required numbers for this operation type");
    }

    // TEXT requires content
    if (
        operation.type === "TEXT" &&
        (
            typeof operation.text !== "string" || operation.text.trim().length === 0
        )
    ) {
        return "text is required for TEXT operations";
    }

    // Optional color validation
    if (
        operation.color !== undefined && operation.color !== null && typeof operation.color !== "string"
    ) {
        return "color must be a string";
    }

    // Optional width validation
    if (
        operation.width !== undefined &&
        (
            !isNumber(operation.width) || operation.width <= 0
        )
    ) {
        return "width must be a positive number";
    }

    // Optional opacity validation
    if (
        operation.opacity !== undefined &&
        (
            !isNumber(operation.opacity) || operation.opacity < 0 || operation.opacity > 1
        )
    ) {
        return "opacity must be between 0 and 1";
    }

    return null;
}

// ============================================================
// REGISTER WHITEBOARD HANDLERS

function registerWhiteboardHandlers(
    io,
    socket
) {

    const me = socket.user.phone_number;

    // ========================================================
    // JOIN WHITEBOARD
    //
    // Client: whiteboard:join
    //
    // Server responds: whiteboard:history
    socket.on("whiteboard:join", async ({ chat_id }) => {
        try {
            if (!chat_id) {
                return socket.emit("errorEvent", { error: "chat_id is required", });
            }

            // Confirm the user belongs to this chat
            const membership =
                await ChatParticipant.findOne({
                    where: {
                        chat_id,
                        user_id: me,
                    },
                });

            if (!membership) {
                return socket.emit("errorEvent", { error: "You are not a participant of this chat", });
            }

            const room = getRoom(chat_id);
            room.participants.add(me);
            socket.join(`whiteboard:${chat_id}`);

            // Send current board history to joiner
            socket.emit(
                "whiteboard:history",
                {
                    chat_id,

                    // Send a shallow copy instead of exposing
                    // the server's live array reference.
                    operations:
                        [...room.operations],
                }
            );

        } catch (error) {
            console.error("whiteboard:join error:", error);
            socket.emit("errorEvent", { error: error.message, });
        }
    }
    );

    // ========================================================
    // LEAVE WHITEBOARD

    socket.on("whiteboard:leave", ({ chat_id }) => {

        if (!chat_id) {
            return socket.emit("errorEvent", { error: "chat_id is required", });
        }

        const room = rooms.get(chat_id);

        if (!room) {
            return;
        }

        room.participants.delete(me);

        socket.leave(`whiteboard:${chat_id}`);

        // Optional memory cleanup:
        // if nobody is currently in the board AND
        // there is no history, remove room entirely.
        if (room.participants.size === 0 && room.operations.length === 0) {

            rooms.delete(chat_id);
        }
    }
    );

    // ========================================================
    // DRAW / OPERATION

    socket.on("whiteboard:draw", ({
        chat_id,
        ...operation
    }) => {

        if (!chat_id) {
            return socket.emit("errorEvent", { error: "chat_id is required", });
        }

        const room = rooms.get(chat_id);

        // User must explicitly join whiteboard first
        if (!room || !room.participants.has(me)) {
            return socket.emit("errorEvent", { error: "Join this whiteboard before drawing on it", });
        }

        const validationError = validateOperation(operation);

        if (validationError) {
            return socket.emit("errorEvent", { error: validationError, });
        }

        // Server adds trusted metadata
        const whiteboardOperation = {
            ...operation,
            chat_id,
            userId: me,
            ts: Date.now(),
        };

        // Store in memory
        room.operations.push(whiteboardOperation);

        // Prevent unlimited RAM growth
        if (room.operations.length > MAX_HISTORY) {

            room.operations.splice(
                0, room.operations.length - MAX_HISTORY
            );
        }

        // Send only to OTHER members.
        // Sender already rendered locally.
        socket
            .to(`whiteboard:${chat_id}`)
            .emit("whiteboard:update", whiteboardOperation);
    }
    );

    // ========================================================
    // CLEAR BOARD

    socket.on("whiteboard:clear", ({ chat_id }) => {
        if (!chat_id) {
            return socket.emit("errorEvent", { error: "chat_id is required", });
        }

        const room = rooms.get(chat_id);

        if (!room || !room.participants.has(me)) {
            return socket.emit("errorEvent", { error: "Join this whiteboard before clearing it", });
        }

        // Clear history
        room.operations = [];

        // Send to EVERYONE, including sender
        io
            .to(`whiteboard:${chat_id}`)
            .emit("whiteboard:clear", {
                chat_id,
                clearedBy: me,
                ts: Date.now(),
            }
            );
    }
    );
}

// ============================================================
// DISCONNECT CLEANUP

function handleWhiteboardDisconnect(userId) {

    for (
        const [chatId, room]
        of rooms
    ) {

        room.participants.delete(userId);

        // Only remove a room if it has no users
        // AND no drawing history.
        if (room.participants.size === 0 && room.operations.length === 0) {
            rooms.delete(chatId);
        }
    }
}

// ============================================================
// EXPORTS
module.exports = { registerWhiteboardHandlers, handleWhiteboardDisconnect, };