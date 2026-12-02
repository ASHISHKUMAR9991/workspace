# Tandem

Tandem is a real-time collaborative workspace for shared documents and whiteboards. It uses Yjs to merge edits, so collaborators can work at the same time and continue editing offline.

## Features

- Rich-text documents with headings, lists, quotes, code blocks, and tables
- Shared whiteboard with pen, eraser, rectangles, sticky notes, undo, and PNG export
- Live collaborator presence, cursors, and whiteboard pointers
- Comments with quoted text and resolve/reopen controls
- Version snapshots and restore
- Signed workspace invites with viewer, commenter, and editor roles
- Account sign-in backed by MongoDB Atlas (required to run the app)
- Browser-side persistence for offline editing and reconnect sync

## Technology

- React 18 and Vite
- React Router 7 for nested workspace routes and route parameters
- Tiptap and ProseMirror
- Yjs and y-websocket
- Node.js, Express, Mongoose, MongoDB Atlas, and ws

## Requirements

- Node.js 20 or newer
- npm

## Setup and run

From the project root, install the dependencies:

```bash
npm run setup
```

To use MongoDB Atlas, copy `.env.example` to `.env` and set `MONGODB_URI` to your Atlas application URI. Atlas is required to run the app in development and production. The automated integration suite uses an isolated temporary file adapter.

In Atlas, create a database user, add your computer/server IP to the project's IP access list, then select **Connect → Drivers → Node.js** to get the URI. This database user is separate from your Atlas website login. URL-encode reserved characters in its password. Follow the [Atlas Node.js connection guide](https://www.mongodb.com/docs/drivers/node/current/get-started/) and [IP access-list guide](https://www.mongodb.com/docs/atlas/security/add-ip-address-to-list/). Keep `.env` private; do not share or commit the connection URI.

To copy existing local demo data to Atlas, configure `.env`, then run:

```bash
npm --prefix server run migrate:local
```

The migration can be rerun; existing Atlas records are kept, and local source files are not deleted.

Start the development servers:

```bash
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). The Vite client runs on port 5173 and proxies API and WebSocket requests to the server on port 4000.

To build the client and run the app from the Node server instead:

```bash
npm run build
npm start
```

Then open [http://localhost:4000](http://localhost:4000).

## Demo walkthrough

1. Create an account and open a workspace in two browser sessions.
2. Invite the second account as an editor, then edit the same document from both sessions. Show the live cursors and presence indicator.
3. Open the whiteboard and draw from one session. Show the drawing and pointer updating in the other.
4. Select text, add a comment, and resolve it from the other session.
5. Save a version, make a change, and restore the saved version.
6. Take one session offline, make edits in both sessions, then reconnect and show the merged result.
7. Restart the server and reload to show that workspace data persists in Atlas.

## CE-2 evaluation guide

The CE-2 part of the course plan in the supplied outline focuses on MongoDB/Mongoose (module 5), React (module 6), and full-stack integration (module 7). Tandem requires MongoDB Atlas at runtime. The isolated integration tests use a temporary file adapter so test records never reach your Atlas database.

| Course topic | Where to show it in Tandem |
| --- | --- |
| React components, props, state, effects, reducer, auth/workspace context, custom hooks and conditional rendering | `client/src/App.jsx`, `client/src/contexts/AuthContext.jsx`, `client/src/contexts/WorkspaceContext.jsx`, `client/src/hooks/useWorkspaceFilters.js`, `client/src/components/Workspace.jsx` |
| React Router, nested routes and route parameters | `BrowserRouter` in `client/src/main.jsx`; nested workspace routes and `useParams` in `client/src/App.jsx` (`/workspaces/:id/:view`) |
| REST API integration and JSON | `client/src/api.js`; `/api/docs` routes in `server/index.js` |
| CRUD | Create, list, rename and delete workspaces in `App.jsx` and `server/index.js` |
| Search, filtering and pagination | Workspace list in `client/src/components/Sidebar.jsx`; reducer and custom hook in `client/src/hooks/useWorkspaceFilters.js` |
| Forms, validation and useful errors | Sign-in form in `App.jsx`; server validation in `server/auth-store.js` and `server/index.js` |
| Authentication, protected routes and role-based access | `server/access.js`, `server/index.js`, and access checks in `Workspace.jsx` |
| MongoDB/Mongoose schemas, validation, indexes, statics, middleware, virtual populate and aggregation | `server/db.js`, `server/store.js`, and `GET /api/docs/stats` |
| File upload with progress | Workspace file menu and progress bar; upload/download API routes in `server/index.js`; attachment documents store metadata and bytes |
| Loading and connection states | App loading messages and live/offline status in `Workspace.jsx` |
| Full-stack integration | Vite proxy in `client/vite.config.js`; Express serves `client/dist` after a production build |
| Integration test workflow | Server tests are under `server/test/`; run `npm test` when asked to verify the project |

**Persistence note:** `MONGODB_URI` is required. Accounts, workspaces, comments, uploads, versions, and Yjs snapshots are stored in Atlas. The browser keeps an IndexedDB cache for offline editing; it is a collaboration feature and is not the server database. Automated integration tests use a temporary isolated directory.

### Short demo order

1. Sign up with a demo account, then create a document and a whiteboard. Search by title and filter by workspace type.
2. Rename a workspace, refresh the page, and show that the title persists. Upload a small file and download it again.
3. Open the same invite link in a second browser session. Show a live edit, then try viewer access to show the read-only role.
4. Add a comment, save a version, restore it, and briefly demonstrate offline edits reconnecting.
5. Point to `client/src/api.js` for the browser request wrapper, the matching `/api` route in `server/index.js`, and `server/store.js` for persistence.

### Explain the project in your own words

Use this as a reminder, then describe the flow naturally in your own style:

> Tandem is a shared workspace for documents and whiteboards. React renders the interface, and it calls an Express REST API for accounts, workspaces, comments, versions, and attachments. Mongoose models store that data in MongoDB Atlas. Signed session tokens identify the user, while a separate workspace token limits what that user can do. Yjs sends concurrent edits over WebSockets; browser IndexedDB keeps local edits available during a connection loss.

Questions to practice:

- **Why use Yjs?** It merges concurrent edits from multiple browsers and supports local-first editing.
- **What does middleware do here?** It checks a request before the route runs, for example verifying the signed-in user or a workspace role.
- **How does a viewer differ from an editor?** The server checks the signed role on protected routes and the React UI disables editing controls for viewers.
- **What happens during an upload?** The browser sends the file bytes with its name; Express checks access and size, then stores the bytes and metadata for that workspace.
- **What would you improve next?** Add invite revocation, password reset, and more browser-level integration checks.

## Architecture

Each workspace is represented by a Yjs document. Tiptap binds the document text to the editor, and the whiteboard stores strokes and shapes in shared Yjs arrays. Clients exchange updates and presence through WebSockets. The server keeps active Yjs documents in memory and saves their state to MongoDB when Atlas is configured. Browser IndexedDB keeps a local copy for offline editing.

Comments, attachments, and version snapshots use separate MongoDB collections. Invite and session tokens are signed by a server-side secret created on first run.

```text
Browser A ── WebSocket updates/presence ── Node server ── WebSocket ── Browser B
    │                                          │                           │
    └── IndexedDB offline copy                 └── MongoDB Atlas            └── IndexedDB offline copy
