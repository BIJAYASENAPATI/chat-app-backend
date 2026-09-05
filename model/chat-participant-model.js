module.exports = (sequelize, DataTypes) => {
  const ChatParticipant = sequelize.define(
    "ChatParticipant",
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
      chat_id: { type: DataTypes.INTEGER, allowNull: false, },
      user_id: { type: DataTypes.STRING, allowNull: false, },

      role: {
        type: DataTypes.ENUM("GROUP_ADMIN", "GROUP_MEMBER"),
        allowNull: true,
        defaultValue: null,
      },

      joined_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW, },
      is_muted: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      is_archived: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      is_pinned: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      is_favourite: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      pinned_until: { type: DataTypes.DATE, allowNull: true, },

      mute_until: { type: DataTypes.DATE, allowNull: true, },
      last_read_message_id: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null, },
      is_left: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      left_at: { type: DataTypes.DATE, allowNull: true, },
      last_read_message_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        defaultValue: null,
      },
    },
    {
      tableName: "chat_participants",
      timestamps: false, // joined_at is tracked manually above
      indexes: [
        {
          unique: true,
          fields: ["chat_id", "user_id"], // a user can only be in a chat once
        },
      ],
    }
  );

  ChatParticipant.associate = (models) => {
    ChatParticipant.belongsTo(models.Chat, { foreignKey: "chat_id", onDelete: "CASCADE" });
    ChatParticipant.belongsTo(models.User, { foreignKey: "user_id", onDelete: "CASCADE" });
    ChatParticipant.belongsTo(models.Message, {
      foreignKey: "last_read_message_id",
      as: "lastReadMessage",
      constraints: false,
    });
  };

  return ChatParticipant;
};