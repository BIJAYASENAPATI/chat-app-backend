module.exports = (sequelize, DataTypes) => {
    const Notification = sequelize.define(
        "Notification",
        {
            id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },

            // Recipient's phone number
            user_id: { type: DataTypes.STRING, allowNull: false, },
            type: {
                type: DataTypes.ENUM(
                    "NEW_MESSAGE",
                    "INCOMING_CALL",
                    "MISSED_CALL",
                    "MEETING_INVITATION",
                    "FRIEND_REQUEST",
                    "FRIEND_REQUEST_ACCEPTED"
                ),
                allowNull: false,
                defaultValue: "NEW_MESSAGE",
            },

            chat_id: { type: DataTypes.INTEGER, allowNull: true, },
            message_id: { type: DataTypes.INTEGER, allowNull: true, },
            call_id: { type: DataTypes.INTEGER, allowNull: true, },
            body: { type: DataTypes.STRING, allowNull: false, },
            is_read: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
            is_mention: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },

        },
        {
            tableName: "notifications",
            timestamps: true,
            createdAt: "created_at",
            updatedAt: false,
            indexes: [
                { fields: ["user_id"], },
                { fields: ["is_read"], },
                { fields: ["created_at"], },
                { fields: ["chat_id"], },
                { fields: ["message_id"], },
                { fields: ["call_id"] },
                { fields: ["type"] },
            ],
        }
    );

    Notification.associate = (models) => {
        Notification.belongsTo(models.User, { foreignKey: "user_id", targetKey: "phone_number", onDelete: "CASCADE", as: "user", });
        Notification.belongsTo(models.Chat, { foreignKey: "chat_id", onDelete: "CASCADE", as: "chat", });
        Notification.belongsTo(models.Message, { foreignKey: "message_id", onDelete: "CASCADE", as: "message", });
        Notification.belongsTo(models.Call, { foreignKey: "call_id", onDelete: "CASCADE", as: "call", } );
    };

    return Notification;
};