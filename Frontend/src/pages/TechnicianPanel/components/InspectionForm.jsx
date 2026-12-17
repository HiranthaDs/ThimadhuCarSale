import { useCallback, useEffect, useId, useRef, useState } from "react"
import DatePicker from "../../../components/DatePicker"
import GroupedNumberInput from "../../../components/GroupedNumberInput"
import CameraButton from "../../../components/CameraCapture"
import { confirmCloseForm, registerDiscardTask, useUnsavedChanges } from "../../../components/unsavedChanges"
import { compressImage, fileToDataUrl, prepareUpload } from "../../../utils/image"
import carDiagram from "../../../assets/car-diagram.png"
import { MAX_PHOTOS_PER_FIELD, SECTIONS, STATUS_OPTIONS, isFieldVisible, toPhotoList, withDefaults } from "./inspectionSchema"
import { getReportFormSchema } from "../../../api/reports"
import { clearLocalDraft, pauseInspection, readLocalDraft, saveLocalDraft } from "../../../components/localDraft"
import { forgetUploadedAttachments, getCloudDraft, saveCloudDraft } from "../../../api/reports"

function MultiPhotoField({ field, value, onChange }) {
  const { key, label } = field
  const photos = toPhotoList(value)
  const limit = field.max || MAX_PHOTOS_PER_FIELD
  const remaining = limit - photos.length
  // Camera shots arrive one by one, faster than the form re-renders.
  const photosRef = useRef(photos)
  photosRef.current = photos
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState("")

  async function addFiles(picked) {
    if (picked.length === 0) return
    const accepted = picked.slice(0, Math.max(remaining, 0))
    setNotice(
      accepted.length < picked.length
        ? `Only ${limit} photos are allowed per field — ${picked.length - accepted.length} were not added.`
        : "",
    )
    if (accepted.length === 0) return
    setAdding(true)
    try {
      const urls = await Promise.all(accepted.map(compressImage))
      onChange(key, [...photos, ...urls])
    } finally {
      setAdding(false)
    }
  }

  return (
    <div className="tp-form-group tp-form-group-full">
      <span>
        {label}{" "}
        <small className="tp-photo-count">
          ({photos.length}/{limit})
        </small>
      </span>
      <input
        type="file"
        accept="image/*"
        multiple
        disabled={remaining <= 0 || adding}
        onChange={(e) => {
          const picked = Array.from(e.target.files || [])
          e.target.value = ""
          addFiles(picked)
        }}
      />
      <CameraButton
        remaining={remaining}
        disabled={adding}
        onFiles={addFiles}
        onCapture={(urls) => {
          setNotice("")
          photosRef.current = [...photosRef.current, ...urls].slice(0, limit)
          onChange(key, photosRef.current)
        }}
      />
      {adding && <small className="tp-muted">Adding photos…</small>}
      {notice && <small className="tp-photo-notice">{notice}</small>}
      {photos.length > 0 && (
        <div className="tp-form-photo-strip">
          {photos.map((src, i) => (
            <div key={i} className="tp-photo-thumb">
              <img src={src} alt="" />
              <button
                type="button"
                className="tp-photo-remove"
                aria-label="Remove photo"
                onClick={() => {
                  setNotice("")
                  onChange(key, photos.filter((_, idx) => idx !== i))
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// Signatures only need to be legible at a small print size, so uploads are
// scaled down hard — a full-resolution photo would print far too large.
const SIGNATURE_MAX_WIDTH = 500
const SIGNATURE_MAX_HEIGHT = 200

function compressSignatureImage(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      const scale = Math.min(1, SIGNATURE_MAX_WIDTH / img.width, SIGNATURE_MAX_HEIGHT / img.height)
      const canvas = document.createElement("canvas")
      canvas.width = Math.max(1, Math.round(img.width * scale))
      canvas.height = Math.max(1, Math.round(img.height * scale))
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height)
      URL.revokeObjectURL(url)
      resolve(canvas.toDataURL("image/png"))
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      resolve(fileToDataUrl(file))
    }
    img.src = url
  })
}

function SignatureField({ field, value, onChange }) {
  const { key, label } = field
  const [mode, setMode] = useState("upload")
  const canvasRef = useRef(null)
  const drawingRef = useRef(false)

  function pointerPos(e, canvas) {
    const rect = canvas.getBoundingClientRect()
    const point = e.touches ? e.touches[0] : e
    return {
      x: ((point.clientX - rect.left) * canvas.width) / rect.width,
      y: ((point.clientY - rect.top) * canvas.height) / rect.height,
    }
  }

  function startDraw(e) {
    e.preventDefault()
    const canvas = canvasRef.current
    const { x, y } = pointerPos(e, canvas)
    const ctx = canvas.getContext("2d")
    ctx.beginPath()
    ctx.moveTo(x, y)
    drawingRef.current = true
  }

  function moveDraw(e) {
    if (!drawingRef.current) return
    e.preventDefault()
    const canvas = canvasRef.current
    const { x, y } = pointerPos(e, canvas)
    const ctx = canvas.getContext("2d")
    ctx.strokeStyle = "#141c2e"
    ctx.lineWidth = 2.5
    ctx.lineCap = "round"
    ctx.lineJoin = "round"
    ctx.lineTo(x, y)
    ctx.stroke()
  }

  function endDraw() {
    if (!drawingRef.current) return
    drawingRef.current = false
    onChange(key, canvasRef.current.toDataURL("image/png"))
  }

  function clearCanvas() {
    const canvas = canvasRef.current
    canvas?.getContext("2d").clearRect(0, 0, canvas.width, canvas.height)
    onChange(key, "")
  }

  return (
    <div className="tp-form-group tp-form-group-full">
      <span>{label}</span>
      <div className="tp-signature-tabs">
        <button
          type="button"
          className={`tp-signature-tab${mode === "upload" ? " tp-signature-tab-active" : ""}`}
          onClick={() => setMode("upload")}
        >
          Upload Image
        </button>
        <button
          type="button"
          className={`tp-signature-tab${mode === "draw" ? " tp-signature-tab-active" : ""}`}
          onClick={() => setMode("draw")}
        >
          Draw Signature
        </button>
      </div>

      {mode === "upload" && (
        <input
          type="file"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.[0]
            e.target.value = ""
            if (!file) return
            onChange(key, await compressSignatureImage(file))
          }}
        />
      )}

      {mode === "draw" && (
        <div className="tp-signature-pad">
          <canvas
            ref={canvasRef}
            width={SIGNATURE_MAX_WIDTH}
            height={SIGNATURE_MAX_HEIGHT}
            className="tp-signature-canvas"
            onMouseDown={startDraw}
            onMouseMove={moveDraw}
            onMouseUp={endDraw}
            onMouseLeave={endDraw}
            onTouchStart={startDraw}
            onTouchMove={moveDraw}
            onTouchEnd={endDraw}
          />
          <button type="button" className="tp-form-btn tp-form-btn-secondary" onClick={clearCanvas}>
            Clear
          </button>
        </div>
      )}

      {value && (
        <div className="tp-signature-preview">
          <img src={value} alt="Signature preview" />
        </div>
      )}
    </div>
  )
}

const DIAGRAM_W = 1000
const DIAGRAM_H = 637
const DIAGRAM_COLORS = [
  { name: "Repainted", color: "#e53935" },
  { name: "Faded", color: "#1e30e8" },
  { name: "Scratch", color: "#3f9b2f" },
  { name: "Chip", color: "#f5cf4a" },
  { name: "Dent", color: "#5b1fa8" },
  { name: "Rust", color: "#e08a2e" },
]

function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = src
  })
}

