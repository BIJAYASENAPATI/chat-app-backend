const emitGroupUpdated = (io, chatId, extra = {}) => {
    if (!io || !chatId) {
        return;
    }

    io.to(`chat:${chatId}`).emit("groupUpdated", {
        chat_id: Number(chatId),
        ...extra,
    });
};

const removeUserFromChatRoom = async (io, chatId, userId) => {
    if (!io || !chatId || !userId) {
        return;
    }

    const roomName = `chat:${chatId}`;

    try {
        const sockets = await io.in(roomName).fetchSockets();

        for (const socket of sockets) {
            const socketPhone =
                socket?.user?.phone_number ||
                socket?.data?.user?.phone_number;

            if (socketPhone === userId) {
                socket.emit("removedFromGroup", {
                    chat_id: Number(chatId),
                });

                await socket.leave(roomName);
            }
        }
    } catch (err) {
        console.error("removeUserFromChatRoom error:", err);
    }
};

const addUserToChatRoom = async (io, chatId, userId) => {
    if (!io || !chatId || !userId) {
        return;
    }

    const roomName = `chat:${chatId}`;
    const userRoomName = `user:${userId}`;

    try {
        const sockets = await io.in(userRoomName).fetchSockets();

        for (const socket of sockets) {
            socket.join(roomName);
            socket.emit("addedToGroup", {
                chat_id: Number(chatId),
            });
        }
    } catch (err) {
        console.error("addUserToChatRoom error:", err);
    }
};

module.exports = {
    emitGroupUpdated,
    removeUserFromChatRoom,
    addUserToChatRoom,
};
