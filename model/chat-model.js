module.exports = (sequelize, DataTypes) => {
  const Chat = sequelize.define(
    "Chat",
    {
      id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
      },
      chat_type: {
        type: DataTypes.ENUM("DIRECT", "GROUP"),
        allowNull: false,
        defaultValue: "DIRECT",
      },
      group_name: {
        // only meaningful when chat_type = GROUP
        type: DataTypes.STRING,
        allowNull: true,
      },
      group_icon: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      created_by: {
        // FK -> users.phone_number
        type: DataTypes.STRING,
        allowNull: false,
      },
    },
    {
      tableName: "chats",
      timestamps: true,
      validate: {
        groupFieldsOnlyForGroups() {
          if (this.chat_type === "DIRECT" && (this.group_name || this.group_icon)) {
            throw new Error("group_name/group_icon should only be set for GROUP chats");
          }
        },
      },
    }
  );

  Chat.associate = (models) => {
    Chat.belongsTo(models.User, { foreignKey: "created_by", as: "creator" });

    Chat.belongsToMany(models.User, {
      through: models.ChatParticipant,
      foreignKey: "chat_id",
      otherKey: "user_id",
      as: "participants",
    });

    Chat.hasMany(models.ChatParticipant, { foreignKey: "chat_id", onDelete: "CASCADE" });

    Chat.hasMany(models.Message, { foreignKey: "chat_id", onDelete: "CASCADE" });
  };

  return Chat;
};