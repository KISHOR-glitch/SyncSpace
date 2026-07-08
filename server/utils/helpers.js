const { randomUUID: uuid } = require('crypto');

// Helpers for the file system and access control
function createDefaultFileSystem() {
  const rootId = 'root';
  const fileId = uuid();
  return {
    [rootId]: { id: rootId, name: 'Project', type: 'folder', children: [fileId], parentId: null },
    [fileId]: { id: fileId, name: 'index.js', type: 'file', parentId: rootId },
  };
}

// Returns true if socket is the room admin OR has been granted write access.
function canWriteToRoom(socketId, roomState) {
  if (!roomState) return false;
  if (roomState.admin === socketId) return true;
  return roomState.permissions?.[socketId] === true;
}

function getAllConnectedClients(io, roomId, roomState, userSocketMap) {
  return Array.from(io.sockets.adapter.rooms.get(roomId) || []).map((socketId) => {
    return {
      socketId,
      userName: userSocketMap[socketId],
      isAdmin: roomState ? roomState.admin === socketId : false,
      canWrite: roomState ? !!roomState.permissions[socketId] : false
    };
  });
}

module.exports = {
  createDefaultFileSystem,
  canWriteToRoom,
  getAllConnectedClients
};
