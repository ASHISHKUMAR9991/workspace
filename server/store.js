// MongoDB Atlas is required at runtime. File writes below serve only the isolated
// integration-test server, which runs with NODE_ENV=test and a temporary DATA_DIR.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Attachment, Comment, Version, Workspace, WorkspaceState, isMongoConnected } from './db.js'

export function getStorageMode() {
  if (isMongoConnected()) return 'mongodb'
  return process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT ? 'test-files' : 'not-connected'
}

function plain(document) {
  if (!document) return null
  const value = document.toObject ? document.toObject() : document
  delete value._id
  delete value.__v
  return value
}

function binaryBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value && Number.isInteger(value.position) && value.buffer) {
    return Buffer.from(value.buffer).subarray(0, value.position)
  }
  return Buffer.from(value)
}

const DATA_DIR = path.resolve(process.env.DATA_DIR || './data')
const STATES = path.join(DATA_DIR, 'states')
const VERSIONS = path.join(DATA_DIR, 'versions')
const DOCS_FILE = path.join(DATA_DIR, 'docs.json')
const COMMENTS = path.join(DATA_DIR, 'comments')
const UPLOADS = path.join(DATA_DIR, 'uploads')

function writeTestFile(filename, contents, options) {
  if (process.env.NODE_ENV !== 'test') throw new Error('MongoDB Atlas must be connected before using Tandem storage.')
  fs.mkdirSync(path.dirname(filename), { recursive: true })
  fs.writeFileSync(filename, contents, options)
}

const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

// IDs end up in file paths, so never accept anything but a strict whitelist.
export function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id)
}

const newId = () => crypto.randomBytes(6).toString('hex')

function readDocs() {
  try {
    return JSON.parse(fs.readFileSync(DOCS_FILE, 'utf8'))
  } catch {
    return []
  }
}

function writeDocs(docs) {
  writeTestFile(DOCS_FILE, JSON.stringify(docs, null, 2))
}

// ---- workspaces ----------------------------------------------------------

export async function listDocs() {
  if (isMongoConnected()) return (await Workspace.find({}).sort({ createdAt: -1 }).lean()).map(plain)
  return readDocs().sort((a, b) => b.createdAt - a.createdAt)
}

export async function getDoc(id) {
  if (isMongoConnected()) {
    const doc = await Workspace.findByPublicId(id)
      .populate({ path: 'owner', select: 'id username name color -_id' })
      .lean({ virtuals: true })
    return plain(doc)
  }
  return readDocs().find((d) => d.id === id) || null
}

