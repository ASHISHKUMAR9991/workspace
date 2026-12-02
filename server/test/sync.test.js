// End-to-end test: real server process, real WebSocket clients (y-websocket provider).
// Run with:  npm test        (needs devDependency y-websocket)
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { connectDatabase, Workspace as WorkspaceModel } from '../db.js'

const PORT = 4100 + Math.floor(Math.random() * 500)
const HTTP = `http://localhost:${PORT}`
const WS = `ws://localhost:${PORT}/collab`
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-test-'))
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let server
let sessionToken
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(25)
  }
  throw new Error('timed out waiting for condition')
}
const api = (p, opts = {}, token) =>
  fetch(HTTP + p, { ...opts, headers: { 'content-type': 'application/json', ...(sessionToken ? { authorization: `Bearer ${sessionToken}` } : {}), ...(token ? { 'x-workspace-access': token } : {}), ...opts.headers } }).then((r) => r.json())

function client(room, token) {
  const doc = new Y.Doc()
  // disableBc: stop the two in-process clients from syncing via BroadcastChannel instead of the server
  const provider = new WebsocketProvider(WS, room, doc, { WebSocketPolyfill: WebSocket, disableBc: true, params: { token, session: sessionToken } })
  return { doc, provider, text: doc.getText('t') }
}

before(async () => {
  server = spawn('node', ['index.js'], { cwd: serverDir, env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, MONGODB_URI: '', NODE_ENV: 'test' }, stdio: 'ignore' })
  await until(async () => {
    try {
      return (await api('/api/health')).ok
    } catch {
      return false
    }
  })
  const account = await fetch(`${HTTP}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'testuser', name: 'Tester', password: 'test-password-123' }),
  }).then((r) => r.json())
  sessionToken = account.token
})

after(() => {
  server?.kill()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('uses isolated file storage for integration tests', async () => {
  const { getStorageMode } = await import('../store.js')
  assert.equal(getStorageMode(), 'test-files')
})

test('requires MongoDB Atlas outside the isolated test environment', async () => {
  const oldMode = process.env.NODE_ENV
  const oldUri = process.env.MONGODB_URI
  process.env.NODE_ENV = 'development'
  delete process.env.MONGODB_URI
  try {
    await assert.rejects(connectDatabase(), /MONGODB_URI is required/)
  } finally {
    if (oldMode === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = oldMode
    if (oldUri === undefined) delete process.env.MONGODB_URI
    else process.env.MONGODB_URI = oldUri
  }
})

test('Mongoose workspace schema accepts valid workspace records and rejects invalid types', async () => {
  const valid = new WorkspaceModel({
    id: 'workspace-1', title: 'CE-2 demo', type: 'doc', ownerId: 'owner-1', ownerUserId: 'owner-1',
    permission: 'editor', createdAt: Date.now(), updatedAt: Date.now(),
  })
  await assert.doesNotReject(valid.validate())

  const invalid = new WorkspaceModel({
    id: 'workspace-2', title: 'Invalid type', type: 'calendar', ownerId: 'owner-1', ownerUserId: 'owner-1',
    permission: 'editor', createdAt: Date.now(), updatedAt: Date.now(),
  })
  await assert.rejects(invalid.validate())
})

test('sign-in returns a session and protected workspace routes reject guests', async () => {
  const guestResponse = await fetch(`${HTTP}/api/docs`)
  assert.equal(guestResponse.status, 401)

  const login = await fetch(`${HTTP}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'testuser', password: 'test-password-123' }),
  })
  assert.equal(login.status, 200)
  const result = await login.json()
  assert.ok(result.token)
  assert.equal(result.user.username, 'testuser')
})

test('workspace REST endpoints create, rename, list, and delete a workspace', async () => {
  const { id, accessToken } = await api('/api/docs', { method: 'POST', body: JSON.stringify({ title: 'Before rename' }) })
  const renamed = await api(`/api/docs/${id}`, { method: 'PATCH', body: JSON.stringify({ title: 'After rename' }) }, accessToken)
  assert.equal(renamed.title, 'After rename')

  const listed = await api('/api/docs')
  assert.ok(listed.some((doc) => doc.id === id && doc.title === 'After rename'))
  const summary = await api('/api/docs/stats')
  assert.ok(summary.some((item) => item.type === 'doc' && item.count >= 1))

  const deleted = await api(`/api/docs/${id}`, { method: 'DELETE' }, accessToken)
  assert.equal(deleted.ok, true)
  const afterDelete = await api('/api/docs')
  assert.ok(!afterDelete.some((doc) => doc.id === id))
})