```

## Verification

Run the server integration tests with the Node.js 22 version used by CI:

```bash
npm run test:ci
```

Build the client with:

```bash
npm run build
```

After configuring an Atlas URI in `.env`, check MongoDB connectivity and temporary CRUD, comment, attachment, Yjs-state, and version writes with:

```bash
npm --prefix server run test:atlas
```

The Atlas smoke check removes its temporary workspace and account when it finishes.

## Production deployment

The app can run as one Docker service. The container builds the React client and serves it from Express. Atlas stores project data; a small persistent volume keeps the token-signing key stable between restarts.

Put `MONGODB_URI` in the root `.env` file first; Docker Compose requires it for production mode.

```bash
docker compose up --build
```

Then visit [http://localhost:4000](http://localhost:4000). Press `Ctrl+C` to stop the app. Keep the Docker volume between runs so existing sign-in sessions and invite links remain valid; removing it resets the signing key but does not delete Atlas records.

For a hosting provider that accepts Docker images, build from the included `Dockerfile`, expose port `4000` (or set the container's `PORT` to the port provided by the host), and set `MONGODB_URI`. The `/app/server/data` volume stores only the signing key used for session and workspace tokens; all project records live in Atlas. Do not commit `.env` files or runtime data.

GitHub Actions runs the production client build and the server integration suite on each push and pull request using `.github/workflows/ci.yml`.

## Current limitations

- There is no password reset flow.
- Invite links do not currently support revocation.
- Comments quote selected text but are not anchored to a moving text range.
- Version history stores full snapshots and restore replaces the document and whiteboard state.
- The whiteboard eraser paints white strokes; there is no object selection or image insertion.
- Workspace title changes are not synchronized live.

## Project structure

```text
client/   React app, editor, whiteboard, and styles
server/   HTTP and WebSocket server, access control, persistence, and tests
```

Without `MONGODB_URI`, Tandem exits with a setup error instead of writing application records to local files. Automated integration tests use a temporary file adapter; the browser's IndexedDB cache remains for offline editing. `server/data/` still contains the pre-Atlas records and signing key from the earlier local setup. Keep that backup until those records are explicitly migrated and verified in Atlas. Runtime files are excluded from version control.
