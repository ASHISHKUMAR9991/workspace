import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'

// Logical canvas size. Pointer coordinates are mapped into this space, so every
// collaborator sees the same drawing regardless of their screen size.
const W = 1400
const H = 800
const COLORS = ['#1a2233', '#e5484d', '#f76b15', '#2f9e44', '#3b5bdb', '#8e4ec6']

// Data model (all inside the shared Y.Doc, so it merges like the text does):
//   strokes: Y.Array<Y.Map{ color, size, author, points }>
//   shapes: Y.Array<Y.Map{ type, x, y, w, h, text, color }>
// Updates stream as they're drawn, so collaborators watch them appear live.
export default function Whiteboard({ ydoc, awareness, user, readOnly = false }) {
  const canvasRef = useRef(null)
  const drawing = useRef(null) // the Y.Array of points for the stroke being drawn right now
  const shapeDrawing = useRef(null)
  const shapeStart = useRef(null)
  const frame = useRef(0)
  const [tool, setTool] = useState('pen')
  const [color, setColor] = useState(COLORS[0])
  const [size, setSize] = useState(4)
  const [pointers, setPointers] = useState([])
  const [hasContent, setHasContent] = useState(false)
  const [undoState, setUndoState] = useState({ canUndo: false, canRedo: false })
  const [boardMessage, setBoardMessage] = useState('')

  const strokes = useMemo(() => ydoc.getArray('strokes'), [ydoc])
  const shapes = useMemo(() => ydoc.getArray('shapes'), [ydoc])
  // Per-user undo: only changes made locally are tracked, never other people's strokes.
  const undo = useMemo(() => new Y.UndoManager([strokes, shapes]), [strokes, shapes])
  useEffect(() => () => undo.destroy(), [undo])

  useEffect(() => {
    const update = () => setUndoState({ canUndo: undo.undoStack.length > 0, canRedo: undo.redoStack.length > 0 })
    update()
    undo.on('stack-item-added', update)
    undo.on('stack-item-popped', update)
    undo.on('stack-cleared', update)
    return () => {
      undo.off('stack-item-added', update)
      undo.off('stack-item-popped', update)
      undo.off('stack-cleared', update)
    }
  }, [undo])

  const paint = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, W, H)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    strokes.forEach((s) => {
      const pts = s.get('points')?.toArray() || []
      if (pts.length === 0) return
      const c = s.get('color')
      const w = s.get('size')
      ctx.strokeStyle = c
      ctx.fillStyle = c
      ctx.lineWidth = w
      if (pts.length === 1) {
        ctx.beginPath()
        ctx.arc(pts[0][0], pts[0][1], w / 2, 0, Math.PI * 2)
        ctx.fill()
        return
      }
      ctx.beginPath()
      ctx.moveTo(pts[0][0], pts[0][1])
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
      ctx.stroke()
    })
    shapes.forEach((shape) => {
      const x = shape.get('x')
      const y = shape.get('y')
      const w = shape.get('w')
      const h = shape.get('h')
      const type = shape.get('type')
      if (type === 'note') {
        ctx.fillStyle = '#fff1b8'
        ctx.strokeStyle = '#e7cd76'
        ctx.lineWidth = 1
        ctx.fillRect(x, y, Math.max(w, 150), Math.max(h, 110))
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(w, 150) - 1, Math.max(h, 110) - 1)
        ctx.fillStyle = '#4b4637'
        ctx.font = '16px system-ui, sans-serif'
        const lines = String(shape.get('text') || 'New note').split('\n')
        lines.slice(0, 6).forEach((line, index) => ctx.fillText(line.slice(0, 24), x + 12, y + 25 + index * 21))
      } else {
        ctx.fillStyle = `${shape.get('color') || color}18`
        ctx.strokeStyle = shape.get('color') || color
        ctx.lineWidth = 2
        ctx.fillRect(x, y, w, h)
        ctx.strokeRect(x, y, w, h)
      }
    })
  }, [strokes, shapes, color])

  // redraw (at most once per animation frame) whenever the shared drawing changes
  useEffect(() => {
    const schedule = () => {
      cancelAnimationFrame(frame.current)
      frame.current = requestAnimationFrame(paint)
      setHasContent(strokes.length > 0 || shapes.length > 0)
    }
    paint()
    setHasContent(strokes.length > 0 || shapes.length > 0)
    strokes.observeDeep(schedule)
    shapes.observeDeep(schedule)
    return () => {
      strokes.unobserveDeep(schedule)
      shapes.unobserveDeep(schedule)
      cancelAnimationFrame(frame.current)
    }
  }, [strokes, shapes, paint])

  // other people's pointers. NB: the field is called "pointer" because the text editor already
  // uses the awareness field "cursor" for its own text carets.
  useEffect(() => {
    const update = () => {
      const list = []
      awareness.getStates().forEach((s, id) => {
        if (id !== awareness.clientID && s.pointer && s.user) list.push({ id, ...s.pointer, ...s.user })
      })
      setPointers(list)
    }
    awareness.on('change', update)
    update()
    return () => {
      awareness.off('change', update)
      awareness.setLocalStateField('pointer', null)
    }
  }, [awareness])

  const toCanvas = (e) => {
    const r = canvasRef.current.getBoundingClientRect()
    return [Math.round(((e.clientX - r.left) * W) / r.width), Math.round(((e.clientY - r.top) * H) / r.height)]
  }

  function onPointerDown(e) {
    if (readOnly) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const [x, y] = toCanvas(e)
    undo.stopCapturing() // each stroke becomes its own undo step
    if (tool === 'rect' || tool === 'note') {
      const shape = new Y.Map()
      shape.set('type', tool)
      shape.set('x', x)
      shape.set('y', y)
      shape.set('w', tool === 'note' ? 150 : 0)
      shape.set('h', tool === 'note' ? 110 : 0)
      shape.set('color', color)
      shape.set('text', 'New note')
      shapes.push([shape])
      shapeDrawing.current = shape
      shapeStart.current = [x, y]
      return
    }
    const stroke = new Y.Map()
    stroke.set('color', tool === 'eraser' ? '#ffffff' : color) // eraser = white stroke (simple, and syncs for free)
    stroke.set('size', tool === 'eraser' ? size * 4 : size)
    stroke.set('author', user.name)
    stroke.set('points', new Y.Array())
    strokes.push([stroke])
    drawing.current = stroke.get('points')
    drawing.current.push([[x, y]])
  }

  function onPointerMove(e) {
    const [x, y] = toCanvas(e)
    awareness.setLocalStateField('pointer', { x: x / W, y: y / H })
    if (shapeDrawing.current) {
      const [sx, sy] = shapeStart.current
      const minimum = shapeDrawing.current.get('type') === 'note' ? 150 : 1
      shapeDrawing.current.set('x', Math.min(sx, x))
      shapeDrawing.current.set('y', Math.min(sy, y))
      shapeDrawing.current.set('w', Math.max(minimum, Math.abs(x - sx)))
      shapeDrawing.current.set('h', Math.max(shapeDrawing.current.get('type') === 'note' ? 110 : 1, Math.abs(y - sy)))
      return
    }
    if (!drawing.current) return
    const pts = drawing.current
    const last = pts.get(pts.length - 1)
    if (!last || Math.hypot(last[0] - x, last[1] - y) > 1.5) pts.push([[x, y]])
  }

  function endStroke() {
    drawing.current = null
    shapeDrawing.current = null
    shapeStart.current = null
    undo.stopCapturing()
  }

  function clearBoard() {
    if ((strokes.length || shapes.length) && window.confirm('Clear the whiteboard for everyone?')) {
      strokes.delete(0, strokes.length)
      shapes.delete(0, shapes.length)
    }
  }

  function editNote(e) {
    const [x, y] = toCanvas(e)
    const note = [...shapes.toArray()].reverse().find((shape) => shape.get('type') === 'note' && x >= shape.get('x') && x <= shape.get('x') + shape.get('w') && y >= shape.get('y') && y <= shape.get('y') + shape.get('h'))
    if (!note || readOnly) return
    const text = window.prompt('Edit sticky note', note.get('text') || '')
    if (text !== null) note.set('text', text.slice(0, 300))
  }

  function exportPng() {
    const canvas = canvasRef.current
    if (!canvas) return
    canvas.toBlob((blob) => {
      if (!blob) {
        setBoardMessage('This board could not be exported. Please try again.')
        return
      }
      const a = document.createElement('a')
      const url = URL.createObjectURL(blob)
      a.href = url
      a.download = 'whiteboard.png'
      a.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setBoardMessage('PNG downloaded.')
    })
  }

  function handleCanvasKeyDown(event) {
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z' || readOnly) return
    event.preventDefault()
    if (event.shiftKey) undo.redo()
    else undo.undo()
  }

  return (
    <div className="board">
      <div className="toolbar board-toolbar" role="toolbar" aria-label="Drawing tools">
        <button className={`tool ${tool === 'pen' ? 'on' : ''}`} onClick={() => setTool('pen')} aria-pressed={tool === 'pen'} disabled={readOnly}>
          Pen
        </button>
        <button className={`tool ${tool === 'eraser' ? 'on' : ''}`} onClick={() => setTool('eraser')} aria-pressed={tool === 'eraser'} disabled={readOnly}>
          Eraser
        </button>
        <button className={`tool ${tool === 'rect' ? 'on' : ''}`} onClick={() => setTool('rect')} aria-pressed={tool === 'rect'} disabled={readOnly}>
          Rectangle
        </button>
        <button className={`tool ${tool === 'note' ? 'on' : ''}`} onClick={() => setTool('note')} aria-pressed={tool === 'note'} disabled={readOnly}>
          Sticky note
        </button>
        <span className="sep" />
        {COLORS.map((c) => (
          <button
            key={c}
            className={`swatch ${color === c ? 'on' : ''}`}
            style={{ background: c }}
            onClick={() => {
              setColor(c)
            }}
            disabled={readOnly}
            aria-label={`Colour ${c}`}
            aria-pressed={color === c}
          />
        ))}
        <span className="sep" />
        <label className="size">
          Size
          <input type="range" min="2" max="20" value={size} onChange={(e) => setSize(Number(e.target.value))} disabled={readOnly} />
        </label>
        <span className="sep" />
        <button className="tool" onClick={() => undo.undo()} disabled={readOnly || !undoState.canUndo} title="Undo (Ctrl/⌘ Z)">
          Undo
        </button>
        <button className="tool" onClick={() => undo.redo()} disabled={readOnly || !undoState.canRedo} title="Redo (Ctrl/⌘ Shift Z)">
          Redo
        </button>
        <button className="tool" onClick={clearBoard} disabled={readOnly}>
          Clear
        </button>
        <button className="tool" onClick={exportPng}>
          Export PNG
        </button>
      </div>
      <div className="board-help">
        <span>{readOnly ? 'View only' : 'Tip'}</span>
        <p>{readOnly ? 'You can look around, but only editors can change this board.' : 'Drag to draw or make a shape. Double-click a sticky note to edit its text.'}</p>
        <small role="status" aria-live="polite">{boardMessage}</small>
      </div>
      <div className="board-wrap">
        <canvas
          ref={canvasRef}
          width={W}
          height={H}
          className="canvas"
          tabIndex={readOnly ? -1 : 0}
          aria-label="Shared whiteboard canvas. Draw with the selected tool. Press Control or Command plus Z to undo."
          onKeyDown={handleCanvasKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endStroke}
          onPointerCancel={endStroke}
          onDoubleClick={editNote}
          onPointerLeave={() => !drawing.current && awareness.setLocalStateField('pointer', null)}
        />
        {!hasContent && <div className="board-empty"><strong>Your canvas is ready</strong><span>Choose a tool above, then draw or add a sticky note. Changes sync live.</span></div>}
        {pointers.map((p) => (
          <div key={p.id} className="remote-pointer" style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%`, '--c': p.color }}>
            <span>{p.name}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
