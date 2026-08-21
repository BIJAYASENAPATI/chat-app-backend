module.exports = (sequelize, DataTypes) => {
    const Call = sequelize.define(
        "Call",
        {
            id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },

            caller_id: { type: DataTypes.STRING, allowNull: false, },
            receiver_id: { type: DataTypes.STRING, allowNull: false, },
            chat_id: { type: DataTypes.INTEGER, allowNull: true, },
            type: { type: DataTypes.ENUM("AUDIO", "VIDEO"), allowNull: false, defaultValue: "AUDIO", },

            status: {
                type: DataTypes.ENUM(
                    "RINGING",
                    "ACCEPTED",
                    "REJECTED",
                    "MISSED",
                    "ENDED"
                ),
                allowNull: false,
                defaultValue: "RINGING",
            },

            started_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW, },
            ended_at: { type: DataTypes.DATE, allowNull: true, },
            duration: {
                // Connected talk-time in seconds.
                // null for REJECTED/MISSED.
                type: DataTypes.INTEGER,
                allowNull: true,
            },
        },
        {
            tableName: "calls",
            timestamps: true,
        }
    );

    Call.associate = (models) => {
        Call.belongsTo(models.User, { foreignKey: "caller_id", targetKey: "phone_number", as: "caller", });
        Call.belongsTo(models.User, { foreignKey: "receiver_id", targetKey: "phone_number", as: "receiver", });
        Call.belongsTo(models.Chat, { foreignKey: "chat_id", as: "chat", });
    };

    return Call;
};