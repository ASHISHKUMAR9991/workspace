import './load-env.js'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Attachment, closeDatabase, Comment, connectDatabase, User, Version, Workspace, WorkspaceState } from './db.js'

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(SERVER_DIR, 'data'))

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

async function copyCollection(model, rows, key) {
  if (!rows.length) return 0
  const keys = Array.isArray(key) ? key : [key]
  const operations = rows.map((row) => ({
    updateOne: {
      filter: Object.fromEntries(keys.map((field) => [field, row[field]])),
      update: { $setOnInsert: row },
      upsert: true,
    },
  }))
  await model.bulkWrite(operations, { ordered: false })
  return rows.length
}

if (!process.env.MONGODB_URI) throw new Error('Set MONGODB_URI in the project .env file before migrating.')

try {
  await connectDatabase()
  const users = readJson(path.join(DATA_DIR, 'users.json'), [])
  const workspaces = readJson(path.join(DATA_DIR, 'docs.json'), [])
  const counts = { users: await copyCollection(User, users, 'id'), workspaces: await copyCollection(Workspace, workspaces, 'id') }

  const commentRows = []
  const commentsDir = path.join(DATA_DIR, 'comments')
  if (fs.existsSync(commentsDir)) {
    for (const filename of fs.readdirSync(commentsDir).filter((name) => name.endsWith('.json'))) {
      const workspaceId = path.basename(filename, '.json')
      for (const item of readJson(path.join(commentsDir, filename), [])) commentRows.push({ ...item, workspaceId })
    }
  }
  counts.comments = await copyCollection(Comment, commentRows, ['workspaceId', 'id'])

  const stateRows = []
  const statesDir = path.join(DATA_DIR, 'states')
  if (fs.existsSync(statesDir)) {
    for (const filename of fs.readdirSync(statesDir).filter((name) => name.endsWith('.ydoc'))) {
      stateRows.push({ workspaceId: path.basename(filename, '.ydoc'), update: fs.readFileSync(path.join(statesDir, filename)), updatedAt: Date.now() })
    }
  }
  counts.states = await copyCollection(WorkspaceState, stateRows, 'workspaceId')

  const versionRows = []
  const versionsDir = path.join(DATA_DIR, 'versions')
  if (fs.existsSync(versionsDir)) {
    for (const workspaceId of fs.readdirSync(versionsDir)) {
      const dir = path.join(versionsDir, workspaceId)
      if (!fs.statSync(dir).isDirectory()) continue
      for (const filename of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
        const version = readJson(path.join(dir, filename), null)
        if (version) versionRows.push({ ...version, workspaceId })
      }
    }
  }
  counts.versions = await copyCollection(Version, versionRows, ['workspaceId', 'id'])

  const attachmentRows = []
  const uploadsDir = path.join(DATA_DIR, 'uploads')
  if (fs.existsSync(uploadsDir)) {
    for (const workspaceId of fs.readdirSync(uploadsDir)) {
      const dir = path.join(uploadsDir, workspaceId)
      if (!fs.statSync(dir).isDirectory()) continue
      for (const filename of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
        const metadata = readJson(path.join(dir, filename), null)
        if (!metadata) continue
        const bytesPath = path.join(dir, metadata.id)
        if (!fs.existsSync(bytesPath)) continue
        attachmentRows.push({ ...metadata, workspaceId, bytes: fs.readFileSync(bytesPath) })
      }
    }
  }
  counts.attachments = await copyCollection(Attachment, attachmentRows, ['workspaceId', 'id'])

  console.log('Local data copied to MongoDB (existing MongoDB records were kept):')
  for (const [name, count] of Object.entries(counts)) console.log(`  ${name}: ${count}`)
  console.log(`Source files are still in ${DATA_DIR}; remove them only after checking the Atlas data.`)
} finally {
  await closeDatabase()
}
