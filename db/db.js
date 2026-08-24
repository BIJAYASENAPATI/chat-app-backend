require("dotenv").config();

const { Sequelize } = require("sequelize");

// Import Node utilities
const fs = require("fs");
const path = require("path");

// Create Sequelize instance (DB connection)
const sequelize = new Sequelize(
  process.env.DB_NAME,
  process.env.DB_USER,
  process.env.DB_PASSWORD,
  {
    host: process.env.DB_HOST,
    dialect: process.env.DB_DIALECT || "mysql",
    port: process.env.DB_PORT || 3306,
    logging: false,
  }
);

// Create DB object container
const db = {};

// Dynamically load all models from ../model (one level up, since db.js now lives in /db)
const modelsDir = path.join(__dirname, "../model");

fs.readdirSync(modelsDir)
  .filter((file) => file.endsWith(".js"))
  .forEach((file) => {
    const model = require(path.join(modelsDir, file))(
      sequelize,
      Sequelize.DataTypes
    );
    db[model.name] = model;
    // console.log("Loaded model:", model.name);
  });

// Set up associations if defined on the model
Object.keys(db).forEach((modelName) => {
  if (db[modelName].associate) {
    db[modelName].associate(db);
  }
});

// Test connection, then sync tables.
//
// TEMPORARY: force:true DROPS AND RECREATES every table on each restart.
// This is only here to clear the old `users` schema (id-based PK) so it can
// be rebuilt with the new phone_number-based PK. Once the server has
// restarted successfully ONE time with this setting, change force:true back
// to alter:true below — otherwise you'll wipe your data on every restart.
sequelize
  .authenticate()
  .then(() => {
    console.log("✅ Database connected");
    // return sequelize.sync({ alter: true }); // ⚠️ revert to { alter: true } after one run  
  })
  .then(() => {
    console.log("✅ Models synchronized with DB (tables recreated)");
  })
  .catch((err) => {
    console.error("❌ Unable to connect to DB:", err.message);
  });

db.sequelize = sequelize;
db.Sequelize = Sequelize;

module.exports = db;