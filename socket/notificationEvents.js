const emitNewNotification = (io, recipientUserId, notificationData = {}) => {
    if (!io || !recipientUserId) {
        return;
    }

    const payload = {
        notification_id: notificationData?.id ? Number(notificationData.id) : undefined,
        notification: notificationData,
    };

    io.to(`user:${recipientUserId}`).emit("newNotification", payload);
};

module.exports = {
    emitNewNotification,
};
