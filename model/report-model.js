module.exports = (sequelize, DataTypes) => {
    const Report = sequelize.define("Report", {
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
        reporter_id: { type: DataTypes.STRING, allowNull: false, },
        reported_user_id: { type: DataTypes.STRING, allowNull: false, },
        chat_id: { type: DataTypes.INTEGER, allowNull: true, },
        message_id: { type: DataTypes.INTEGER, allowNull: true, },

        reason: {
            type: DataTypes.ENUM(
                "FRAUD",
                "SCAM",
                "SPAM",
                "HARASSMENT",
                "ABUSE",
                "INAPPROPRIATE_CONTENT",
                "IMPERSONATION",
                "THREAT",
                "OTHER"
            ),
            allowNull: false,
        },

        description: { type: DataTypes.TEXT, allowNull: true, },

        status: {
            type: DataTypes.ENUM(
                "PENDING",
                "UNDER_REVIEW",
                "RESOLVED",
                "DISMISSED"
            ),
            allowNull: false,
            defaultValue: "PENDING",
        },

        reviewed_by: { type: DataTypes.STRING, allowNull: true, },
        reviewed_at: { type: DataTypes.DATE, allowNull: true, },
        admin_note: { type: DataTypes.TEXT, allowNull: true, },
    },
        {
            tableName: "reports",
            timestamps: true,
            createdAt: "created_at",
            updatedAt: "updated_at",
        }
    );

    Report.associate = (models) => {
        Report.belongsTo(models.User, { foreignKey: "reporter_id", as: "reporter", onDelete: "CASCADE", });
        Report.belongsTo(models.User, { foreignKey: "reported_user_id", as: "reportedUser", onDelete: "CASCADE", });
        Report.belongsTo(models.User, { foreignKey: "reviewed_by", as: "reviewer", onDelete: "SET NULL", });
        Report.belongsTo(models.Chat, { foreignKey: "chat_id", as: "chat", onDelete: "SET NULL", });
        Report.belongsTo(models.Message, { foreignKey: "message_id", as: "reportedMessage", onDelete: "SET NULL", });
    };

    return Report;
};