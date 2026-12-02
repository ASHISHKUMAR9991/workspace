import { useEffect, useRef, useState } from 'react'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { IndexeddbPersistence } from 'y-indexeddb'
import { api, getAccessToken, getSessionToken, getTokenRole, WS_URL } from '../api'
import { initials } from '../identity'
import Editor from './Editor'
import Whiteboard from './Whiteboard'
import Comments from './Comments'
import History from './History'

export default function Workspace({ doc, user, onRename, onDelete, view: routedView, onViewChange }) {
  const [session, setSession] = useState(null)
  const [status, setStatus] = useState('connecting') // connecting | connected | disconnected
  const [offline, setOffline] = useState(false) // user chose to go offline (demo of local-first editing)
  const [people, setPeople] = useState([])
  const [view, setView] = useState(routedView || (doc.type === 'board' ? 'board' : 'doc')) // doc | board
  const [rail, setRail] = useState('comments') // comments | history
  const [shareRole, setShareRole] = useState('editor')
  const [title, setTitle] = useState(doc.title)
  const [editingTitle, setEditingTitle] = useState(false)
  const [inviteFeedback, setInviteFeedback] = useState('')
  const [attachments, setAttachments] = useState([])
  const [attachmentMessage, setAttachmentMessage] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const fileInputRef = useRef(null)
  const editorRef = useRef(null)
  const titleInputRef = useRef(null)
  const cancelTitleCommit = useRef(false)
  const accessRole = getTokenRole(getAccessToken(doc.id)) || 'viewer'
  const canEdit = accessRole === 'editor' || accessRole === 'owner'

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus()
      titleInputRef.current?.select()
    }
  }, [editingTitle])

  useEffect(() => { setView(routedView || 'doc') }, [routedView])

  function changeView(nextView) {
    setView(nextView)
    onViewChange?.(nextView)
  }

  // One Y.Doc per workspace holds shared text and drawing state.
  //  - IndexeddbPersistence : keeps a copy in the browser, so edits survive reloads and offline periods
  //  - WebsocketProvider    : syncs with the Node server and shares presence (awareness)
  useEffect(() => {
    const ydoc = new Y.Doc()
    const idb = new IndexeddbPersistence(`tandem-${doc.id}`, ydoc)
    const provider = new WebsocketProvider(WS_URL, doc.id, ydoc, {
      params: { token: getAccessToken(doc.id) || '', session: getSessionToken() || '' },
    })
    provider.awareness.setLocalStateField('user', { name: user.name, color: user.color })

    const onStatus = ({ status }) => setStatus(status)
    const onAwareness = () => {
      const list = []
      provider.awareness.getStates().forEach((state, clientId) => {
        if (state.user) list.push({ clientId, ...state.user, me: clientId === ydoc.clientID })
      })
      setPeople(list)
    }
    provider.on('status', onStatus)
    provider.awareness.on('change', onAwareness)
    onAwareness()

    setSession({ ydoc, provider })
    return () => {
      provider.awareness.off('change', onAwareness)
      provider.destroy()
      idb.destroy()
      ydoc.destroy()
      setSession(null)
    }
  }, [doc.id, user.name, user.color])

  useEffect(() => {
    api.listAttachments(doc.id).then(setAttachments).catch(() => setAttachmentMessage('Attachments could not be loaded.'))
  }, [doc.id])

  async function uploadAttachment(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > 5 * 1024 * 1024) { setAttachmentMessage('Choose a file smaller than 5 MB.'); return }
    setUploading(true); setUploadProgress(0); setAttachmentMessage('')
    try {
      const item = await api.uploadAttachment(doc.id, file, setUploadProgress)
      setAttachments((current) => [item, ...current])
      setAttachmentMessage('File uploaded.')
    } catch (error) { setAttachmentMessage(error.message || 'Upload failed.') }
    finally { setUploading(false) }
  }

  async function downloadAttachment(item) {
    try {
      const blob = await api.downloadAttachment(doc.id, item.id)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a'); link.href = url; link.download = item.filename; link.click()
      URL.revokeObjectURL(url)
    } catch (error) { setAttachmentMessage(error.message) }
  }

  function toggleOffline() {
    if (!session) return
    if (offline) session.provider.connect()
    else session.provider.disconnect()
    setOffline(!offline)
  }

  async function buildInviteUrl() {
    const { accessToken } = await api.createInvite(doc.id, shareRole)
    const url = new URL(location.href)
    url.searchParams.set('access', accessToken)
    url.searchParams.delete('role')
    url.searchParams.set('workspace', doc.id)
    url.searchParams.set('type', view)
    return url.toString()
  }

  async function copyInvite() {
    let inviteUrl
    try {
      inviteUrl = await buildInviteUrl()
    } catch {
      window.alert('Only the workspace owner can create invite links.')
      return
    }
    try {
      await navigator.clipboard.writeText(inviteUrl)
      setInviteFeedback('Invite link copied')
    } catch {
      window.prompt('Copy this link to invite someone:', inviteUrl)
      setInviteFeedback('Invite link ready')
    }
    window.setTimeout(() => setInviteFeedback(''), 2400)
  }

  async function deleteWorkspace() {
    if (!window.confirm(`Delete "${doc.title}" and its saved content, comments, and versions? This cannot be undone.`)) return
    try {
      await onDelete()
    } catch (error) {
      window.alert(error.message || 'Could not delete this workspace.')
    }
  }

  function commitTitle() {
    if (cancelTitleCommit.current) {
      cancelTitleCommit.current = false
      return
    }
    const t = title.trim() || 'Untitled workspace'
    setTitle(t)
    setEditingTitle(false)
    if (t !== doc.title) {
      Promise.resolve(onRename(t)).catch((error) => {
        setTitle(doc.title)
        window.alert(error.message || 'Could not rename this workspace.')
      })
    }
  }

  function cancelTitleEdit() {
    cancelTitleCommit.current = true
    setTitle(doc.title)
    setEditingTitle(false)
    window.setTimeout(() => { cancelTitleCommit.current = false }, 0)
  }

  if (!session) return <div className="notice">Opening workspace…</div>

  const statusLabel = offline
    ? 'Offline'
    : status === 'connected'
      ? 'Live'
      : status === 'connecting'
        ? 'Connecting'
        : 'Reconnecting'
  const statusKind = offline || status !== 'connected' ? 'warn' : 'ok'

  return (
    <div className="workspace">
      <header className="topbar">
        <div className="title-area">
          {editingTitle ? (
            <input
              ref={titleInputRef}
              className="title-input"
              value={title}
              aria-label="Workspace title"
              onChange={(e) => setTitle(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
                if (e.key === 'Escape') cancelTitleEdit()
              }}
            />
          ) : (
            <button className="workspace-title-button" onClick={() => canEdit && setEditingTitle(true)} disabled={!canEdit} title={canEdit ? 'Click to rename workspace' : 'Workspace title'}>
              <span>{title}</span>
            </button>
          )}
          {canEdit && !editingTitle && (
            <button className="rename-button" onClick={() => setEditingTitle(true)} title="Rename workspace" aria-label="Rename workspace">
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m10.9 2.6 2.5 2.5M3 13l2.7-.5 7.5-7.5a1.8 1.8 0 0 0-2.5-2.5l-7.5 7.5L3 13Z" /></svg>
            </button>
          )}
        </div>
        <span className={`status ${statusKind}`} aria-live="polite" title={offline ? 'Edits are saved on this device and will sync when you reconnect.' : status === 'connected' ? 'Changes are syncing live with this workspace.' : 'Connecting to the shared workspace.'}>{statusLabel}</span>
        <div className="spacer" />
        {accessRole === 'owner' ? (
          <label className="role-picker" aria-label="Invite access role">
            <span>Invite as</span>
            <select value={shareRole} onChange={(e) => setShareRole(e.target.value)}>
              <option value="viewer">Viewer</option>
              <option value="commenter">Commenter</option>
              <option value="editor">Editor</option>
            </select>
          </label>
        ) : <span className="role-picker">{accessRole} access</span>}
        <details className="presence-menu">
          <summary className="presence-group" aria-label={`Show ${people.length || 1} people in this workspace`}>
            <div className="avatars">
              {people.map((p) => (
                <span key={p.clientId} className="avatar" style={{ '--c': p.color }} title={p.me ? `${p.name} (you)` : p.name}>
                  {initials(p.name)}
                </span>
              ))}
            </div>
            <span className="presence-label">{people.length ? `${people.length} here` : 'Just you'}</span>
            <span className="presence-chevron" aria-hidden="true">⌄</span>
          </summary>
          <div className="presence-roster">
            <strong>In this workspace <span>{people.length || 1}</span></strong>
            {(people.length ? people : [{ clientId: 'me', name: user.name, color: user.color, me: true }]).map((person) => (
              <div className="presence-person" key={person.clientId}>
                <span className="avatar" style={{ '--c': person.color }}>{initials(person.name)}</span>
                <span>{person.name}{person.me ? ' (you)' : ''}</span>
                <i aria-label="Online" />
              </div>
            ))}
          </div>
        </details>
        {canEdit && <button className="btn" onClick={toggleOffline} title="Disconnect to try offline editing; reconnect to merge">
          {offline ? 'Go online' : 'Go offline'}
        </button>}
        <details className="attachment-menu">
          <summary className="btn">Files ({attachments.length})</summary>
          <div className="attachment-popover">
            {canEdit && <><button className="btn" disabled={uploading} onClick={() => fileInputRef.current?.click()}>{uploading ? 'Uploading…' : 'Upload file'}</button><input ref={fileInputRef} type="file" hidden onChange={uploadAttachment} /></>}
            {uploading && <div className="attachment-progress-wrap"><div className="attachment-progress" role="progressbar" aria-label="File upload progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow={uploadProgress}><span style={{ width: `${uploadProgress}%` }} /></div><small>{uploadProgress}%</small></div>}
            {attachmentMessage && <small role="status">{attachmentMessage}</small>}
            {attachments.length ? attachments.map((item) => <button className="attachment-link" key={item.id} onClick={() => downloadAttachment(item)}>{item.filename}<small>{(item.size / 1024).toFixed(0)} KB</small></button>) : <small>No files yet</small>}
          </div>
        </details>
        {accessRole === 'owner' && <button className="btn invite-button" onClick={copyInvite} aria-live="polite">{inviteFeedback || 'Invite people'}<span aria-hidden="true">↗</span></button>}
        {accessRole === 'owner' && <button className="btn danger" onClick={deleteWorkspace}>Delete workspace</button>}
      </header>

      {/* The presence strip splits into the colour of everyone currently in the workspace. */}
      <div className="strip" aria-hidden="true">
        {people.map((p) => (
          <span key={p.clientId} style={{ background: p.color }} />
        ))}
      </div>

      {(offline || status === 'disconnected') && (
        <div className="banner" role="status">
          You're offline. Your edits are kept on this device and merge automatically when you reconnect.
        </div>
      )}

      <div className="body">
        <section className="stage">
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={view === 'doc'} className={view === 'doc' ? 'on' : ''} onClick={() => changeView('doc')}>
              <span className="tab-icon" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><path d="M4 2.5h5l3 3v8H4z" /><path d="M9 2.5v3h3M6.5 8h3.5M6.5 10.5h3.5" /></svg></span>Document
            </button>
            <button role="tab" aria-selected={view === 'board'} className={view === 'board' ? 'on' : ''} onClick={() => changeView('board')}>
              <span className="tab-icon board-icon" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><rect x="2.5" y="3" width="11" height="8" rx="1.5" /><path d="M6 13h4M8 11v2" /></svg></span>Whiteboard
            </button>
          </div>
          <div className="surface">
            {view === 'doc' ? (
              <Editor ydoc={session.ydoc} provider={session.provider} user={user} editorRef={editorRef} readOnly={!canEdit} />
            ) : (
              <Whiteboard ydoc={session.ydoc} awareness={session.provider.awareness} user={user} readOnly={!canEdit} />
            )}
          </div>
        </section>

        <aside className="rail">
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={rail === 'comments'} className={rail === 'comments' ? 'on' : ''} onClick={() => setRail('comments')}>
              Comments
            </button>
            <button role="tab" aria-selected={rail === 'history'} className={rail === 'history' ? 'on' : ''} onClick={() => setRail('history')}>
              History
            </button>
          </div>
          {rail === 'comments' ? (
            <Comments docId={doc.id} user={user} editorRef={editorRef} accessRole={accessRole} />
          ) : (
            <History docId={doc.id} ydoc={session.ydoc} user={user} canEdit={canEdit} />
          )}
        </aside>
      </div>
    </div>
  )
}
