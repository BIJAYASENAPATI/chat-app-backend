module.exports = (sequelize, DataTypes) => {
  const StarredMessage = sequelize.define(
    "StarredMessage",
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      user_id: { type: DataTypes.STRING, allowNull: false }, // FK -> users.phone_number
      message_id: { type: DataTypes.INTEGER, allowNull: false }, // FK -> messages.id
      chat_id: { type: DataTypes.INTEGER, allowNull: false }, // FK -> chats.id
    },
    {
      tableName: "starred_messages",
      timestamps: true,
      createdAt: "created_at",
      updatedAt: "updated_at",
      indexes: [
        {
          unique: true,
          fields: ["user_id", "message_id"],
        },
      ],
    }
  );

  StarredMessage.associate = (models) => {
    StarredMessage.belongsTo(models.User, {
      foreignKey: "user_id",
      targetKey: "phone_number",
      as: "user",
    });
    StarredMessage.belongsTo(models.Message, {
      foreignKey: "message_id",
      as: "message",
      onDelete: "CASCADE",
    });
    StarredMessage.belongsTo(models.Chat, {
      foreignKey: "chat_id",
      as: "chat",
      onDelete: "CASCADE",
    });
  };

  return StarredMessage;
};
