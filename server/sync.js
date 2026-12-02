// Yjs sync protocol over WebSocket (compatible with y-websocket's client provider).
//
// Message framing (lib0 varints):
//   [0, ...sync message]       -> document sync (step1 / step2 / update)
//   [1, ...awareness update]   -> presence: cursors, user names, colours
//
// The server is just another Yjs peer: it keeps an in-memory Y.Doc per workspace,
// merges every client's updates into it (CRDT merge — no last-write-wins) and
// relays them to everyone else.
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'

const MESSAGE_SYNC = 0
const MESSAGE_AWARENESS = 1
const WS_OPEN = 1
const PING_MS = 30_000

export class SharedDoc extends Y.Doc {
  /**
   * @param {string} name  workspace id
   * @param {{onUpdate?: Function, onEmpty?: Function}} hooks
   */
  constructor(name, hooks = {}) {
    super({ gc: true })
    this.name = name
    this.hooks = hooks
    /** @type {Map<import('ws').WebSocket, Set<number>>} socket -> awareness client ids it owns */
    this.conns = new Map()
    this.awareness = new awarenessProtocol.Awareness(this)
    this.awareness.setLocalState(null) // the server itself has no presence

    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      const changed = added.concat(updated, removed)
      // remember which awareness ids belong to which socket so we can clean up on disconnect
      if (origin !== null && this.conns.has(origin)) {
        const ids = this.conns.get(origin)
        added.forEach((id) => ids.add(id))
        removed.forEach((id) => ids.delete(id))
      }
      const bytes = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, MESSAGE_AWARENESS)
      encoding.writeVarUint8Array(enc, bytes)
      const msg = encoding.toUint8Array(enc)
      this.conns.forEach((_, conn) => send(this, conn, msg))
    })

    this.on('update', (update, origin) => {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, MESSAGE_SYNC)
      syncProtocol.writeUpdate(enc, update)
      const msg = encoding.toUint8Array(enc)
      this.conns.forEach((_, conn) => send(this, conn, msg))
      this.hooks.onUpdate?.(this, update, origin)
    })
  }
}

function send(doc, conn, message) {
  if (conn.readyState !== WS_OPEN) {
    closeConn(doc, conn)
    return
  }
  try {
    conn.send(message, (err) => err && closeConn(doc, conn))
  } catch {
    closeConn(doc, conn)
  }
}

function closeConn(doc, conn) {
  if (doc.conns.has(conn)) {
    const ids = doc.conns.get(conn)
    doc.conns.delete(conn)
    // remove this user's cursor/presence for everybody else
    awarenessProtocol.removeAwarenessStates(doc.awareness, Array.from(ids), null)
    if (doc.conns.size === 0) doc.hooks.onEmpty?.(doc)
  }
  try {
    conn.close()
  } catch {
    /* already closed */
  }
}

/** Wire one WebSocket to one shared doc. */
export function setupConnection(conn, doc, role = 'editor') {
  conn.binaryType = 'arraybuffer'
  doc.conns.set(conn, new Set())

  conn.on('message', (data) => {
    try {
      const decoder = decoding.createDecoder(new Uint8Array(data))
      const type = decoding.readVarUint(decoder)
      if (type === MESSAGE_SYNC) {
        const syncType = decoding.readVarUint(decoder)
        const readOnly = role === 'viewer' || role === 'commenter'
        // Read-only peers may request the current state, but cannot send document updates.
        if (readOnly && syncType !== syncProtocol.messageYjsSyncStep1) return
        const syncDecoder = decoding.createDecoder(new Uint8Array(data))
        decoding.readVarUint(syncDecoder)
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, MESSAGE_SYNC)
        // applies the client's step1/step2/update; may write a reply (step2) into encoder
        syncProtocol.readSyncMessage(syncDecoder, encoder, doc, conn)
        if (encoding.length(encoder) > 1) send(doc, conn, encoding.toUint8Array(encoder))
      } else if (type === MESSAGE_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(doc.awareness, decoding.readVarUint8Array(decoder), conn)
      }
    } catch (err) {
      console.error(`[sync:${doc.name}] bad message:`, err.message)
    }
  })

  // heartbeat: drop half-open sockets so presence never shows ghost users
  let alive = true
  const ping = setInterval(() => {
    if (!alive) return closeConn(doc, conn)
    alive = false
    try {
      conn.ping()
    } catch {
      closeConn(doc, conn)
    }
  }, PING_MS)
  conn.on('pong', () => (alive = true))
  conn.on('close', () => {
    clearInterval(ping)
    closeConn(doc, conn)
  })

  // kick off the handshake: send our state vector (step1) so the client replies with what we miss
  {
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MESSAGE_SYNC)
    syncProtocol.writeSyncStep1(enc, doc)
    send(doc, conn, encoding.toUint8Array(enc))

    const states = doc.awareness.getStates()
    if (states.size > 0) {
      const aenc = encoding.createEncoder()
      encoding.writeVarUint(aenc, MESSAGE_AWARENESS)
      encoding.writeVarUint8Array(
        aenc,
        awarenessProtocol.encodeAwarenessUpdate(doc.awareness, Array.from(states.keys()))
      )
      send(doc, conn, encoding.toUint8Array(aenc))
    }
  }
}

export { Y, awarenessProtocol }
