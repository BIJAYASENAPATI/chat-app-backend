module.exports = (sequelize, DataTypes) => {
  const FriendRequest = sequelize.define(
    "FriendRequest",
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
      sender: { type: DataTypes.STRING, allowNull: false, }, // FK -> users.phone_number
      receiver: { type: DataTypes.STRING, allowNull: false, }, // FK -> users.phone_number
      status: {
        type: DataTypes.ENUM("pending", "accepted", "rejected"),
        allowNull: false,
        defaultValue: "pending",
      },
    },
    {
      tableName: "friend_requests",
      timestamps: true,
      validate: {
        notSelfRequest() {
          if (this.sender && this.receiver && this.sender === this.receiver) {
            throw new Error("sender and receiver cannot be the same user");
          }
        },
      },
    }
  );

  FriendRequest.associate = (models) => {
    FriendRequest.belongsTo(models.User, { foreignKey: "sender", as: "senderUser", });
    FriendRequest.belongsTo(models.User, { foreignKey: "receiver", as: "receiverUser", });
  };

  return FriendRequest;
};