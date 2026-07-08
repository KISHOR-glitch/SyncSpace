const http = require('http');
const { Server } = require('socket.io');
const WebSocket = require('ws');
const setupWSConnection = require('y-websocket/bin/utils').setupWSConnection;

require('dotenv').config();

const connectDB = require('./config/db');
const app = require('./app');
const setupSocketEvents = require('./controllers/socketController');

// Initialize MongoDB
connectDB();

const PORT = process.env.PORT || 3001;
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || 'http://localhost:3000';

const server = http.createServer(app);

// Setup Socket.IO
const io = new Server(server, {
  cors: {
    origin: CLIENT_ORIGIN,
    methods: ['GET', 'POST'],
    credentials: true
  }
});

io.on('connection', (socket) => {
  setupSocketEvents(socket); // Or setupSocketEvents(io) depending on how we structured it
});

// Actually, in our extracted socketController, we exported `function setupSocketEvents(io)` 
// and inside it we do `io.on('connection', (socket) => { ... })`. Wait! 
// Did I wrap it in `io.on` in the extraction script? Let me check `scratch/extract.js`.
// The original `server.js` had `io.on('connection', (socket) => {` at line 188.
// My extract script sliced from line 187 (`io.on('connection', (socket) => {`) 
// to line 828 (`});` which closes `io.on`).
// So `socketController.js` already contains `io.on('connection', ...)`.
// So here we just need to pass `io` to it!
setupSocketEvents(io);

server.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

// Yjs WebSocket server (Attached to the same HTTP server)
const wss = new WebSocket.Server({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  if (request.url.startsWith('/yjs')) {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  }
});

wss.on('connection', (conn, req) => {
  setupWSConnection(conn, req);
});
console.log('Yjs WebSocket server is attached to the HTTP server');
