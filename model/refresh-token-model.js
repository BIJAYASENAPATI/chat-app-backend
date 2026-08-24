module.exports = (sequelize, DataTypes) => {
    const RefreshToken = sequelize.define("RefreshToken",
        {
            id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
            user_id: { type: DataTypes.STRING, allowNull: false, },
            token_hash: { type: DataTypes.STRING, allowNull: false, unique: true, },
            expires_at: { type: DataTypes.DATE, allowNull: false, },
            revoked_at: { type: DataTypes.DATE, allowNull: true, },
        },
        {
            tableName: "refresh_tokens",
            timestamps: true,
            createdAt: "created_at",
            updatedAt: false,

            indexes: [
                { fields: ["user_id"] },
                { fields: ["token_hash"], unique: true },
                { fields: ["expires_at"] },
                { fields: ["revoked_at"] },
            ],
        }
    );

    RefreshToken.associate = (models) => {
        RefreshToken.belongsTo(models.User,
            {
                foreignKey: "user_id",
                targetKey: "phone_number",
                onDelete: "CASCADE",
                as: "user",
            }
        );
    };

    return RefreshToken;
};