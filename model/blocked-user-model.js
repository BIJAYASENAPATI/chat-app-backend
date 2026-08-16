module.exports = (sequelize, DataTypes) => {
    const BlockedUser = sequelize.define(
        "BlockedUser",
        {
            id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
            blocker: { type: DataTypes.STRING, allowNull: false, },
            blocked: { type: DataTypes.STRING, allowNull: false, },
        },
        {
            tableName: "blocked_users",
            timestamps: true,
            createdAt: "created_at",
            updatedAt: false,

            indexes: [
                {  unique: true,  fields: ["blocker", "blocked"], },
            ],

            validate: {
                notSelfBlock() {
                    if ( this.blocker && this.blocked && this.blocker === this.blocked ) {
                        throw new Error("You cannot block yourself");
                    }
                },
            },
        }
    );

    BlockedUser.associate = (models) => {
        BlockedUser.belongsTo(models.User, { foreignKey: "blocker", targetKey: "phone_number", as: "blockerUser", });
        BlockedUser.belongsTo(models.User, { foreignKey: "blocked", targetKey: "phone_number", as: "blockedUser", });
    };

    return BlockedUser;
};