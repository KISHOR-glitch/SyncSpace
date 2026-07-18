# SyncSpace 🚀

Real-time collaborative coding in the browser. Create rooms, edit shared files, manage access, and work on the same project with your team — live CRDT-synced editing with named cursors, a VS Code-style file explorer, and role-based access control.

## ✨ Features

- **Conflict-free real-time editing** — teammates type simultaneously; edits merge via CRDTs (Yjs), never overwrite
- **Live presence** — every collaborator gets a stable personal color and a name label pinned to their cursor
- **VS Code-style workspace** — file and folder explorer with inline create, rename, and delete
- **Multi-file tabs** — switch between open files without losing context
- **Role-based access control** — admin, editor, and viewer roles with a request/approve flow for read-only participants
- **Project import & export** — upload individual files or entire folders; download the active project as a ZIP archive
- **Syntax highlighting** — automatic highlighting based on file extension
- **Invite links** — share a room via a generated link, no account required

## 🛠️ Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React, React Router, CodeMirror 5 |
| Editors | CodeMirror 5 (`y-codemirror`), Yjs CRDT awareness |
| Real-time | Socket.IO, Yjs (CRDT) + y-protocols awareness |
| Backend | Node.js, Express, Socket.IO |
| Database | MongoDB via Mongoose |
| Utilities | JSZip, UUID, React Hot Toast, Vanilla CSS |

## 🏗️ High-Level Design

```mermaid
flowchart TB
    subgraph Client["Client — React + CodeMirror 5"]
        Landing["Landing / Join pages"]
        Dash["Room dashboard<br/>(create, join, invite)"]
        Editor["Code editor<br/>CodeMirror 5 + y-codemirror"]
        Explorer["File & folder explorer"]
        Session["Y.Doc + Awareness"]
        Editor --> Session
    end

    subgraph Backend["Backend — Express + Socket.IO"]
        Auth["Room auth<br/>ownership · role checks"]
        Rooms["Room module<br/>routes → controller → service"]
        Gateway["Socket gateway<br/>membership-checked relay"]
        Activity["Activity logger<br/>audit log of room events"]
        Rooms --> Activity
    end

    DB[("MongoDB<br/>rooms · files · activity<br/>role membership")]

    Client -- "REST (axios)" --> Backend
    Session <-- "YJS_UPDATE / YJS_AWARENESS<br/>(binary delta)" --> Gateway
    Auth --> DB
    Rooms --> DB
    Activity --> DB
```

**Separation of concerns:** MongoDB owns *all persistent state* (room metadata, file trees, membership, activity logs). The Socket.IO gateway owns *ephemeral relay* and holds zero document state — it fans out binary Yjs deltas to room members after a membership check.

## 🔄 System Design Deep-Dives

### 1. Real-time collaboration (CRDT)

Document sync is conflict-free by construction: both editors bind to a shared `Y.Doc`, and Yjs (YATA algorithm) guarantees every replica converges to the identical state regardless of message order — Strong Eventual Consistency.

```mermaid
sequenceDiagram
    participant A as User A (editor)
    participant GW as Gateway (Socket.IO)
    participant B as User B (editor)

    Note over A,B: both users joined the same room ID
    A->>GW: ROOM_JOIN {roomId}
    GW->>GW: DB membership / role check
    GW-->>B: USER_JOINED
    B->>GW: YJS_UPDATE (full state push)
    GW-->>A: YJS_UPDATE — late joiner catches up

    loop every local edit
        A->>GW: YJS_UPDATE (binary delta)
        GW->>GW: socket.rooms.has(room)?
        GW-->>B: YJS_UPDATE
        B->>B: Y.applyUpdate(doc, delta, "remote")
    end

    A-)GW: YJS_AWARENESS (cursor pos, name, color)
    GW--)B: YJS_AWARENESS → named colored caret
```

Key properties:
- **The server is a dumb relay** — it never materializes documents, so scaling it means scaling message fan-out, not document computation
- **Echo loops are prevented by origin tags**: remote updates are applied with `origin="remote"`, and the local update listener skips that origin
- **Awareness (cursors, names, colors) is ephemeral** — a separate protocol that auto-expires, never persisted
- **Per-user undo** — `Y.UndoManager` tracks origins, so Ctrl+Z undoes only your own edits

### 2. Persistence: file saves → MongoDB

File content changes are written to MongoDB via the REST API. The activity logger appends an immutable audit record for every room event.

