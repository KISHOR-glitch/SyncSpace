const { docs } = require('y-websocket/bin/utils');
const { randomUUID: uuid } = require('crypto');
const Room = require('../models/Room');
const ACTIONS = require('../../client/src/shared/Actions');
const state = require('../config/state');

function getLiveFileContent(roomId, fileId) {
  const docName = `${roomId}:${fileId}`;
  const ydoc = docs.get(docName);
  if (ydoc) {
    const ytext = ydoc.getText('codemirror');
    if (ytext) {
      return ytext.toString();
    }
  }
  return null;
}

function updateLiveContentsFromYjs(roomId) {
  const room = state.roomState[roomId];
  if (!room || !room.fileSystem) return;

  Object.keys(room.fileSystem).forEach((fileId) => {
    if (room.fileSystem[fileId]?.type === 'file') {
      const liveContent = getLiveFileContent(roomId, fileId);
      if (liveContent !== null) {
        room.fileContents[fileId] = liveContent;
      }
    }
  });
}

async function saveRoomToDb(roomId) {
  const room = state.roomState[roomId];
  if (!room) return;
  try {
    updateLiveContentsFromYjs(roomId);
    await Room.findOneAndUpdate(
      { roomId },
      {
        admin: room.admin,
        adminToken: room.adminToken,
        permissions: room.permissions,
        fileSystem: room.fileSystem,
        fileContents: room.fileContents,
        chatMessages: room.chatMessages,
        fileLocks: room.fileLocks,
        activeEditors: room.activeEditors,
        activities: room.activities
      },
      { upsert: true, returnDocument: 'after' }
    );
  } catch (err) {
    console.error(`Error saving room ${roomId} to DB:`, err);
  }
}

function logAndBroadcastActivity(io, roomId, socketId, type, message, meta = {}) {
  const room = state.roomState[roomId];
  if (!room) return;

  const activity = {
    id: uuid(),
    userId: socketId,
    userName: state.userSocketMap[socketId] || 'Unknown',
    type,
    message,
    timestamp: new Date().toISOString(),
    meta
  };

  if (!room.activities) room.activities = [];
  room.activities.push(activity);
  if (room.activities.length > 50) {
    room.activities.shift(); // Keep most recent 50 events
  }
  io.to(roomId).emit(ACTIONS.ACTIVITY_RECEIVE, activity);
  saveRoomToDb(roomId); // Asynchronously save to MongoDB
}

module.exports = {
  getLiveFileContent,
  updateLiveContentsFromYjs,
  saveRoomToDb,
  logAndBroadcastActivity
};