// Editable car diagram: pick a color, mark damage, and the flattened picture is saved as the field value.
function DiagramField({ field, marksValue, onChange }) {
  const { key, label } = field
  const baseRef = useRef(null)
  const marksRef = useRef(null)
  const drawing = useRef(false)
  const last = useRef(null)
  const lastMarks = useRef("")
  const history = useRef([])
  const highlightBase = useRef(null)
  const highlightPoints = useRef([])
  const highlighting = useRef(false)
  const [color, setColor] = useState(DIAGRAM_COLORS[0].color)
  const [size, setSize] = useState(10)
  const [erasing, setErasing] = useState(false)
  const [highlighter, setHighlighter] = useState(false)
  const [highlightOpacity, setHighlightOpacity] = useState(30)
  const [, setReady] = useState(0)

  useEffect(() => {
    loadImage(carDiagram).then((img) => {
      if (!img) return
      const ctx = baseRef.current.getContext("2d")
      ctx.fillStyle = "#fff"
      ctx.fillRect(0, 0, DIAGRAM_W, DIAGRAM_H)
      ctx.drawImage(img, 0, 0, DIAGRAM_W, DIAGRAM_H)
      setReady((n) => n + 1)
    })
  }, [])

  // Load saved marks on mount, and when the form is reset or loaded from outside.
  useEffect(() => {
    if ((marksValue || "") === lastMarks.current) return
    lastMarks.current = marksValue || ""
    const ctx = marksRef.current.getContext("2d")
    ctx.clearRect(0, 0, DIAGRAM_W, DIAGRAM_H)
    if (marksValue) loadImage(marksValue).then((img) => img && ctx.drawImage(img, 0, 0))
  }, [marksValue])

  function point(e) {
    const rect = marksRef.current.getBoundingClientRect()
    return { x: ((e.clientX - rect.left) / rect.width) * DIAGRAM_W, y: ((e.clientY - rect.top) / rect.height) * DIAGRAM_H }
  }

  function stroke(from, to) {
    const ctx = marksRef.current.getContext("2d")
    ctx.save()
    ctx.globalCompositeOperation = erasing ? "destination-out" : "source-over"
    ctx.strokeStyle = color
    ctx.lineWidth = erasing ? size * 2 : size
    ctx.lineCap = "round"
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(to.x + 0.01, to.y)
    ctx.stroke()
    ctx.restore()
  }

  function drawHighlight() {
    const ctx = marksRef.current.getContext("2d")
    const points = highlightPoints.current
    if (!highlightBase.current || !points.length) return
    ctx.save()
    ctx.globalCompositeOperation = "source-over"
    ctx.globalAlpha = 1
    ctx.clearRect(0, 0, DIAGRAM_W, DIAGRAM_H)
    ctx.drawImage(highlightBase.current, 0, 0)
    ctx.globalAlpha = highlightOpacity / 100
    ctx.strokeStyle = color
    ctx.lineWidth = Math.max(18, size * 3)
    ctx.lineCap = "round"
    ctx.lineJoin = "round"
    ctx.beginPath()
    ctx.moveTo(points[0].x, points[0].y)
    if (points.length === 1) {
      ctx.lineTo(points[0].x + 0.01, points[0].y)
    } else {
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y)
    }
    ctx.stroke()
    ctx.restore()
  }

  function start(e) {
    e.preventDefault()
    marksRef.current.setPointerCapture?.(e.pointerId)
    history.current.push(marksRef.current.toDataURL())
    if (history.current.length > 20) history.current.shift()
    drawing.current = true
    last.current = point(e)
    highlighting.current = highlighter && !erasing
    if (highlighting.current) {
      const snapshot = document.createElement("canvas")
      snapshot.width = DIAGRAM_W
      snapshot.height = DIAGRAM_H
      snapshot.getContext("2d").drawImage(marksRef.current, 0, 0)
      highlightBase.current = snapshot
      highlightPoints.current = [last.current]
      drawHighlight()
    } else stroke(last.current, last.current)
  }

  function move(e) {
    if (!drawing.current) return
    const p = point(e)
    if (highlighting.current) {
      if (Math.hypot(p.x - last.current.x, p.y - last.current.y) < 2) return
      highlightPoints.current.push(p)
      drawHighlight()
    } else stroke(last.current, p)
    last.current = p
  }

  function save() {
    const marks = marksRef.current.toDataURL("image/png")
    const out = document.createElement("canvas")
    out.width = DIAGRAM_W
    out.height = DIAGRAM_H + 40
    const ctx = out.getContext("2d")
    ctx.fillStyle = "#fff"
    ctx.fillRect(0, 0, out.width, out.height)
    ctx.drawImage(baseRef.current, 0, 0)
    ctx.drawImage(marksRef.current, 0, 0)
    ctx.font = "600 18px sans-serif"
    let x = 20
    DIAGRAM_COLORS.forEach((c) => {
      ctx.fillStyle = c.color
      ctx.fillRect(x, DIAGRAM_H + 10, 20, 20)
      ctx.fillStyle = "#111827"
      ctx.fillText(c.name, x + 28, DIAGRAM_H + 27)
      x += 48 + ctx.measureText(c.name).width
    })
    lastMarks.current = marks
    onChange(`${key}Marks`, marks)
    onChange(key, out.toDataURL("image/jpeg", 0.9))
  }

  function end() {
    if (!drawing.current) return
    drawing.current = false
    highlighting.current = false
    highlightBase.current = null
    highlightPoints.current = []
    save()
  }

  function undo() {
    const prev = history.current.pop()
    if (prev === undefined) return
    const ctx = marksRef.current.getContext("2d")
    ctx.globalCompositeOperation = "source-over"
    ctx.clearRect(0, 0, DIAGRAM_W, DIAGRAM_H)
    loadImage(prev).then((img) => { if (img) ctx.drawImage(img, 0, 0); save() })
  }

  function clearAll() {
    highlighting.current = false
    highlightBase.current = null
    highlightPoints.current = []
    history.current.push(marksRef.current.toDataURL())
    marksRef.current.getContext("2d").clearRect(0, 0, DIAGRAM_W, DIAGRAM_H)
    lastMarks.current = ""
    onChange(`${key}Marks`, "")
    onChange(key, "")
  }

  return (
    <div className="tp-form-group tp-form-group-full">
      <span>{label}</span>
      <div className="tp-diagram-tools">
        {DIAGRAM_COLORS.map((c) => (
          <button
            key={c.color}
            type="button"
            className={`tp-diagram-swatch${!erasing && color === c.color ? " is-active" : ""}`}
            onClick={() => { setColor(c.color); setErasing(false) }}
          >
            <i style={{ background: c.color }} />{c.name}
          </button>
        ))}
        <label className="tp-diagram-swatch" title="Custom color">
          <input type="color" value={color} onChange={(e) => { setColor(e.target.value); setErasing(false) }} />Custom
        </label>
        <button type="button" className={`tp-diagram-swatch${highlighter ? " is-active" : ""}`} aria-pressed={highlighter} onClick={() => { setHighlighter((active) => !active); setErasing(false) }}><i className="tp-diagram-highlight-icon" style={{ background: color, opacity: highlightOpacity / 100 }} />Highlighter</button>
        {highlighter && <label className="tp-diagram-size" htmlFor={`${key}-highlight-opacity`}>
          Opacity {highlightOpacity}%
          <input id={`${key}-highlight-opacity`} type="range" min="5" max="100" step="5" value={highlightOpacity} onChange={(e) => setHighlightOpacity(Number(e.target.value))} />
        </label>}
        <button type="button" className={`tp-diagram-swatch${erasing ? " is-active" : ""}`} onClick={() => { setErasing(true); setHighlighter(false) }}>Eraser</button>
        <label className="tp-diagram-size">
          Size
          <input type="range" min="3" max="30" value={size} onChange={(e) => setSize(Number(e.target.value))} />
        </label>
        <button type="button" className="tp-diagram-swatch" onClick={undo}>Undo</button>
        <button type="button" className="tp-diagram-swatch" onClick={clearAll}>Clear</button>
      </div>
      <div className="tp-diagram-stage">
        <canvas ref={baseRef} width={DIAGRAM_W} height={DIAGRAM_H} />
        <canvas
          ref={marksRef}
          width={DIAGRAM_W}
          height={DIAGRAM_H}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
          aria-label={`${label} drawing area`}
        />
      </div>
    </div>
  )
}

