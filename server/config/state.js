// In-memory state for the server

const userSocketMap = {};
const socketRoomMap = {};
// roomState: { admin, permissions, fileSystem, fileContents, chatMessages, activities, fileLocks, activeEditors }
const roomState = {};

// Timers for graceful disconnects/refresh handling
const roomCleanupTimers = {};
const adminTransferTimers = {};

module.exports = {
  userSocketMap,
  socketRoomMap,
  roomState,
  roomCleanupTimers,
  adminTransferTimers
};