export async function summarizeDocs(ownerUserId) {
  if (isMongoConnected()) {
    return Workspace.aggregate([
      { $match: { ownerUserId } },
      { $group: { _id: '$type', count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
      { $project: { _id: 0, type: '$_id', count: 1 } },
    ])
  }
  const counts = new Map()
  readDocs().filter((doc) => doc.ownerUserId === ownerUserId).forEach((doc) => {
    const type = doc.type || 'doc'
    counts.set(type, (counts.get(type) || 0) + 1)
  })
  return [...counts].map(([type, count]) => ({ type, count })).sort((a, b) => a.type.localeCompare(b.type))
}

export async function createDoc(title, opts = {}) {
  const permission = String(opts.permission || 'editor')
  const type = String(opts.type || 'doc')
  const doc = {
    id: newId(),
    title: String(title || 'Untitled workspace').slice(0, 120),
    type,
    ownerId: String(opts.ownerId || 'owner'),
    ownerUserId: String(opts.ownerId || 'owner'),
    permission,
    permissions: [{ userId: String(opts.ownerId || 'owner'), role: 'owner' }, { userId: 'guest', role: permission }],
    accessClaimed: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  if (isMongoConnected()) return plain(await Workspace.create(doc))
  const docs = readDocs()
  docs.push(doc)
  writeDocs(docs)
  return doc
}

// Existing local workspaces predate access links. The first local browser to open one
// claims its owner capability; subsequent access must use a signed invite token.
export async function claimLegacyDoc(id, userId) {
  if (isMongoConnected()) {
    const claimed = await Workspace.findOneAndUpdate(
      { id, $or: [{ ownerUserId: { $exists: false } }, { ownerUserId: '' }] },
      { $set: { accessClaimed: true, ownerId: userId, ownerUserId: userId } },
      { new: true }
    )
    return plain(claimed)
  }
  const docs = readDocs()
  const doc = docs.find((d) => d.id === id)
  if (!doc || doc.ownerUserId) return null
  doc.accessClaimed = true
  doc.ownerId = userId
  doc.ownerUserId = userId
  writeDocs(docs)
  return doc
}

function commentsFile(id) {
  return path.join(COMMENTS, `${id}.json`)
}

export async function listComments(id) {
  if (isMongoConnected()) return (await Comment.find({ workspaceId: id }).sort({ ts: 1 }).lean()).map(plain)
  try {
    return JSON.parse(fs.readFileSync(commentsFile(id), 'utf8'))
  } catch {
    return []
  }
}

export async function importLegacyComments(id, legacyComments) {
  if ((await listComments(id)).length || !legacyComments.length) return
  const comments = legacyComments.map((item) => ({
    id: String(item.id || newId()),
    author: String(item.author || 'Anonymous').slice(0, 60),
    color: String(item.color || '#3b5bdb').slice(0, 32),
    text: String(item.text || '').slice(0, 4000),
    quote: String(item.quote || '').slice(0, 160),
    ts: Number(item.ts) || Date.now(),
    resolved: Boolean(item.resolved),
  }))
  if (isMongoConnected()) {
    await Comment.insertMany(comments.map((item) => ({ ...item, workspaceId: id })), { ordered: false })
    return
  }
  writeTestFile(commentsFile(id), JSON.stringify(comments, null, 2))
}

export async function addComment(id, { author, color, text, quote }) {
  const comment = {
    id: newId(),
    author: String(author || 'Anonymous').slice(0, 60),
    color: String(color || '#3b5bdb').slice(0, 32),
    text: String(text || '').trim().slice(0, 4000),
    quote: String(quote || '').slice(0, 160),
    ts: Date.now(),
    resolved: false,
  }
  if (isMongoConnected()) return plain(await Comment.create({ ...comment, workspaceId: id }))
  const comments = await listComments(id)
  comments.push(comment)
  writeTestFile(commentsFile(id), JSON.stringify(comments, null, 2))
  return comment
}

export async function setCommentResolved(id, commentId, resolved) {
  if (isMongoConnected()) {
    const updated = await Comment.findOneAndUpdate(
      { workspaceId: id, id: commentId },
      { $set: { resolved: Boolean(resolved) } },
      { new: true }
    )
    return plain(updated)
  }
  const comments = await listComments(id)
  const comment = comments.find((item) => item.id === commentId)
  if (!comment) return null
  comment.resolved = Boolean(resolved)
  writeTestFile(commentsFile(id), JSON.stringify(comments, null, 2))
  return comment
}

export async function renameDoc(id, title, opts = {}) {
  if (isMongoConnected()) {
    const update = { title: String(title || 'Untitled workspace').slice(0, 120), updatedAt: Date.now() }
    if (opts.type) update.type = String(opts.type)
    if (opts.permission) {
      update.permission = String(opts.permission)
      const doc = await Workspace.findOne({ id }).lean()
      if (!doc) return null
      update.permissions = [{ userId: doc.ownerId || 'owner', role: 'owner' }, { userId: 'guest', role: update.permission }]
    }
    return plain(await Workspace.findOneAndUpdate({ id }, { $set: update }, { new: true, runValidators: true }))
  }
  const docs = readDocs()
  const doc = docs.find((d) => d.id === id)
  if (!doc) return null
  doc.title = String(title || 'Untitled workspace').slice(0, 120)
  if (opts.type) doc.type = String(opts.type)
  if (opts.permission) {
    doc.permission = String(opts.permission)
    doc.permissions = [{ userId: doc.ownerId || 'owner', role: 'owner' }, { userId: 'guest', role: doc.permission }]
  }
  doc.updatedAt = Date.now()
  writeDocs(docs)
  return doc
}

export async function deleteDoc(id) {
  if (!isValidId(id)) return false
  if (isMongoConnected()) {
    const deleted = await Workspace.findOneAndDelete({ id })
    if (!deleted) return false
    await Promise.all([
      WorkspaceState.deleteOne({ workspaceId: id }),
      Comment.deleteMany({ workspaceId: id }),
      Attachment.deleteMany({ workspaceId: id }),
      Version.deleteMany({ workspaceId: id }),
    ])
    return true
  }
  const docs = readDocs()
  const remaining = docs.filter((doc) => doc.id !== id)
  if (remaining.length === docs.length) return false
  writeDocs(remaining)
  fs.rmSync(path.join(STATES, `${id}.ydoc`), { force: true })
  fs.rmSync(path.join(STATES, `${id}.ydoc.tmp`), { force: true })
  fs.rmSync(path.join(VERSIONS, id), { recursive: true, force: true })
  fs.rmSync(commentsFile(id), { force: true })
  fs.rmSync(path.join(UPLOADS, id), { recursive: true, force: true })
  return true
}

// Attachments are stored per workspace with metadata kept beside their file.
export async function addAttachment(workspaceId, filename, mimeType, bytes) {
  const id = crypto.randomBytes(8).toString('hex')
  const safeName = path.basename(String(filename || 'attachment')).replace(/[\\/:\0-\x1f]/g, '_').slice(0, 120) || 'attachment'
  const metadata = { id, filename: safeName, mimeType: String(mimeType || 'application/octet-stream').slice(0, 120), size: bytes.length, createdAt: Date.now() }
  if (isMongoConnected()) {
    await Attachment.create({ ...metadata, workspaceId, bytes: Buffer.from(bytes) })
    return metadata
  }
  const dir = path.join(UPLOADS, workspaceId)
  fs.mkdirSync(dir, { recursive: true })
  writeTestFile(path.join(dir, id), bytes)
  writeTestFile(path.join(dir, `${id}.json`), JSON.stringify(metadata))
  return metadata
}

export async function listAttachments(workspaceId) {
  if (isMongoConnected()) {
    return Attachment.find({ workspaceId }).select('id filename mimeType size createdAt -_id').sort({ createdAt: -1 }).lean()
  }
  const dir = path.join(UPLOADS, workspaceId)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) } catch { return null }
  }).filter(Boolean).sort((a, b) => b.createdAt - a.createdAt)
}