// Radio buttons shown instead of a dropdown on phones and tablets (see TechnicianPanel.css).
function RadioOptions({ name, label, options, value, onChange }) {
  return (
    <div className="tp-status-radios" role="radiogroup" aria-label={label}>
      {options.map((opt) => (
        <label key={opt} className={`tp-status-radio${value === opt ? " is-checked" : ""}`}>
          <input type="radio" name={name} value={opt} checked={value === opt} onChange={() => onChange(opt)} />
          <span>{opt}</span>
        </label>
      ))}
    </div>
  )
}

function Field({ field, value, onChange, reasonValue, onReasonChange, marksValue }) {
  const { key, label, type, options } = field

  if (type === "status") {
    const isFail = value === "Fail"
    return (
      <div className={`tp-form-group${isFail ? " tp-form-group-full" : ""}`}>
        <span>{label}</span>
        <select className="tp-status-select" value={value} onChange={(e) => onChange(key, e.target.value)}>
          <option value="">Select…</option>
          {STATUS_OPTIONS.map((opt) => (
            <option key={opt} value={opt}>{opt}</option>
          ))}
        </select>
        <RadioOptions name={key} label={label} options={STATUS_OPTIONS} value={value} onChange={(v) => onChange(key, v)} />
        {isFail && (
          <div className="tp-fail-reason">
            <span>Reason for failing</span>
            <textarea
              rows={2}
              placeholder="Describe why this failed…"
              value={reasonValue || ""}
              onChange={(e) => onReasonChange(`${key}Reason`, e.target.value)}
            />
          </div>
        )}
      </div>
    )
  }

  if (type === "yesno") {
    return (
      <div className="tp-form-group">
        <span>{label}</span>
        <select className="tp-status-select" value={value} onChange={(e) => onChange(key, e.target.value)}>
          <option value="">Select…</option>
          <option value="Yes">Yes</option>
          <option value="No">No</option>
        </select>
        <RadioOptions name={key} label={label} options={["Yes", "No"]} value={value} onChange={(v) => onChange(key, v)} />
      </div>
    )
  }

  if (type === "select") {
    return (
      <div className="tp-form-group">
        <span>{label}</span>
        <select className="tp-status-select" value={value} onChange={(e) => onChange(key, e.target.value)}>
          <option value="">Select…</option>
          {options.map((opt) => (
            <option key={opt} value={opt}>{opt}</option>
          ))}
        </select>
        <RadioOptions name={key} label={label} options={options} value={value} onChange={(v) => onChange(key, v)} />
      </div>
    )
  }

  if (type === "textarea") {
    return (
      <label className="tp-form-group tp-form-group-full">
        <span>{label}</span>
        <textarea rows={3} value={value} onChange={(e) => onChange(key, e.target.value)} />
      </label>
    )
  }

  if (type === "file") {
    return (
      <label className="tp-form-group">
        <span>{label}</span>
        <input
          type="file"
          accept={field.accept || "image/*,.pdf"}
          onChange={async (e) => {
            const file = e.target.files?.[0]
            if (!file) return
            onChange(key, await prepareUpload(file))
          }}
        />
        {value && (
          <a className="tp-form-file-preview" href={value} target="_blank" rel="noreferrer">
            Preview attached file
          </a>
        )}
      </label>
    )
  }

  if (type === "multiphoto") {
    return <MultiPhotoField field={field} value={value} onChange={onChange} />
  }

  if (type === "reference") {
    return (
      <div className="tp-form-group tp-form-group-full">
        <span>{label}</span>
        <img className="tp-reference-image" src={field.image} alt={label} />
      </div>
    )
  }

  if (type === "diagram") {
    return <DiagramField field={field} marksValue={marksValue} onChange={onChange} />
  }

  if (type === "signature") {
    return <SignatureField field={field} value={value} onChange={onChange} />
  }

  if (type === "datetime") {
    const [datePart = "", timePart = ""] = String(value || "").split("T")
    const [hour = "", minute = ""] = timePart.split(":")
    const emit = (d, h, m) => onChange(key, d || h || m ? `${d}T${h || "00"}:${m || "00"}` : "")
    return (
      <div className="tp-form-group">
        <span>{label}</span>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 8 }}>
          <DatePicker value={datePart} onChange={(v) => emit(v, hour, minute)} />
          <select aria-label={`${label} hour`} value={hour} onChange={(e) => emit(datePart, e.target.value, minute)}>
            <option value="">HH</option>
            {Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0")).map((h) => <option key={h} value={h}>{h}</option>)}
          </select>
          <select aria-label={`${label} minute`} value={minute} onChange={(e) => emit(datePart, hour, e.target.value)}>
            <option value="">MM</option>
            {Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0")).map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </div>
      </div>
    )
  }

  if (type === "date") {
    return (
      <div className="tp-form-group">
        <span>{label}</span>
        <DatePicker value={value} onChange={(v) => onChange(key, v)} />
      </div>
    )
  }

  if (key === "marketPriceValuation" && (value === "" || value === null || value === undefined || /^\d+(?:\.\d*)?$/.test(String(value).replaceAll(",", "")))) return (
    <label className="tp-form-group">
      <span>{label}</span>
      <GroupedNumberInput value={value} fractionDigits={2} onChange={(next) => onChange(key, next)} />
    </label>
  )

  if (type === "number" && key !== "year") return (
    <label className="tp-form-group">
      <span>{label}</span>
      <GroupedNumberInput value={value} onChange={(next) => onChange(key, next)} />
    </label>
  )

  return (
    <label className="tp-form-group">
      <span>{label}</span>
      <input
        type={type === "number" ? "number" : "text"}
        value={value}
        placeholder={key === "registrationNumber" ? "Leave blank to use VIN" : undefined}
        onChange={(e) => onChange(key, e.target.value)}
      />
    </label>
  )
}

