module.exports = (sequelize, DataTypes) => {
  const Message = sequelize.define(
    "Message",
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
      chat_id: { type: DataTypes.INTEGER, allowNull: false, },
      // Stores users.phone_number
      sender_id: { type: DataTypes.STRING, allowNull: false, },

      type: {
        type: DataTypes.ENUM("TEXT", "IMAGE", "VIDEO", "AUDIO", "DOCUMENT", "CALL", "SYSTEM"),
        allowNull: false, defaultValue: "TEXT",
      },


      // Text message OR Cloudinary URL
      content: { type: DataTypes.TEXT("long"), allowNull: false, },

      status: {
        type: DataTypes.ENUM("SENT", "DELIVERED", "READ"), allowNull: false, defaultValue: "SENT",
      },

      reply_to_id: { type: DataTypes.INTEGER, allowNull: true, },
      deleted_for_everyone: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      is_forwarded: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      forwarded_from_id: { type: DataTypes.INTEGER, allowNull: true, },
      // For voice messages and videos
      duration_seconds: { type: DataTypes.INTEGER, allowNull: true, },
      // Phone numbers explicitly mentioned in this message
      mentions: {
        type: DataTypes.TEXT, allowNull: true,

        get() {
          const raw = this.getDataValue("mentions");

          if (!raw) {
            return [];
          }

          try {
            return JSON.parse(raw);
          } catch {
            return [];
          }
        },

        set(value) {
          const arr = Array.isArray(value) ? value : [];
          this.setDataValue("mentions", JSON.stringify(arr));
        },
      },

      // --- Message-level pin (Telegram/WhatsApp-style "pin to top of chat") ---
      // This is chat-wide and visible to everyone, unlike the per-user chat
      // list pin on ChatParticipant — a different feature with different scope.
      is_pinned: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      pinned_by: { type: DataTypes.STRING, allowNull: true, }, // FK -> users.phone_number
      pinned_at: { type: DataTypes.DATE, allowNull: true, },
      pinned_until: { type: DataTypes.DATE, allowNull: true, }, // always required on pin (24h/7d/30d) — no permanent option, so a forgotten unpin self-clears

    },
    {
      tableName: "messages",
      timestamps: true,
      createdAt: "created_at",
      updatedAt: "updated_at",
    }
  );

  Message.associate = (models) => {
    Message.belongsTo(models.Chat, { foreignKey: "chat_id", onDelete: "CASCADE", });
    Message.belongsTo(models.User, { foreignKey: "sender_id", targetKey: "phone_number", as: "sender", });
    Message.belongsTo(models.Message, { foreignKey: "reply_to_id", as: "repliedMessage", });
    Message.hasMany(models.Message, { foreignKey: "reply_to_id", as: "replies", });
    Message.belongsTo(models.Message, { foreignKey: "forwarded_from_id", as: "forwardedFrom", });
    Message.hasMany(models.MessageReaction, { foreignKey: "message_id", as: "reactions", onDelete: "CASCADE", });
    Message.hasMany(models.StarredMessage, { foreignKey: "message_id", as: "starredByUsers", onDelete: "CASCADE", });
  };

  return Message;
};