test('rejects sockets for unknown workspaces', async () => {
  const ws = new WebSocket(`${WS}/doesnotexist`)
  const result = await new Promise((resolve) => {
    ws.on('open', () => resolve('open'))
    ws.on('error', () => resolve('error'))
    ws.on('unexpected-response', () => resolve('rejected'))
  })
  assert.notEqual(result, 'open')
})

test('two clients converge, including concurrent offline edits (CRDT merge)', async () => {
  const { id, accessToken } = await api('/api/docs', { method: 'POST', body: JSON.stringify({ title: 'T' }) })
  const a = client(id, accessToken)
  const b = client(id, accessToken)
  await until(() => a.provider.synced && b.provider.synced)

  // live propagation
  a.text.insert(0, 'hello ')
  await until(() => b.text.toString() === 'hello ')

  // B goes offline; both edit the SAME position concurrently
  b.provider.disconnect()
  a.text.insert(a.text.length, 'from-A')
  b.text.insert(b.text.length, 'from-B')
  assert.notEqual(a.text.toString(), b.text.toString()) // diverged while partitioned

  b.provider.connect()
  await until(() => a.text.toString() === b.text.toString())
  const merged = a.text.toString()
  assert.ok(merged.includes('from-A') && merged.includes('from-B'), `lost an edit: ${merged}`)

  // presence travels too
  a.provider.awareness.setLocalStateField('user', { name: 'Asha' })
  await until(() => [...b.provider.awareness.getStates().values()].some((s) => s.user?.name === 'Asha'))

  a.provider.destroy()
  b.provider.destroy()
})

test('version snapshots capture state and can be restored; state persists across server memory eviction', async () => {
  const { id, accessToken } = await api('/api/docs', { method: 'POST', body: JSON.stringify({ title: 'V' }) })
  const a = client(id, accessToken)
  await until(() => a.provider.synced)
  a.text.insert(0, 'version one')
  await sleep(200)

  const meta = await api(`/api/docs/${id}/versions`, { method: 'POST', body: JSON.stringify({ label: 'v1', author: 'tester' }) }, accessToken)
  assert.equal(meta.label, 'v1')

  a.text.delete(0, a.text.length)
  a.text.insert(0, 'changed later')
  await sleep(200)

  const list = await api(`/api/docs/${id}/versions`, {}, accessToken)
  assert.equal(list.length, 1)
  assert.equal(list[0].update, undefined) // list endpoint must not ship the payload

  const full = await api(`/api/docs/${id}/versions/${meta.id}`, {}, accessToken)
  const snap = new Y.Doc()
  Y.applyUpdate(snap, new Uint8Array(Buffer.from(full.update, 'base64')))
  assert.equal(snap.getText('t').toString(), 'version one')

  // last client leaves -> server flushes to disk and evicts; a new client must still get the data
  a.provider.destroy()
  await sleep(300)
  const c = client(id, accessToken)
  await until(() => c.provider.synced)
  assert.equal(c.text.toString(), 'changed later')
  c.provider.destroy()
})

test('workspace roles protect file uploads while invited viewers can download', async () => {
  const { id, accessToken } = await api('/api/docs', { method: 'POST', body: JSON.stringify({ title: 'Files' }) })
  const upload = await fetch(`${HTTP}/api/docs/${id}/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${sessionToken}`,
      'x-workspace-access': accessToken,
      'content-type': 'text/plain',
      'x-file-name': encodeURIComponent('evaluation-notes.txt'),
    },
    body: 'A small attachment for the CE-2 demo.',
  })
  assert.equal(upload.status, 201)
  const attachment = await upload.json()
  assert.equal(attachment.filename, 'evaluation-notes.txt')

  const invite = await api(`/api/docs/${id}/invites`, { method: 'POST', body: JSON.stringify({ role: 'viewer' }) }, accessToken)
  const blocked = await fetch(`${HTTP}/api/docs/${id}/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${sessionToken}`,
      'x-workspace-access': invite.accessToken,
      'content-type': 'text/plain',
      'x-file-name': 'blocked.txt',
    },
    body: 'Viewer should not upload.',
  })
  assert.equal(blocked.status, 403)

  const download = await fetch(`${HTTP}/api/docs/${id}/attachments/${attachment.id}`, {
    headers: { authorization: `Bearer ${sessionToken}`, 'x-workspace-access': invite.accessToken },
  })
  assert.equal(download.status, 200)
  assert.equal(await download.text(), 'A small attachment for the CE-2 demo.')
})
