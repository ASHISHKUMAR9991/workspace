import '../load-env.js'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { User, Workspace, closeDatabase, connectDatabase } from '../db.js'
import * as authStore from '../auth-store.js'
import * as store from '../store.js'

let userId
let workspaceId

try {
  const connected = await connectDatabase()
  if (!connected) throw new Error('MONGODB_URI is blank.')
  assert.equal(store.getStorageMode(), 'mongodb')

  const username = `atlas_${Date.now().toString(36)}`
  const password = `Atlas-check-${Date.now().toString(36)}!`
  const user = await authStore.registerUser({ username, name: 'Atlas smoke test', password })
  userId = user.id
  assert.equal((await authStore.authenticateUser({ username, password })).id, user.id)
  assert.equal((await authStore.findUser(user.id)).username, username)

  const workspace = await store.createDoc('Atlas smoke check', { ownerId: user.id })
  workspaceId = workspace.id
  const loadedWorkspace = await store.getDoc(workspaceId)
  assert.equal(loadedWorkspace.title, 'Atlas smoke check')
  assert.equal(loadedWorkspace.owner.username, username)
  assert.deepEqual(await store.summarizeDocs(user.id), [{ type: 'doc', count: 1 }])

  const updatedAt = loadedWorkspace.updatedAt
  await new Promise((resolve) => setTimeout(resolve, 2))
  await Workspace.findOneAndUpdate({ id: workspaceId }, { $set: { title: 'Atlas smoke renamed' } }, { new: true })
  const renamedWorkspace = await store.getDoc(workspaceId)
  assert.equal(renamedWorkspace.title, 'Atlas smoke renamed')
  assert.ok(renamedWorkspace.updatedAt >= updatedAt)

  const comment = await store.addComment(workspaceId, { author: user.name, color: user.color, text: 'Atlas comment check' })
  assert.equal((await store.listComments(workspaceId)).length, 1)
  assert.equal((await store.setCommentResolved(workspaceId, comment.id, true)).resolved, true)

  const bytes = Buffer.from('Atlas attachment check')
  const attachment = await store.addAttachment(workspaceId, 'atlas-check.txt', 'text/plain', bytes)
  assert.deepEqual((await store.getAttachment(workspaceId, attachment.id)).bytes, bytes)
  assert.equal((await store.listAttachments(workspaceId)).length, 1)

  const ydoc = new Y.Doc()
  ydoc.getText('smoke').insert(0, 'Atlas Yjs state')
  const update = Y.encodeStateAsUpdate(ydoc)
  ydoc.destroy()
  await store.saveState(workspaceId, update)
  assert.deepEqual(await store.loadState(workspaceId), update)

  const version = await store.saveVersion(workspaceId, { label: 'Atlas smoke', author: user.name }, update)
  assert.equal((await store.getVersion(workspaceId, version.id)).label, 'Atlas smoke')
  assert.equal((await store.listVersions(workspaceId)).length, 1)

  console.log('Atlas smoke check passed: accounts, Mongoose populate/aggregation/middleware, comments, attachment, Yjs state, and version history.')
} catch (error) {
  const safeMessage = String(error?.message || error).replace(process.env.MONGODB_URI || '\0', '[Atlas URI hidden]')
  console.error(`Atlas smoke check failed (${error?.name || 'Error'}): ${safeMessage}`)
  process.exitCode = 1
} finally {
  if (workspaceId) {
    try { await store.deleteDoc(workspaceId) } catch { /* keep the original check result */ }
  }
  if (userId) {
    try { await User.deleteOne({ id: userId }) } catch { /* keep the original check result */ }
  }
  try { await closeDatabase() } catch { /* process is already ending */ }
}
