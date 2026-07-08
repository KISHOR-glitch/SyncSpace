const mongoose = require('mongoose');

const ChatMessageSchema = new mongoose.Schema({
  id: { type: String, required: true },
  userName: { type: String, required: true },
  message: { type: String, required: true },
  timestamp: { type: String, required: true },
  socketId: { type: String, required: true }
});

const ActivitySchema = new mongoose.Schema({
  id: { type: String, required: true },
  userId: { type: String, required: true },
  userName: { type: String, required: true },
  type: { type: String, required: true }, // 'join', 'leave', 'create', 'delete', 'rename', 'upload', 'permission'
  message: { type: String, required: true },
  timestamp: { type: String, required: true },
  meta: { type: mongoose.Schema.Types.Mixed, default: {} }
});

const RoomSchema = new mongoose.Schema({
  roomId: { type: String, required: true, unique: true, index: true },
  admin: { type: String, default: null }, // socketId of current admin
  adminToken: { type: String, required: true }, // token for reconnecting/claiming admin
  permissions: { type: mongoose.Schema.Types.Mixed, default: {} }, // map of socketId/username -> bool
  fileSystem: { type: mongoose.Schema.Types.Mixed, default: {} }, // map of fileId -> node
  fileContents: { type: mongoose.Schema.Types.Mixed, default: {} }, // map of fileId -> text contents
  chatMessages: { type: [ChatMessageSchema], default: [] },
  fileLocks: { type: mongoose.Schema.Types.Mixed, default: {} }, // map of fileId -> lock details
  activeEditors: { type: mongoose.Schema.Types.Mixed, default: {} }, // map of fileId -> editor details
  activities: { type: [ActivitySchema], default: [] }
}, {
  timestamps: true // adds createdAt and updatedAt
});

module.exports = mongoose.model('Room', RoomSchema);