export default function InspectionForm({ onClose, onSubmit, onPause, initialData, active = true, draftOwner, draftId = "new" }) {
  const savedSchema = initialData?._schema
  const [sections, setSections] = useState(savedSchema || SECTIONS)
  const [schemaLoaded, setSchemaLoaded] = useState(Boolean(savedSchema))
  const [data, setData] = useState(() => withDefaults(initialData, savedSchema || SECTIONS))
  const [dirty, setDirty] = useState(false)
  const [draftReady, setDraftReady] = useState(!draftOwner)
  const [restored, setRestored] = useState(false)
  const [draftError, setDraftError] = useState("")
  const [pausing, setPausing] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [cloudRetry, setCloudRetry] = useState(0)
  const [cloudStatus, setCloudStatus] = useState("")
  const restoredRef = useRef(false)
  const latestRef = useRef(null)
  const draftMetaRef = useRef({})
  const cloudSavingRef = useRef(false)
  const cloudVersionRef = useRef(0)
  const cloudSyncedDataRef = useRef(null)
  const cloudRetryTimerRef = useRef(null)
  const pausePromiseRef = useRef(null)
  const draftKey = draftOwner ? `${draftOwner}:inspection:${draftId}` : null
  const formId = useId()
  useUnsavedChanges(dirty, "inspection report")

  const saveToInProgress = useCallback(() => {
    if (pausePromiseRef.current) return pausePromiseRef.current
    const latest = latestRef.current
    if (!draftOwner || !draftKey || !latest?.draftReady || !schemaLoaded) {
      return Promise.reject(new Error("The inspection is still loading. Please try again."))
    }
    setPausing(true)
    setDraftError("")
    const work = (async () => {
      const reportId = draftMetaRef.current.reportId || (draftId.startsWith("report:") ? draftId.slice(7) : null)
      const nextDraftId = draftId === "new" ? `paused:${crypto.randomUUID()}` : draftId
      const targetKey = `${draftOwner}:inspection:${nextDraftId}`
      const saved = await saveCloudDraft(nextDraftId, latest.data, latest.sections, reportId,
        draftId === nextDraftId ? null : draftId)
      forgetUploadedAttachments(latest.data)
      await pauseInspection(draftOwner, draftKey, targetKey, { data: saved.data, sections: latest.sections, reportId,
        cloudSynced: true, savedAt: new Date(saved.savedAt).getTime() })
        .catch(() => clearLocalDraft(draftKey).catch(() => {}))
      if (latestRef.current) latestRef.current.dirty = false
      setDirty(false)
      return saved
    })()
    pausePromiseRef.current = work.finally(() => {
      pausePromiseRef.current = null
      setPausing(false)
    })
    return pausePromiseRef.current
  }, [draftOwner, draftKey, draftId, schemaLoaded])

  useEffect(() => registerDiscardTask(async () => {
    if (!latestRef.current?.dirty) return
    try {
      await saveToInProgress()
      onPause?.()
    } catch (err) {
      setDraftError(`Could not save this inspection to In Progress: ${err.message}`)
      throw err
    }
  }), [saveToInProgress, onPause])

  useEffect(() => {
    if (!draftKey) return
    let mounted = true
    Promise.allSettled([readLocalDraft(draftKey), getCloudDraft(draftId)]).then(([local, cloud]) => {
      if (!mounted) return
      const localDraft = local.status === "fulfilled" ? local.value : null
      const cloudDraft = cloud.status === "fulfilled" ? cloud.value : null
      const draft = cloudDraft && (!localDraft || localDraft.cloudSynced || new Date(cloudDraft.savedAt).getTime() >= localDraft.savedAt)
        ? cloudDraft : localDraft
      if (!draft?.data) return
      draftMetaRef.current = { paused: Boolean(draft.paused), reportId: draft.reportId || null,
        cloudSynced: Boolean(draft.cloudSynced || draft === cloudDraft) }
      restoredRef.current = true
      const draftSections = draft.sections || savedSchema || SECTIONS
      setSections(draftSections)
      setData(withDefaults(draft.data, draftSections))
      setSchemaLoaded(true)
      setDirty(true)
      setRestored(true)
    }).catch(() => { if (mounted) setDraftError("Draft recovery is unavailable.") })
      .finally(() => { if (mounted) setDraftReady(true) })
    return () => { mounted = false }
  }, [draftKey, savedSchema])

  useEffect(() => { latestRef.current = { data, sections, dirty, draftReady } }, [data, sections, dirty, draftReady])
  useEffect(() => { cloudVersionRef.current += 1 }, [data, sections])
  useEffect(() => () => window.clearTimeout(cloudRetryTimerRef.current), [])
  useEffect(() => {
    if (!draftKey || !draftReady || !dirty) return
    saveLocalDraft(draftKey, { data, sections, ...draftMetaRef.current, savedAt: Date.now() })
      .catch(() => setDraftError("Draft could not be saved on this device. Keep this page open until you generate the report."))
  }, [draftKey, draftReady, dirty, data, sections])

  useEffect(() => {
    if (!draftKey || !draftReady || !dirty || !schemaLoaded || pausing || generating || data === cloudSyncedDataRef.current) return
    const timer = window.setTimeout(() => {
      if (cloudSavingRef.current) return
      cloudSavingRef.current = true
      setCloudStatus("Saving to cloud…")
      const version = cloudVersionRef.current
      const reportId = draftMetaRef.current.reportId || (draftId.startsWith("report:") ? draftId.slice(7) : null)
      saveCloudDraft(draftId, data, sections, reportId)
        .then((result) => {
          window.clearTimeout(cloudRetryTimerRef.current)
          setDraftError("")
          if (version === cloudVersionRef.current) {
            forgetUploadedAttachments(data)
            draftMetaRef.current.cloudSynced = true
            cloudSyncedDataRef.current = result.data
            setData(result.data)
            setCloudStatus("Saved to cloud")
          }
        })
        .catch((err) => {
          setCloudStatus("")
          setDraftError(`Cloud draft was not saved: ${err.message}`)
          cloudRetryTimerRef.current = window.setTimeout(() => setCloudRetry((value) => value + 1), 5000)
        }).finally(() => {
          cloudSavingRef.current = false
          if (version !== cloudVersionRef.current && latestRef.current?.dirty) setCloudRetry((value) => value + 1)
        })
    }, 500)
    return () => window.clearTimeout(timer)
  }, [draftKey, draftId, draftReady, dirty, schemaLoaded, pausing, generating, data, sections, cloudRetry])

  useEffect(() => {
    if (!draftKey) return
    const saveNow = () => {
      const latest = latestRef.current
      if (latest?.draftReady && latest.dirty) {
        saveLocalDraft(draftKey, { data: latest.data, sections: latest.sections, ...draftMetaRef.current, savedAt: Date.now() }).catch(() => {})
        if (document.visibilityState === "hidden") {
          const reportId = draftMetaRef.current.reportId || (draftId.startsWith("report:") ? draftId.slice(7) : null)
          saveCloudDraft(draftId, latest.data, latest.sections, reportId).catch(() => {})
        }
      }
    }
    const discard = (event) => {
      if (event.detail?.preserveInspectionDrafts) return
      if (latestRef.current) latestRef.current.dirty = false
      clearLocalDraft(draftKey).catch(() => {})
    }
    document.addEventListener("visibilitychange", saveNow)
    window.addEventListener("pagehide", saveNow)
    window.addEventListener("thimadu:discard-unsaved", discard)
    return () => {
      document.removeEventListener("visibilitychange", saveNow)
      window.removeEventListener("pagehide", saveNow)
      window.removeEventListener("thimadu:discard-unsaved", discard)
    }
  }, [draftKey, draftId])

  useEffect(() => {
    if (savedSchema || !active) return
    let mounted = true
    async function refreshSchema() {
      try {
        const { sections: configured } = await getReportFormSchema()
        if (!mounted) return
        const next = configured || SECTIONS
        if (!restoredRef.current) {
          setSections(next)
          setData((current) => withDefaults(current, next))
        }
      } catch {
        if (mounted) setSections(SECTIONS)
      } finally {
        if (mounted) setSchemaLoaded(true)
      }
    }
    refreshSchema()
    window.addEventListener("thimadu:report-form-schema-changed", refreshSchema)
    return () => {
      mounted = false
      window.removeEventListener("thimadu:report-form-schema-changed", refreshSchema)
    }
  }, [savedSchema, active])

  function update(key, value) {
    setDirty(true)
    draftMetaRef.current.cloudSynced = false
    setCloudStatus("Pending cloud save")
    setData((prev) => ({ ...prev, [key]: value }))
  }

  async function handleClose() {
    if (await confirmCloseForm("inspection report")) onClose()
  }

  async function handlePause() {
    if (!draftOwner || !draftReady || !schemaLoaded || pausing) return
    try {
      await saveToInProgress()
      onPause?.()
    } catch (err) {
      setDraftError(err.message || "Could not pause this inspection.")
    }
  }

  async function handleSubmit(e) {
    e.preventDefault()
    if (!draftReady || generating) return
    setGenerating(true)
    try {
      const reportId = draftMetaRef.current.reportId || (draftId.startsWith("report:") ? draftId.slice(7) : null)
      const saved = await saveCloudDraft(draftId, data, sections, reportId)
      if (latestRef.current) latestRef.current.dirty = false
      if (draftKey && dirty) saveLocalDraft(draftKey, { data: saved.data, sections, ...draftMetaRef.current, cloudSynced: true,
        savedAt: new Date(saved.savedAt).getTime() }).catch(() => {})
      forgetUploadedAttachments(data)
      onSubmit?.({ ...saved.data, _schema: sections })
    } catch (err) {
      setDraftError(`Cloud draft was not saved: ${err.message}`)
    } finally {
      setGenerating(false)
    }
  }

  const form = (
    <div className="tp-card tp-inspection-form">
      <div className="tp-card-head">
        <div className="tp-card-title">{initialData ? "Edit Inspection Report" : "New Inspection Report"}
          {data.scanNumber === 2 ? " — Inspection Report 2" : ""}</div>
        <div className="tp-form-head-actions">
          {onPause && <button type="button" className="tp-form-btn tp-form-btn-secondary" disabled={!draftReady || !schemaLoaded || pausing} onClick={handlePause}>
            {pausing ? "Saving…" : "Pause Inspection"}
          </button>}
          {/* Same as the button at the bottom, so a long form needn't be scrolled to the end. */}
          <button type="submit" form={formId} disabled={!draftReady || generating} className="tp-form-btn tp-form-btn-primary tp-form-head-submit">
            Generate Report
          </button>
          <button type="button" className="tp-form-close" onClick={handleClose} aria-label="Close">
            ✕
          </button>
        </div>
      </div>

      <form id={formId} onSubmit={handleSubmit}>
        {restored && <p className="tp-muted" role="status">Recovered your unfinished inspection.</p>}
        {cloudStatus && <p className="tp-muted" role="status">{cloudStatus}</p>}
        {draftError && <p className="tp-form-error" role="alert">{draftError}</p>}
        {!schemaLoaded || !draftReady ? <p className="tp-muted">Loading inspection form…</p> : sections.map((section) => (
          <div className="tp-form-section" key={section.title}>
            <div className="tp-form-section-title">{section.title}</div>
            <div className="tp-form-grid">
              {section.fields.filter((field) => isFieldVisible(field, data)).map((field) => (
                <Field
                  key={field.key}
                  field={field}
                  value={data[field.key]}
                  onChange={update}
                  reasonValue={data[`${field.key}Reason`]}
                  marksValue={data[`${field.key}Marks`]}
                  onReasonChange={update}
                />
              ))}
            </div>
          </div>
        ))}

        <div className="tp-form-actions">
          <button type="submit" disabled={!draftReady} className="tp-form-btn tp-form-btn-primary">
            Generate Report
          </button>
        </div>
      </form>
    </div>
  )

  // When editing, the form fills the content area and scrolls on its own; the
  // page behind it stays put (see .tp-edit-panel).
  return initialData ? <div className="tp-edit-panel">{form}</div> : form
}
