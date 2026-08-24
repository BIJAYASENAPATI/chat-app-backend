module.exports = (sequelize, DataTypes) => {
    const PasswordResetToken = sequelize.define("PasswordResetToken",
        {
            id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
            user_id: { type: DataTypes.STRING, allowNull: false, },
            token_hash: { type: DataTypes.STRING, allowNull: false, unique: true, },
            expires_at: { type: DataTypes.DATE, allowNull: false, },
            used_at: { type: DataTypes.DATE, allowNull: true, },
        },
        {
            tableName: "password_reset_tokens",
            timestamps: true,
            createdAt: "created_at",
            updatedAt: false,

            indexes: [
                { fields: ["user_id"] },
                { fields: ["token_hash"], unique: true },
                { fields: ["expires_at"] },
                { fields: ["used_at"] },
            ],
        }
    );

    PasswordResetToken.associate = (models) => {
        PasswordResetToken.belongsTo(
            models.User,
            {
                foreignKey: "user_id",
                targetKey: "phone_number",
                onDelete: "CASCADE",
                as: "user",
            }
        );
    };

    return PasswordResetToken;
};