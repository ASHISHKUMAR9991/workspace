import './load-env.js'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { WebSocketServer } from 'ws'
import * as Y from 'yjs'
import * as store from './store.js'
import * as authStore from './auth-store.js'
import { closeDatabase, connectDatabase } from './db.js'
import { getBearerToken, getWorkspaceToken, issueAccessToken, issueSessionToken, verifyAccessToken, verifySessionToken } from './access.js'
import { SharedDoc, setupConnection } from './sync.js'

const PORT = Number(process.env.PORT || 4000)
const SAVE_DEBOUNCE_MS = 1000

// ---------------------------------------------------------------------------
// In-memory registry of live workspaces
// ---------------------------------------------------------------------------
/** @type {Map<string, SharedDoc>} */
const docs = new Map()
const saveTimers = new Map()

function persistNow(doc) {
  clearTimeout(saveTimers.get(doc.name))
  saveTimers.delete(doc.name)
  return store.saveState(doc.name, Y.encodeStateAsUpdate(doc))
}

function schedulePersist(doc) {
  if (saveTimers.has(doc.name)) return
  saveTimers.set(
    doc.name,
    setTimeout(() => {
      persistNow(doc).catch((error) => console.error(`[storage:${doc.name}] save failed:`, error.message))
    }, SAVE_DEBOUNCE_MS)
  )
}

const hooks = {
  onUpdate(doc, update, origin) {
    if (origin === 'load') return // that's us reading from disk, nothing to save/forward
    schedulePersist(doc)
  },
  onEmpty(doc) {
    if (doc.deleted) {
      docs.delete(doc.name)
      doc.destroy()
      return
    }
    // Last user left: save merged state before evicting it from memory.
    persistNow(doc).then(() => {
      if (doc.conns.size > 0 || docs.get(doc.name) !== doc) return
      docs.delete(doc.name)
      doc.destroy()
    }).catch((error) => console.error(`[storage:${doc.name}] save failed:`, error.message))
  },
}

async function getSharedDoc(id) {
  let doc = docs.get(id)
  if (doc) return doc
  doc = new SharedDoc(id, hooks)
  const saved = await store.loadState(id)
  if (saved) Y.applyUpdate(doc, saved, 'load')
  docs.set(id, doc)
  return doc
}

// ---------------------------------------------------------------------------
// REST API  (workspace list + version history)
// ---------------------------------------------------------------------------
const app = express()
app.use('/api/docs/:id/attachments', express.raw({ type: '*/*', limit: '5mb' }))
app.use(express.json({ limit: '1mb' }))

function requireSession(req, res, next) {
  const user = verifySessionToken(getBearerToken(req))
  if (!user) return res.status(401).json({ error: 'Please sign in to continue.' })
  req.user = user
  next()
}

const asyncRoute = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next)
}
const asyncParam = (handler) => (req, res, next, value) => {
  Promise.resolve(handler(req, res, next, value)).catch(next)
}

app.post('/api/auth/register', asyncRoute(async (req, res) => {
  try {
    const user = await authStore.registerUser(req.body || {})
    res.status(201).json({ user, token: issueSessionToken(user) })
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message || 'Could not create account.' })
  }
}))

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const user = await authStore.authenticateUser(req.body || {})
  if (!user) return res.status(401).json({ error: 'Username or password is incorrect.' })
  res.json({ user, token: issueSessionToken(user) })
}))

app.get('/api/auth/me', requireSession, asyncRoute(async (req, res) => {
  const user = await authStore.findUser(req.user.userId)
  if (!user) return res.status(401).json({ error: 'Account no longer exists.' })
  res.json(user)
}))

app.use('/api/docs', requireSession)

app.post('/api/docs/:id/attachments', asyncRoute(async (req, res) => {
  const id = req.params.id
  if (!store.isValidId(id) || !(await store.getDoc(id))) return res.status(404).json({ error: 'workspace not found' })
  const claims = verifyAccessToken(getWorkspaceToken(req), id)
  if (!claims || !['editor', 'owner'].includes(claims.role)) return res.status(403).json({ error: 'Editor access is required.' })
  const filename = decodeURIComponent(String(req.headers['x-file-name'] || 'attachment'))
  if (!req.body?.length) return res.status(400).json({ error: 'Choose a non-empty file.' })
  res.status(201).json(await store.addAttachment(id, filename, req.headers['content-type'], req.body))
}))

app.get('/api/docs/:id/attachments', asyncRoute(async (req, res) => {
  const id = req.params.id
  if (!store.isValidId(id) || !(await store.getDoc(id))) return res.status(404).json({ error: 'workspace not found' })
  const claims = verifyAccessToken(getWorkspaceToken(req), id)
  if (!claims) return res.status(403).json({ error: 'A valid workspace invite is required.' })
  res.json(await store.listAttachments(id))
}))

