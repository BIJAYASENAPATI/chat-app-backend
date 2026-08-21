require("dotenv").config();

const express = require("express");
const cors = require("cors");
const multer = require("multer");

const app = express();

const http = require("http");

app.use(cors());
app.use(express.json());

// Connect to MySQL via Sequelize (also loads models + associations)
require("./db/db");

const authRoutes = require("./router/auth-user");
const chatRoutes = require("./router/chat");
const messageRoutes = require("./router/message");
const userRoutes = require("./router/user");
const uploadRoutes = require("./router/upload");
const friendRequestRoutes = require("./router/friend-request");
const conversationRoutes = require("./router/conversation");
const forwardRoutes = require("./router/forward");
const notificationRoutes = require("./router/notification");
const blockRoutes = require("./router/block");
const callRoutes = require("./router/call");


app.use("/auth", authRoutes);              // /auth/signup, /auth/login
app.use("/api/chats", chatRoutes);         // /api/chats, /api/chats/:id, /api/chats/:id/participants
app.use("/api/messages", messageRoutes);   // /api/messages (GET/POST), /api/messages/:id (GET/PATCH/DELETE)
app.use("/", userRoutes);                  // /profile, /user/:id, /users, /users/search
app.use("/upload", uploadRoutes);          // /upload/profile
app.use("/friend-request", friendRequestRoutes); // POST/GET /friend-request, PUT .../:id/accept|reject, DELETE .../:id
app.use("/conversation", conversationRoutes);    // POST/GET /conversation, GET /conversation/:id (DIRECT chats only)
app.use("/forward", forwardRoutes);              // POST /forward
app.use( "/notifications", notificationRoutes);   
app.use("/block", blockRoutes);
app.use("/api/calls", callRoutes);


app.get("/", (req, res) => {
  res.json({ status: "ok", message: "Chat app API is running" });
});

// MULTER / GENERAL ERROR HANDLER
app.use((err, req, res, next) => {

  // Multer errors
  if (err instanceof multer.MulterError) {

    // File exceeds 50 MB
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ error: "File too large. Maximum allowed size is 50 MB." });
    }
    return res.status(400).json({ error: err.message });
  }

  // Custom errors from uploadMedia.js
  if (err) {
    return res.status(400).json({ error: err.message });
  }
  next();
});

const PORT = process.env.PORT;

// app.listen(PORT, () => {
//   console.log(`🚀 Server is running on http://localhost:${PORT}`);
// });



const server = http.createServer(app);
const initSocket = require("./socket");

initSocket(server);

server.listen(PORT, () => {
  console.log(`🚀 Server (HTTP + Socket.IO) is running on http://localhost:${PORT}`);
});
