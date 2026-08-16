module.exports = (sequelize, DataTypes) => {
  const MessageReaction = sequelize.define(
    "MessageReaction",
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
      message_id: { type: DataTypes.INTEGER, allowNull: false, },
      user_id: { type: DataTypes.STRING, allowNull: false, }, // FK -> users.phone_number
      emoji: { type: DataTypes.STRING, allowNull: false, }, // e.g. "❤️", "😂", "👍", "🔥"
    },
    {
      tableName: "message_reactions",
      timestamps: true,
      createdAt: "created_at",
      updatedAt: "updated_at",
      indexes: [
        { unique: true, fields: ["message_id", "user_id"] }, // one reaction per user per message
      ],
    }
  );

  MessageReaction.associate = (models) => {
    MessageReaction.belongsTo(models.Message, { foreignKey: "message_id", onDelete: "CASCADE" });
    MessageReaction.belongsTo(models.User, { foreignKey: "user_id" });
  };

  return MessageReaction;
};