app.get('/api/docs/:id/attachments/:attachmentId', asyncRoute(async (req, res) => {
  const id = req.params.id
  if (!store.isValidId(id) || !(await store.getDoc(id))) return res.status(404).json({ error: 'workspace not found' })
  const claims = verifyAccessToken(getWorkspaceToken(req), id)
  if (!claims) return res.status(403).json({ error: 'A valid workspace invite is required.' })
  const attachment = await store.getAttachment(id, req.params.attachmentId)
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' })
  res.setHeader('Content-Type', attachment.metadata.mimeType)
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(attachment.metadata.filename)}`)
  res.send(attachment.bytes)
}))

app.get('/api/health', async (_req, res) => {
  let connections = 0
  docs.forEach((d) => (connections += d.conns.size))
  res.json({ ok: true, liveDocs: docs.size, connections, storage: store.getStorageMode() })
})

app.get('/api/docs', asyncRoute(async (req, res) => {
  const docs = await store.listDocs()
  res.json(docs.map((doc) => doc.ownerUserId === req.user.userId
    ? { ...doc, ownerAccessToken: issueAccessToken(doc.id, 'owner') }
    : doc))
}))

app.get('/api/docs/stats', asyncRoute(async (req, res) => {
  res.json(await store.summarizeDocs(req.user.userId))
}))

app.post('/api/docs', asyncRoute(async (req, res) => {
  const { title, type, permission } = req.body || {}
  if (type && !['doc', 'board'].includes(type)) return res.status(400).json({ error: 'Choose document or whiteboard type.' })
  if (permission && !['viewer', 'commenter', 'editor'].includes(permission)) return res.status(400).json({ error: 'Choose viewer, commenter, or editor access.' })
  const doc = await store.createDoc(title, { type, permission, ownerId: req.user.userId })
  res.status(201).json({ ...doc, accessToken: issueAccessToken(doc.id, 'owner') })
}))

// everything below needs an existing workspace
app.param('id', asyncParam(async (req, res, next, id) => {
  if (!store.isValidId(id)) return res.status(404).json({ error: 'workspace not found' })
  const doc = await store.getDoc(id)
  if (!doc) return res.status(404).json({ error: 'workspace not found' })
  req.docMeta = doc
  next()
}))

const ROLE_LEVEL = { viewer: 0, commenter: 1, editor: 2, owner: 3 }
function requireRole(minimum) {
  return (req, res, next) => {
    const claims = verifyAccessToken(getWorkspaceToken(req), req.params.id)
    if (!claims) return res.status(403).json({ error: 'A valid workspace invite is required.' })
    if (ROLE_LEVEL[claims.role] < ROLE_LEVEL[minimum]) return res.status(403).json({ error: `${minimum} access is required.` })
    req.access = claims
    next()
  }
}

app.post('/api/docs/:id/claim', asyncRoute(async (req, res) => {
  const doc = await store.claimLegacyDoc(req.params.id, req.user.userId)
  if (!doc) return res.status(409).json({ error: 'This workspace has already been claimed. Open an invite link.' })
  res.json({ accessToken: issueAccessToken(doc.id, 'owner') })
}))

app.get('/api/docs/:id/access', requireRole('viewer'), (req, res) => {
  res.json({ role: req.access.role })
})

app.post('/api/docs/:id/invites', requireRole('owner'), (req, res) => {
  const { role } = req.body || {}
  if (!['viewer', 'commenter', 'editor'].includes(role)) return res.status(400).json({ error: 'Choose viewer, commenter, or editor.' })
  res.status(201).json({ accessToken: issueAccessToken(req.params.id, role), role })
})

app.patch('/api/docs/:id', requireRole('editor'), asyncRoute(async (req, res) => {
  const { title, type, permission } = req.body || {}
  if (type && !['doc', 'board'].includes(type)) return res.status(400).json({ error: 'Choose document or whiteboard type.' })
  if (permission && !['viewer', 'commenter', 'editor'].includes(permission)) return res.status(400).json({ error: 'Choose viewer, commenter, or editor access.' })
  res.json(await store.renameDoc(req.params.id, title, { type, permission }))
}))

app.delete('/api/docs/:id', requireRole('owner'), asyncRoute(async (req, res) => {
  const doc = docs.get(req.params.id)
  if (doc) {
    doc.deleted = true
    clearTimeout(saveTimers.get(doc.name))
    saveTimers.delete(doc.name)
    docs.delete(doc.name)
    for (const connection of doc.conns.keys()) connection.close(1008, 'Workspace deleted')
    doc.destroy()
  }
  if (!await store.deleteDoc(req.params.id)) return res.status(404).json({ error: 'workspace not found' })
  res.json({ ok: true })
}))

app.get('/api/docs/:id/versions', requireRole('viewer'), asyncRoute(async (req, res) => {
  res.json(await store.listVersions(req.params.id))
}))

// Snapshot the *live* merged state (what everyone currently sees), not just what's on disk.
app.post('/api/docs/:id/versions', requireRole('editor'), asyncRoute(async (req, res) => {
  const live = docs.get(req.params.id)
  const update = live ? Y.encodeStateAsUpdate(live) : await store.loadState(req.params.id) || Y.encodeStateAsUpdate(new Y.Doc())
  res.status(201).json(await store.saveVersion(req.params.id, req.body || {}, update))
}))

app.get('/api/docs/:id/versions/:vid', requireRole('viewer'), asyncRoute(async (req, res) => {
  const v = await store.getVersion(req.params.id, req.params.vid)
  if (!v) return res.status(404).json({ error: 'version not found' })
  res.json(v)
}))

app.get('/api/docs/:id/comments', requireRole('viewer'), asyncRoute(async (req, res) => {
  let comments = await store.listComments(req.params.id)
  if (!comments.length) {
    let legacy = docs.get(req.params.id)
    let temporary
    if (!legacy) {
      const saved = await store.loadState(req.params.id)
      if (saved) {
        temporary = new Y.Doc()
        Y.applyUpdate(temporary, saved, 'load')
        legacy = temporary
      }
    }
    if (legacy) {
      await store.importLegacyComments(req.params.id, legacy.getArray('comments').toArray().map((item) => item.toJSON()))
      temporary?.destroy()
      comments = await store.listComments(req.params.id)
    }
  }
  res.json(comments)
}))

app.post('/api/docs/:id/comments', requireRole('commenter'), asyncRoute(async (req, res) => {
  const { author, color, text, quote } = req.body || {}
  if (!String(text || '').trim()) return res.status(400).json({ error: 'Comment text is required.' })
  res.status(201).json(await store.addComment(req.params.id, { author: req.user.name || author, color: req.user.color || color, text, quote }))
}))

app.patch('/api/docs/:id/comments/:commentId', requireRole('commenter'), asyncRoute(async (req, res) => {
  const comment = await store.setCommentResolved(req.params.id, req.params.commentId, req.body?.resolved)
  if (!comment) return res.status(404).json({ error: 'Comment not found.' })
  res.json(comment)
}))

app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error)
  console.error('[api]', error.message)
  res.status(error.status || 500).json({ error: error.status ? error.message : 'The request could not be completed.' })
})

// ---------------------------------------------------------------------------
// Serve the built React app if present (single-process demo: `npm run build` then `npm start`)
// ---------------------------------------------------------------------------
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../client/dist')
if (fs.existsSync(dist)) {
  app.use(express.static(dist))
  app.use((req, res, next) => (req.method === 'GET' && !req.path.startsWith('/api') ? res.sendFile(path.join(dist, 'index.html')) : next()))
}

// ---------------------------------------------------------------------------
// WebSocket endpoint:  ws://host/collab/<workspaceId>
// ---------------------------------------------------------------------------
const server = http.createServer(app)
const wss = new WebSocketServer({ noServer: true })

server.on('upgrade', (req, socket, head) => {
  void (async () => {
  const match = new URL(req.url, 'http://localhost').pathname.match(/^\/collab\/([^/]+)$/)
  const id = match && decodeURIComponent(match[1])
  if (!id || !store.isValidId(id)) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
    return socket.destroy()
  }

  const docMeta = await store.getDoc(id)
  if (!docMeta) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
    return socket.destroy()
  }

  const url = new URL(req.url, 'http://localhost')
  const access = verifyAccessToken(url.searchParams.get('token'), id)
  const user = verifySessionToken(url.searchParams.get('session'))
  if (!access || !user) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    return socket.destroy()
  }

  const sharedDoc = await getSharedDoc(id)
  wss.handleUpgrade(req, socket, head, (ws) => setupConnection(ws, sharedDoc, access.role))
  })().catch((error) => {
    console.error('[websocket]', error.message)
    socket.destroy()
  })
})

try {
  await connectDatabase()
} catch (error) {
  console.error(`[database] ${error.message}`)
  process.exit(1)
}

server.listen(PORT, () => {
  console.log(`collab server on http://localhost:${PORT}  (ws path: /collab/<id>, storage: ${store.getStorageMode()})`)
})

// flush everything on shutdown so no edits are lost
async function shutdown() {
  // Close live collaboration sockets too, so dev/test servers can exit cleanly.
  wss.clients.forEach((client) => client.close(1001, 'Server shutting down'))
  const forceClose = setTimeout(() => wss.clients.forEach((client) => client.terminate()), 1000)
  forceClose.unref()
  try {
    await Promise.all([...docs.values()].map(persistNow))
    await closeDatabase()
  } catch (error) {
    console.error(`[shutdown] ${error.message}`)
  }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