export async function getAttachment(workspaceId, id) {
  if (!/^[a-f0-9]{16}$/.test(id)) return null
  if (isMongoConnected()) {
    const attachment = await Attachment.findOne({ workspaceId, id }).lean()
    if (!attachment) return null
    const { bytes, _id, __v, workspaceId: _workspaceId, ...metadata } = attachment
    return { metadata, bytes: binaryBuffer(bytes) }
  }
  const dir = path.join(UPLOADS, workspaceId)
  try {
    const metadata = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'))
    return { metadata, bytes: fs.readFileSync(path.join(dir, id)) }
  } catch { return null }
}

// ---- Yjs state -----------------------------------------------------------

export async function loadState(id) {
  if (!isValidId(id)) return null
  if (isMongoConnected()) {
    const state = await WorkspaceState.findOne({ workspaceId: id }).select('update -_id').lean()
    return state ? new Uint8Array(binaryBuffer(state.update)) : null
  }
  try {
    return new Uint8Array(fs.readFileSync(path.join(STATES, `${id}.ydoc`)))
  } catch {
    return null
  }
}

export async function saveState(id, update) {
  if (!isValidId(id)) return
  if (isMongoConnected()) {
    await WorkspaceState.findOneAndUpdate(
      { workspaceId: id },
      { $set: { update: Buffer.from(update), updatedAt: Date.now() } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    )
    return
  }
  const file = path.join(STATES, `${id}.ydoc`)
  const tmp = `${file}.tmp`
  writeTestFile(tmp, Buffer.from(update))
  fs.renameSync(tmp, file)
}

// ---- version history -----------------------------------------------------

export async function listVersions(id) {
  if (!isValidId(id)) return []
  if (isMongoConnected()) return Version.find({ workspaceId: id }).select('id workspaceId label author ts -_id').sort({ ts: -1 }).lean()
  const dir = path.join(VERSIONS, id)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const { update, ...meta } = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
      return meta
    })
    .sort((a, b) => b.ts - a.ts)
}

export async function saveVersion(id, { label, author }, update) {
  const version = {
    id: newId(),
    workspaceId: id,
    label: String(label || 'Snapshot').slice(0, 120),
    author: String(author || 'Anonymous').slice(0, 60),
    ts: Date.now(),
    update: Buffer.from(update).toString('base64'),
  }
  if (isMongoConnected()) {
    await Version.create(version)
    const { update: _omit, ...meta } = version
    return meta
  }
  const dir = path.join(VERSIONS, id)
  writeTestFile(path.join(dir, `${version.id}.json`), JSON.stringify(version))
  const { update: _omit, ...meta } = version
  return meta
}

export async function getVersion(id, vid) {
  if (!isValidId(id) || !isValidId(vid)) return null
  if (isMongoConnected()) return Version.findOne({ workspaceId: id, id: vid }).select('-_id').lean()
  try {
    return JSON.parse(fs.readFileSync(path.join(VERSIONS, id, `${vid}.json`), 'utf8'))
  } catch {
    return null
  }
}
