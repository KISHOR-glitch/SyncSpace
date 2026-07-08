const { randomUUID: uuid } = require('crypto');
const Room = require('../models/Room');
const ACTIONS = require('../../client/src/shared/Actions');
const state = require('../config/state');
const { createDefaultFileSystem, canWriteToRoom, getAllConnectedClients } = require('../utils/helpers');
const { saveRoomToDb, logAndBroadcastActivity } = require('../services/roomService');

const ROOM_CLEANUP_DELAY_MS = 60000;
const ADMIN_TRANSFER_DELAY_MS = 10000;

module.exports = function setupSocketEvents(io) {
io.on('connection', (socket) => {
  socket.on(ACTIONS.JOIN, async ({ roomId, userName, adminToken }) => {
    // ── Input validation ──────────────────────────────────────────
    if (!roomId || typeof roomId !== 'string') {
      return socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'Invalid room ID' });
    }
    roomId = roomId.trim();
    if (roomId.length === 0 || roomId.length > 50) {
      return socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'Invalid room ID' });
    }
    if (!userName || typeof userName !== 'string') {
      return socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'Invalid username' });
    }
    userName = userName.trim();
    if (userName.length === 0 || userName.length > 30) {
      return socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'Username must be between 1 and 30 characters' });
    }
    // If there was a pending cleanup for this room (e.g. after a refresh), cancel it.
    if (state.roomCleanupTimers[roomId]) {
      clearTimeout(state.roomCleanupTimers[roomId]);
      delete state.roomCleanupTimers[roomId];
    }

    state.socketRoomMap[socket.id] = roomId;
    state.userSocketMap[socket.id] = userName;
    socket.join(roomId);

    // Initialize room state from MongoDB or create new if absent
    if (!state.roomState[roomId]) {
      try {
        const roomDoc = await Room.findOne({ roomId });
        if (roomDoc) {
          state.roomState[roomId] = {
            admin: roomDoc.admin || socket.id,
            adminToken: roomDoc.adminToken,
            permissions: roomDoc.permissions || {},
            fileSystem: roomDoc.fileSystem || {},
            fileContents: roomDoc.fileContents || {},
            chatMessages: roomDoc.chatMessages || [],
            fileLocks: roomDoc.fileLocks || {},
            activeEditors: roomDoc.activeEditors || {},
            activities: roomDoc.activities || []
          };
          // Send the admin token back if the connecting user is the admin
          if (state.roomState[roomId].admin === socket.id) {
            socket.emit(ACTIONS.ADMIN_TOKEN, { adminToken: state.roomState[roomId].adminToken });
          }
        } else {
          const token = uuid();
          state.roomState[roomId] = {
            admin: socket.id,
            adminToken: token,
            permissions: {},
            fileSystem: createDefaultFileSystem(),
            fileContents: {},
            chatMessages: [],
            fileLocks: {},
            activeEditors: {},
            activities: [],
          };
          socket.emit(ACTIONS.ADMIN_TOKEN, { adminToken: token });
          await saveRoomToDb(roomId);
        }
      } catch (err) {
        console.error('Error fetching room from MongoDB:', err);
        // Fallback to in-memory state so users can still join
        const token = uuid();
        state.roomState[roomId] = {
          admin: socket.id,
          adminToken: token,
          permissions: {},
          fileSystem: createDefaultFileSystem(),
          fileContents: {},
          chatMessages: [],
          fileLocks: {},
          activeEditors: {},
          activities: [],
        };
        socket.emit(ACTIONS.ADMIN_TOKEN, { adminToken: token });
      }
    } else if (adminToken && adminToken === state.roomState[roomId].adminToken) {
      // The legitimate admin is reconnecting (e.g. after a page refresh).
      // The client-provided token matches the server-stored token — reclaim admin.
      state.roomState[roomId].admin = socket.id;
      state.roomState[roomId].permissions[socket.id] = true;
      // Cancel the pending admin transfer — verified owner is back.
      if (state.adminTransferTimers[roomId]) {
        clearTimeout(state.adminTransferTimers[roomId]);
        delete state.adminTransferTimers[roomId];
      }
      // Re-send the token so the client can re-persist it if needed.
      socket.emit(ACTIONS.ADMIN_TOKEN, { adminToken: state.roomState[roomId].adminToken });
    }

    // Default permission
    if (state.roomState[roomId].admin === socket.id) {
      state.roomState[roomId].permissions[socket.id] = true;
    } else if (state.roomState[roomId].permissions[socket.id] === undefined) {
      state.roomState[roomId].permissions[socket.id] = false;
    }

    await saveRoomToDb(roomId);

    const clients = getAllConnectedClients(io, roomId, state.roomState[roomId], state.userSocketMap);
    io.to(roomId).emit(ACTIONS.JOINED, { clients, userName, socketId: socket.id });

    // Combine and send current file system and stored file contents.
    socket.emit(ACTIONS.FS_SYNC, {
      fileSystem: state.roomState[roomId].fileSystem,
      fileContents: state.roomState[roomId].fileContents,
    });

    // Sync file locks and active editors
    socket.emit(ACTIONS.LOCK_STATUS_UPDATE, {
      fileLocks: state.roomState[roomId].fileLocks || {},
      activeEditors: state.roomState[roomId].activeEditors || {}
    });

    // Sync chat history to newly joined client
    if (state.roomState[roomId].chatMessages.length > 0) {
      socket.emit(ACTIONS.CHAT_RECEIVE, state.roomState[roomId].chatMessages);
    }

    // Sync activity history to newly joined client
    if (state.roomState[roomId].activities && state.roomState[roomId].activities.length > 0) {
      socket.emit(ACTIONS.ACTIVITY_RECEIVE, state.roomState[roomId].activities);
    }

    // Log the join activity (Fired after history sync so joiner receives history array first)
    logAndBroadcastActivity(io, roomId, socket.id, 'join', `${userName} joined the room.`);
  });

  socket.on(ACTIONS.FS_CREATE_NODE, ({ roomId, node }) => {
    if (!state.roomState[roomId]) return;
    // Server-side permission check — reject read-only users
    if (!canWriteToRoom(socket.id, state.roomState[roomId])) {
      socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'You do not have permission to modify files in this room.' });
      return;
    }
    const fs = state.roomState[roomId].fileSystem;
    // node: { id, name, type, parentId }
    fs[node.id] = node;
    if (fs[node.parentId]) {
      if (!fs[node.parentId].children) fs[node.parentId].children = [];
      fs[node.parentId].children.push(node.id);
    }
    io.to(roomId).emit(ACTIONS.FS_SYNC, { fileSystem: { ...fs } });

    // Log the creation activity
    const creatorName = state.userSocketMap[socket.id] || 'Unknown';
    logAndBroadcastActivity(io, roomId, socket.id, 'create', `${creatorName} created ${node.type} "${node.name}"`, { node });
  });

  socket.on(ACTIONS.FS_DELETE_NODE, ({ roomId, nodeId }) => {
    if (!state.roomState[roomId]) return;
    // Server-side permission check — reject read-only users
    if (!canWriteToRoom(socket.id, state.roomState[roomId])) {
      socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'You do not have permission to modify files in this room.' });
      return;
    }
    const fs = state.roomState[roomId].fileSystem;
    const node = fs[nodeId];
    if (!node) return;
    const nodeName = node.name;
    const nodeType = node.type;

    // Recursively collect all node ids to delete
    const toDelete = [];
    const collect = (id) => {
      const node = fs[id];
      if (!node) return;
      toDelete.push(id);
      if (node.children) node.children.forEach(collect);
    };
    collect(nodeId);
    // Remove from parent
    if (node.parentId && fs[node.parentId]) {
      fs[node.parentId].children = (fs[node.parentId].children || []).filter(c => c !== nodeId);
    }
    // Remove from fileSystem and evict any stored contents, locks, and active editors for deleted nodes.
    // Without this, late joiners would receive content or lock states for files that no longer exist.
    let locksChanged = false;
    toDelete.forEach(id => {
      delete fs[id];
      delete state.roomState[roomId].fileContents[id];
      if (state.roomState[roomId].fileLocks && state.roomState[roomId].fileLocks[id]) {
        delete state.roomState[roomId].fileLocks[id];
        locksChanged = true;
      }
      if (state.roomState[roomId].activeEditors && state.roomState[roomId].activeEditors[id]) {
        delete state.roomState[roomId].activeEditors[id];
        locksChanged = true;
      }
    });
    io.to(roomId).emit(ACTIONS.FS_SYNC, { fileSystem: { ...fs } });
    if (locksChanged) {
      io.to(roomId).emit(ACTIONS.LOCK_STATUS_UPDATE, {
        fileLocks: state.roomState[roomId].fileLocks,
        activeEditors: state.roomState[roomId].activeEditors
      });
    }

    // Log the deletion activity
    const deleterName = state.userSocketMap[socket.id] || 'Unknown';
    logAndBroadcastActivity(io, roomId, socket.id, 'delete', `${deleterName} deleted ${nodeType} "${nodeName}"`);
  });

  socket.on(ACTIONS.FS_RENAME_NODE, ({ roomId, nodeId, newName }) => {
    if (!state.roomState[roomId]) return;
    // Server-side permission check — reject read-only users
    if (!canWriteToRoom(socket.id, state.roomState[roomId])) {
      socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'You do not have permission to modify files in this room.' });
      return;
    }
    const fs = state.roomState[roomId].fileSystem;
    const node = fs[nodeId];
    if (node) {
      const oldName = node.name;
      const nodeType = node.type || 'file';
      node.name = newName;
      io.to(roomId).emit(ACTIONS.FS_SYNC, { fileSystem: { ...fs } });

      // Log the rename activity
      const renamerName = state.userSocketMap[socket.id] || 'Unknown';
      logAndBroadcastActivity(io, roomId, socket.id, 'rename', `${renamerName} renamed ${nodeType} "${oldName}" to "${newName}"`);
    }
  });

  // ---- Upload Batch Event ----
  // Receives nodes (folders + files) and their text contents in one shot.
  // This ensures all collaborators (including late joiners) get both the file
  // tree structure AND the actual file content — fixing the content-not-syncing bug.
  socket.on(ACTIONS.FS_UPLOAD_BATCH, ({ roomId, nodes, fileContents }, ack) => {
    const reply = (success, message) => { if (typeof ack === 'function') ack({ success, message }); };

    if (!state.roomState[roomId]) { reply(false, 'Room not found.'); return; }
    // Server-side permission check — reject read-only users
    if (!canWriteToRoom(socket.id, state.roomState[roomId])) {
      socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'You do not have permission to upload files in this room.' });
      reply(false, 'You do not have permission to upload files in this room.');
      return;
    }

    const fs = state.roomState[roomId].fileSystem;

    // Merge nodes into file system in the order provided (folders before files)
    if (!Array.isArray(nodes)) {
      socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'Invalid upload payload: nodes must be an array.' });
      reply(false, 'Invalid upload payload: nodes must be an array.');
      return;
    }
    for (const node of nodes) {
      fs[node.id] = node;
      if (fs[node.parentId]) {
        if (!fs[node.parentId].children) fs[node.parentId].children = [];
        // Avoid adding duplicate child references
        if (!fs[node.parentId].children.includes(node.id)) {
          fs[node.parentId].children.push(node.id);
        }
      }
    }

    // Store uploaded file contents server-side for late joiners
    if (fileContents && typeof fileContents === 'object') {
      Object.assign(state.roomState[roomId].fileContents, fileContents);
    }

    // Broadcast updated file tree AND contents atomically in one frame.
    // Mirrors the JOIN-path fix: bundling both into FS_SYNC ensures the client's
    // FS_SYNC handler seeds initialContentsRef before setFileSystem triggers a render,
    // eliminating the race for all users already in the room when a file is uploaded.
    io.to(roomId).emit(ACTIONS.FS_SYNC, {
      fileSystem: { ...fs },
      fileContents: fileContents && Object.keys(fileContents).length > 0 ? fileContents : undefined,
    });

    // Log the upload activity
    const fileCount = nodes.filter(n => n.type === 'file').length;
    const folderCount = nodes.filter(n => n.type === 'folder').length;
    const uploaderName = state.userSocketMap[socket.id] || 'Unknown';
    let msg = `${uploaderName} uploaded `;
    if (fileCount > 0 && folderCount > 0) {
      msg += `${fileCount} file${fileCount !== 1 ? 's' : ''} in ${folderCount} folder${folderCount !== 1 ? 's' : ''}`;
    } else if (fileCount > 0) {
      msg += `${fileCount} file${fileCount !== 1 ? 's' : ''}`;
    } else if (folderCount > 0) {
      msg += `${folderCount} folder${folderCount !== 1 ? 's' : ''}`;
    } else {
      msg += `workspace items`;
    }
    logAndBroadcastActivity(io, roomId, socket.id, 'upload', msg);

    // Acknowledge success to the uploader so the client can show the toast
    reply(true, '');
  });

  // ---- Access Control ----
  socket.on(ACTIONS.TOGGLE_PERMISSION, ({ roomId, targetSocketId, canWrite }) => {
    if (state.roomState[roomId] && state.roomState[roomId].admin === socket.id) {
      state.roomState[roomId].permissions[targetSocketId] = canWrite;
      const clients = getAllConnectedClients(io, roomId, state.roomState[roomId], state.userSocketMap);
      io.to(roomId).emit(ACTIONS.PERMISSION_CHANGED, { clients });

      // Log the permission change activity
      const targetName = state.userSocketMap[targetSocketId] || 'Unknown';
      const role = canWrite ? 'Editor' : 'Viewer';
      logAndBroadcastActivity(io, roomId, socket.id, 'permission', `Admin changed permissions for ${targetName} to ${role}.`);
    }
  });

  socket.on(ACTIONS.REQUEST_WRITE_ACCESS, ({ roomId, message, userName }) => {
    if (state.roomState[roomId] && state.roomState[roomId].admin) {
      const adminSocketId = state.roomState[roomId].admin;
      io.to(adminSocketId).emit(ACTIONS.WRITE_ACCESS_REQUESTED, {
        requesterSocketId: socket.id,
        userName,
        message
      });
    }
  });

  socket.on(ACTIONS.APPROVE_CODE_EDIT, ({ roomId, requesterSocketId }) => {
    if (!state.roomState[roomId] || state.roomState[roomId].admin !== socket.id) return;

    state.roomState[roomId].permissions[requesterSocketId] = true;

    const clients = getAllConnectedClients(io, roomId, state.roomState[roomId], state.userSocketMap);
    io.to(roomId).emit(ACTIONS.PERMISSION_CHANGED, { clients });

    io.to(requesterSocketId).emit(ACTIONS.APPROVE_CODE_EDIT, {
      roomId,
      canWrite: true,
    });

    // Log the approve access activity
    const requesterName = state.userSocketMap[requesterSocketId] || 'Unknown';
    logAndBroadcastActivity(io, roomId, socket.id, 'permission', `Admin approved Editor access for ${requesterName}.`);
  });

  socket.on(ACTIONS.DENY_CODE_EDIT, ({ roomId, requesterSocketId }) => {
    if (!state.roomState[roomId] || state.roomState[roomId].admin !== socket.id) return;

    io.to(requesterSocketId).emit(ACTIONS.DENY_CODE_EDIT, {
      roomId,
      canWrite: false,
    });
  });

  socket.on(ACTIONS.CODE_CHANGE, ({ roomId, code }) => {
    socket.to(roomId).emit(ACTIONS.CODE_CHANGE, { code });
  });

  socket.on(ACTIONS.SYNC_CODE, ({ code, socketId }) => {
    io.to(socketId).emit(ACTIONS.CODE_CHANGE, { code });
  });

  // ---- Group Chat ----
  socket.on(ACTIONS.CHAT_SEND, ({ roomId, message }) => {
    if (!state.roomState[roomId]) return;
    
    // Validate message
    if (!message || typeof message !== 'string') return;
    const trimmedMessage = message.trim();
    if (trimmedMessage.length === 0) return;
    const finalMessage = trimmedMessage.slice(0, 1000); // Max 1000 chars
    
    const chatMsg = {
      id: uuid(),
      userName: state.userSocketMap[socket.id] || 'Unknown',
      message: finalMessage,
      timestamp: new Date().toISOString(),
      socketId: socket.id
    };
    
    // Store message server-side (cap at 200 messages)
    state.roomState[roomId].chatMessages.push(chatMsg);
    if (state.roomState[roomId].chatMessages.length > 200) {
      state.roomState[roomId].chatMessages.shift(); // Remove oldest
    }
    
    // Broadcast to entire room (including sender)
    io.to(roomId).emit(ACTIONS.CHAT_RECEIVE, chatMsg);
    saveRoomToDb(roomId); // Save chat messages list to DB
  });

  // ---- File Lock & Edit Access Request System ----
  socket.on(ACTIONS.FILE_LOCKED, ({ roomId, fileId }) => {
    if (!state.roomState[roomId]) return;
    const room = state.roomState[roomId];
    const isRoomAdmin = room.admin === socket.id;
    const hasWritePermission = room.permissions[socket.id] === true;

    if (!hasWritePermission && !isRoomAdmin) {
      socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'You do not have permission to lock files in this room.' });
      return;
    }

    // Check if already locked by someone else (only admin can override)
    const existingLock = room.fileLocks?.[fileId];
    if (existingLock && existingLock.socketId !== socket.id && !isRoomAdmin) {
      socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'This file is already locked by someone else.' });
      return;
    }

    const userName = state.userSocketMap[socket.id] || 'Unknown';
    if (!room.fileLocks) room.fileLocks = {};
    room.fileLocks[fileId] = {
      socketId: socket.id,
      userName: userName,
      allowedUsers: {}
    };

    io.to(roomId).emit(ACTIONS.FILE_LOCKED, { fileId, socketId: socket.id, userName });
    io.to(roomId).emit(ACTIONS.LOCK_STATUS_UPDATE, {
      fileLocks: room.fileLocks,
      activeEditors: room.activeEditors || {}
    });
    saveRoomToDb(roomId);
  });

  socket.on(ACTIONS.FILE_UNLOCKED, ({ roomId, fileId }) => {
    if (!state.roomState[roomId]) return;
    const room = state.roomState[roomId];
    const lock = room.fileLocks?.[fileId];
    if (!lock) return;

    const isRoomAdmin = room.admin === socket.id;
    if (lock.socketId !== socket.id && !isRoomAdmin) {
      socket.emit(ACTIONS.PERMISSION_DENIED, { message: 'You cannot unlock a file locked by someone else.' });
      return;
    }

    delete room.fileLocks[fileId];
    io.to(roomId).emit(ACTIONS.FILE_UNLOCKED, { fileId });
    io.to(roomId).emit(ACTIONS.LOCK_STATUS_UPDATE, {
      fileLocks: room.fileLocks,
      activeEditors: room.activeEditors || {}
    });
    saveRoomToDb(roomId);
  });

  socket.on(ACTIONS.REQUEST_EDIT_ACCESS, ({ roomId, fileId }) => {
    if (!state.roomState[roomId]) return;
    const room = state.roomState[roomId];
    const lock = room.fileLocks?.[fileId];
    if (!lock) return;

    const userName = state.userSocketMap[socket.id] || 'Unknown';
    const fileName = room.fileSystem[fileId]?.name || 'file';

    // Route request to current lock owner
    io.to(lock.socketId).emit(ACTIONS.REQUEST_EDIT_ACCESS, {
      requesterSocketId: socket.id,
      requesterName: userName,
      fileId,
      fileName
    });
  });

  socket.on(ACTIONS.APPROVE_EDIT_ACCESS, ({ roomId, fileId, requesterSocketId }) => {
    if (!state.roomState[roomId]) return;
    const room = state.roomState[roomId];
    const lock = room.fileLocks?.[fileId];
    if (!lock) return;

    const isRoomAdmin = room.admin === socket.id;
    if (lock.socketId !== socket.id && !isRoomAdmin) return;

    if (!lock.allowedUsers) lock.allowedUsers = {};
    lock.allowedUsers[requesterSocketId] = true;

    // Notify requester
    io.to(requesterSocketId).emit(ACTIONS.APPROVE_EDIT_ACCESS, { fileId });
    
    // Broadcast lock status update to sync all clients
    io.to(roomId).emit(ACTIONS.LOCK_STATUS_UPDATE, {
      fileLocks: room.fileLocks,
      activeEditors: room.activeEditors || {}
    });
    saveRoomToDb(roomId);
  });

  socket.on(ACTIONS.REJECT_EDIT_ACCESS, ({ roomId, fileId, requesterSocketId }) => {
    if (!state.roomState[roomId]) return;
    const room = state.roomState[roomId];
    const lock = room.fileLocks?.[fileId];
    if (!lock) return;

    const isRoomAdmin = room.admin === socket.id;
    if (lock.socketId !== socket.id && !isRoomAdmin) return;

    const fileName = room.fileSystem[fileId]?.name || 'file';

    // Notify requester
    io.to(requesterSocketId).emit(ACTIONS.REJECT_EDIT_ACCESS, { fileId, fileName });
  });

  socket.on(ACTIONS.ACTIVE_EDITOR_CHANGED, ({ roomId, fileId }) => {
    if (!state.roomState[roomId]) return;
    const room = state.roomState[roomId];
    if (!room.activeEditors) room.activeEditors = {};

    const userName = state.userSocketMap[socket.id] || 'Unknown';

    if (fileId) {
      room.activeEditors[fileId] = { socketId: socket.id, userName };
    } else {
      // If fileId is null, user closed all files, so remove them from any file they were editing
      for (const [fId, editor] of Object.entries(room.activeEditors)) {
        if (editor.socketId === socket.id) {
          delete room.activeEditors[fId];
        }
      }
    }

    io.to(roomId).emit(ACTIONS.LOCK_STATUS_UPDATE, {
      fileLocks: room.fileLocks || {},
      activeEditors: room.activeEditors
    });
    saveRoomToDb(roomId);
  });


  socket.on('disconnecting', () => {
    const rooms = [...socket.rooms];
    rooms.forEach((roomId) => {
      if (state.roomState[roomId] && state.roomState[roomId].admin === socket.id) {
        const clientsInRoom = Array.from(io.sockets.adapter.rooms.get(roomId) || []).filter(id => id !== socket.id);
        if (clientsInRoom.length > 0) {
          // Don't transfer admin immediately — the admin may be refreshing.
          // Use a grace period so they can rejoin and reclaim ownership.
          if (!state.adminTransferTimers[roomId]) {
            state.adminTransferTimers[roomId] = setTimeout(async () => {
              delete state.adminTransferTimers[roomId];
              if (!state.roomState[roomId]) return;
              // Only transfer if admin socket is still disconnected
              const currentRoom = io.sockets.adapter.rooms.get(roomId);
              if (currentRoom && currentRoom.has(state.roomState[roomId].admin)) return;
              // Transfer admin to the first remaining connected client
              const remaining = Array.from(currentRoom || []);
              if (remaining.length > 0) {
                state.roomState[roomId].admin = remaining[0];
                state.roomState[roomId].permissions[remaining[0]] = true;
                // Rotate the admin token so the previous admin can never reclaim.
                state.roomState[roomId].adminToken = uuid();
                // Deliver the new token to the new admin only.
                io.to(remaining[0]).emit(ACTIONS.ADMIN_TOKEN, { adminToken: state.roomState[roomId].adminToken });
                const clients = getAllConnectedClients(io, roomId, state.roomState[roomId], state.userSocketMap);
                io.to(roomId).emit(ACTIONS.PERMISSION_CHANGED, { clients });
                await saveRoomToDb(roomId);
              }
            }, ADMIN_TRANSFER_DELAY_MS);
          }
        } else {
          state.roomCleanupTimers[roomId] = setTimeout(() => {
            delete state.roomState[roomId];
            delete state.roomCleanupTimers[roomId];
            if (state.adminTransferTimers[roomId]) {
              clearTimeout(state.adminTransferTimers[roomId]);
              delete state.adminTransferTimers[roomId];
            }
          }, ROOM_CLEANUP_DELAY_MS);
        }
      }

      socket.to(roomId).emit(ACTIONS.DISCONNECTED, {
        socketId: socket.id,
        userName: state.userSocketMap[socket.id],
      });

      // Log the leave activity
      const userName = state.userSocketMap[socket.id];
      if (userName && state.roomState[roomId]) {
        socket.to(roomId).emit(ACTIONS.ACTIVITY_RECEIVE, (() => {
          const room = state.roomState[roomId];
          const activity = {
            id: uuid(),
            userId: socket.id,
            userName,
            type: 'leave',
            message: `${userName} left the room.`,
            timestamp: new Date().toISOString(),
            meta: {}
          };
          if (!room.activities) room.activities = [];
          room.activities.push(activity);
          if (room.activities.length > 50) room.activities.shift();
          return activity;
        })());
      }

      if (state.roomState[roomId]) {
        const clients = getAllConnectedClients(io, roomId, state.roomState[roomId], state.userSocketMap).filter(c => c.socketId !== socket.id);
        socket.to(roomId).emit(ACTIONS.PERMISSION_CHANGED, { clients });
      }

      // Clean up file locks owned by the disconnecting client
      if (state.roomState[roomId] && state.roomState[roomId].fileLocks) {
        let lockChanged = false;
        for (const [fId, lock] of Object.entries(state.roomState[roomId].fileLocks)) {
          if (lock.socketId === socket.id) {
            delete state.roomState[roomId].fileLocks[fId];
            lockChanged = true;
            io.to(roomId).emit(ACTIONS.FILE_UNLOCKED, { fileId: fId });
          } else if (lock.allowedUsers && lock.allowedUsers[socket.id]) {
            // Remove user from allowed list
            delete lock.allowedUsers[socket.id];
            lockChanged = true;
          }
        }
        if (lockChanged) {
          io.to(roomId).emit(ACTIONS.LOCK_STATUS_UPDATE, {
            fileLocks: state.roomState[roomId].fileLocks,
            activeEditors: state.roomState[roomId].activeEditors || {}
          });
          saveRoomToDb(roomId);
        }
      }

      // Clean up active editors
      if (state.roomState[roomId] && state.roomState[roomId].activeEditors) {
        let editorChanged = false;
        for (const [fId, editor] of Object.entries(state.roomState[roomId].activeEditors)) {
          if (editor.socketId === socket.id) {
            delete state.roomState[roomId].activeEditors[fId];
            editorChanged = true;
          }
        }
        if (editorChanged) {
          io.to(roomId).emit(ACTIONS.LOCK_STATUS_UPDATE, {
            fileLocks: state.roomState[roomId].fileLocks || {},
            activeEditors: state.roomState[roomId].activeEditors
          });
          saveRoomToDb(roomId);
        }
      }
    });
    delete state.userSocketMap[socket.id];
    delete state.socketRoomMap[socket.id];
  });
});
};
