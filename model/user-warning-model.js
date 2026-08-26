module.exports = (sequelize, DataTypes) => {
    const UserWarning = sequelize.define("UserWarning", {
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
        user_id: { type: DataTypes.STRING, allowNull: false, },
        issued_by: { type: DataTypes.STRING, allowNull: false, },
        report_id: { type: DataTypes.INTEGER, allowNull: true, },
        reason: { type: DataTypes.STRING, allowNull: false, },
        message: { type: DataTypes.TEXT, allowNull: false, },
        acknowledged: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, },
        acknowledged_at: { type: DataTypes.DATE, allowNull: true, },
    },
        {
            tableName: "user_warnings",
            timestamps: true,
            createdAt: "created_at",
            updatedAt: false,

            indexes: [
                { fields: ["user_id"] },
                { fields: ["issued_by"] },
                { fields: ["report_id"] },
                { fields: ["acknowledged"] },
                { fields: ["created_at"] },
            ],
        }
    );

    UserWarning.associate = (models) => {
        UserWarning.belongsTo(models.User, {
            foreignKey: "user_id",
            targetKey: "phone_number",
            as: "user",
            onDelete: "CASCADE",
        });

        UserWarning.belongsTo(models.User, {
            foreignKey: "issued_by",
            targetKey: "phone_number",
            as: "issuer",
            onDelete: "CASCADE",
        });

        UserWarning.belongsTo(models.Report, {
            foreignKey: "report_id",
            as: "report",
            onDelete: "SET NULL",
        });
    };

    return UserWarning;
};