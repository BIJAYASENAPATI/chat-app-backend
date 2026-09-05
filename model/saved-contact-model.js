module.exports = (sequelize, DataTypes) => {
  const SavedContact = sequelize.define(
    "SavedContact",
    {
      id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
      },
      user_phone: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      contact_phone: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      saved_name: {
        type: DataTypes.STRING,
        allowNull: false,
      },
    },
    {
      tableName: "saved_contacts",
      timestamps: true,
      indexes: [
        {
          unique: true,
          fields: ["user_phone", "contact_phone"],
        },
      ],
    }
  );

  SavedContact.associate = (models) => {
    SavedContact.belongsTo(models.User, {
      foreignKey: "user_phone",
      targetKey: "phone_number",
      as: "owner",
    });
    SavedContact.belongsTo(models.User, {
      foreignKey: "contact_phone",
      targetKey: "phone_number",
      as: "contactUser",
    });
  };

  return SavedContact;
};
