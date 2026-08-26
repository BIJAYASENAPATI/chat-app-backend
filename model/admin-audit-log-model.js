module.exports = (sequelize, DataTypes) => {
    const AdminAuditLog = sequelize.define("AdminAuditLog", {
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, },
        admin_id: { type: DataTypes.STRING, allowNull: false, },

        action: {
            type: DataTypes.ENUM(
                "WARNING_ISSUED",
                "USER_SUSPENDED",
                "USER_BANNED",
                "USER_RESTORED",
                "REPORT_RESOLVED",
                "REPORT_DISMISSED"
            ),
            allowNull: false,
        },

        target_user_id: { type: DataTypes.STRING, allowNull: true, },
        report_id: { type: DataTypes.INTEGER, allowNull: true, },
        reason: { type: DataTypes.TEXT, allowNull: true, },
    },
        {
            tableName: "admin_audit_logs",
            timestamps: true,
            createdAt: "created_at",
            updatedAt: false,

            indexes: [
                { fields: ["admin_id"] },
                { fields: ["action"] },
                { fields: ["target_user_id"] },
                { fields: ["report_id"] },
                { fields: ["created_at"] },
            ],
        }
    );

    AdminAuditLog.associate = (models) => {

        AdminAuditLog.belongsTo(models.User, {
            foreignKey: "admin_id",
            targetKey: "phone_number",
            as: "admin",
            onDelete: "RESTRICT",
        });

        AdminAuditLog.belongsTo(models.User, {
            foreignKey: "target_user_id",
            targetKey: "phone_number",
            as: "targetUser",
            onDelete: "SET NULL",
        });

        AdminAuditLog.belongsTo(models.Report, {
            foreignKey: "report_id",
            as: "report",
            onDelete: "SET NULL",
        });
    };

    return AdminAuditLog;
};