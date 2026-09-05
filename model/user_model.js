module.exports = (sequelize, DataTypes) => {
  const User = sequelize.define(
    "User",
    {
      phone_number: { type: DataTypes.STRING, primaryKey: true, allowNull: false, unique: true, },
      display_name: { type: DataTypes.STRING, allowNull: false, },
      email: { type: DataTypes.STRING, allowNull: true, unique: true, validate: { isEmail: true }, },
      email_verified: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      verification_token: { type: DataTypes.STRING, allowNull: true, },
      verification_expires: { type: DataTypes.DATE, allowNull: true, },
      verification_attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0, },
      password: { type: DataTypes.STRING, allowNull: false, },
      avatar_url: { type: DataTypes.STRING, allowNull: true, },
      status_bio: { type: DataTypes.STRING, allowNull: false, defaultValue: "Hey there! I am using Chat", },
      is_online: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
      last_seen: { type: DataTypes.DATE, allowNull: true, },
      fcm_token: {
        type: DataTypes.TEXT,
        allowNull: true,
        get() {
          const raw = this.getDataValue("fcm_token");
          if (!raw) return [];
          try {
            return JSON.parse(raw);
          } catch {
            return [raw];
          }
        },
        set(value) {
          const arr = Array.isArray(value) ? value : [value].filter(Boolean);
          this.setDataValue("fcm_token", JSON.stringify(arr));
        },
      },
      system_role: { type: DataTypes.ENUM("USER", "SYSTEM_ADMIN"), defaultValue: "USER", },
      is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true, },

      account_status: {
        type: DataTypes.ENUM(
          "ACTIVE",
          "SUSPENDED",
          "BANNED"
        ),
        allowNull: false,
        defaultValue: "ACTIVE",
      },

      moderation_reason: { type: DataTypes.TEXT, allowNull: true, },
      moderated_by: { type: DataTypes.STRING, allowNull: true, },
      moderated_at: { type: DataTypes.DATE, allowNull: true, },
      suspended_until: { type: DataTypes.DATE, allowNull: true, },

    },
    {
      tableName: "users",
      timestamps: true,
      defaultScope: {
        attributes: {
          exclude: [
            "password",
            "verification_token",
            "verification_expires",
            "verification_attempts",
            "fcm_token",
            "moderation_reason",
            "moderated_by",
            "moderated_at",
          ],
        },
      },
      scopes: {
        withPassword: {
          attributes: { include: ["password"] },
        },
        withFullDetails: {
          attributes: {
            include: [
              "verification_token",
              "verification_expires",
              "verification_attempts",
              "fcm_token",
              "moderation_reason",
              "moderated_by",
              "moderated_at",
            ],
          },
        },
      },
      indexes: [
        {
          fields: ["verification_token"],
        },
      ],
    }
  );

  User.associate = (models) => {
    User.hasMany(models.Chat, { foreignKey: "created_by", as: "createdChats", });
    User.belongsToMany(models.Chat, { through: models.ChatParticipant, foreignKey: "user_id", otherKey: "chat_id", as: "chats", });
    User.hasMany(models.ChatParticipant, { foreignKey: "user_id", onDelete: "CASCADE", });
    User.hasMany(models.Message, { foreignKey: "sender_id", as: "sentMessages", onDelete: "CASCADE", });
    User.belongsTo(models.User, { foreignKey: "moderated_by", targetKey: "phone_number", as: "moderatedByUser", onDelete: "SET NULL", });

  };

  return User;
};