```mermaid
sequenceDiagram
    participant C as Client
    participant API as room service
    participant DB as MongoDB

    Note over C: user saves / file changes
    C->>API: PATCH /room/:id/file/:fileId {content}
    API->>DB: update file content
    API-->>C: 200 OK
    API->>DB: append activity record

    Note over C,DB: file create path
    C->>API: POST /room/:id/file {name, type, parentId}
    API->>DB: insert file node
    API-->>C: 201 {fileId}
    API->>API: emit FILE_CREATED to room socket
```

Design decisions worth knowing:
- **Activity log is a separate collection** (`activities`) — removes any document size cap and enables full room history
- **Role checks are DB-verified** on every REST call and at the socket gateway before any relay
- **Embedded file tree** in the room document keeps file hierarchy reads to a single DB query

### 3. Access control & roles

```mermaid
flowchart LR
    Login["User joins room"] --> Check["DB role lookup<br/>(admin / editor / viewer)"]
    Check --> Admin["Admin<br/>full control<br/>manage members"]
    Check --> Editor["Editor<br/>read + write files"]
    Check --> Viewer["Viewer<br/>read-only<br/>can request edit access"]
    Viewer --> Request["Request edit access"]
    Request --> Admin2["Admin approves → role upgraded"]
```

- Roles are enforced server-side — the client UI reflects the role, but write operations are rejected by the API if the role is insufficient
- Room ownership is tracked in the DB; the owner can transfer or revoke roles
- Socket relay is gated: the gateway checks room membership before forwarding any Yjs update

### 4. Data model

```js
// Room document (MongoDB / Mongoose)
{
  roomId: String,         // unique short code used in invite links
  name: String,
  owner: String,          // userId of the room creator
  members: [{
    userId: String,
    role: "admin" | "editor" | "viewer"
  }],
  files: [{               // embedded file tree
    id: String,
    name: String,
    type: "file" | "folder",
    parentId: String | null,
    content: String
  }],
  createdAt: Date
}

// Activity document — separate collection, append-only audit log
{
  roomId: String,
  activityId: String,     // UUID
  socketId: String,
  userName: String,
  type: "join" | "leave" | "create" | "delete" | "rename" | "upload" | "permission" | "lock" | "unlock",
  message: String,
  meta: Object,           // e.g. { fileName, nodeId, role }
  createdAt: Date         // event timestamp (indexed with roomId)
}
```

## 🚀 Getting Started

### Prerequisites

- Node.js 18+
- MongoDB (local `mongod` or [MongoDB Atlas](https://www.mongodb.com/atlas))
- npm 9+

### Setup

```bash
git clone https://github.com/suresh1319/Collab-Code-Editor.git
cd Collab-Code-Editor
npm install

# configure
cp server/.env.example server/.env
# fill in: PORT, CLIENT_ORIGIN, MONGODB_URI

# run (two terminals)
npm run dev        # starts frontend :3000 + backend :3001 together
```

Or run separately:

```bash
npm run server     # backend only  → http://localhost:3001
npm start          # frontend only → http://localhost:3000
```

## 📁 Project Structure

```
Collab-Code-Editor/
├── client/
│   └── src/
│       ├── components/   Reusable UI: editor, explorer, tabs, modals
│       ├── hooks/        Shared React hooks (Yjs session, execution)
│       ├── pages/        Route-level screens: landing, join, editor
│       ├── utils/        ZIP export, preview handling, helpers
│       ├── Actions.js    Shared socket event constants
│       └── socket.js     Frontend socket initialization
├── server/
│   ├── models/           Mongoose schemas (Room, Activity, …)
│   ├── controllers/      Route handler logic
│   ├── routes/           Express route definitions
│   ├── services/         Business logic layer
│   ├── config/           DB connection
│   └── server.js         Main Express + Socket.IO entrypoint
└── package.json          Root scripts (dev, server, prod)
```

## ⚖️ Trade-offs & Scaling Path

| Current design | Why | At scale |
|---|---|---|
| MongoDB single instance | Simple, zero infra overhead | MongoDB replica set or Atlas |
| Socket.IO single process | Low fan-out (small rooms) | Redis adapter + sticky sessions |
| In-memory Yjs awareness | Ephemeral, never needs persistence | Same — awareness is by design transient |
| File content embedded in room doc | Collocated with metadata, one query | Offload large content to S3/object store |
| Activity in separate collection | Removes doc size cap, full history | Time-series collection or dedicated log store |




