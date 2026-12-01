import { useEffect, useState } from "react"
import { clearLocalDraft, listPausedInspections } from "../../../components/localDraft"
import { deleteCloudDraft, listCloudDrafts } from "../../../api/reports"
import { confirmDialog } from "../../../components/ConfirmDialog"

export default function InProgressInspections({ draftOwner, open, onToggle, onResume }) {
  const [items, setItems] = useState([])
  const [error, setError] = useState("")
  const [busyKey, setBusyKey] = useState(null)

  async function refresh() {
    if (!draftOwner) return
    try {
      const [cloudResult, localResult] = await Promise.allSettled([listCloudDrafts(), listPausedInspections(draftOwner)])
      if (cloudResult.status === "rejected" && localResult.status === "rejected") throw cloudResult.reason
      const cloud = cloudResult.status === "fulfilled" ? cloudResult.value : []
      const local = localResult.status === "fulfilled" ? localResult.value : []
      const byId = new Map(cloud.map((item) => [item.id, { ...item, key: `${draftOwner}:inspection:${item.id}` }]))
      for (const item of local) {
        const id = item.key.slice(`${draftOwner}:inspection:`.length)
        if (!byId.has(id)) byId.set(id, { ...item, id })
      }
      setItems([...byId.values()].sort((a, b) => new Date(b.savedAt) - new Date(a.savedAt)))
      setError(cloudResult.status === "rejected" ? "Cloud storage is unavailable. Showing drafts saved on this device." : "")
    } catch {
      setError("Could not load inspections in progress from the server.")
    }
  }

  useEffect(() => { refresh() }, [draftOwner, open])

  async function remove(item) {
    const confirmed = await confirmDialog({
      title: "Remove inspection in progress?",
      message: "This removes the saved answers and images from this device.",
      confirmLabel: "Remove",
      danger: true,
    })
    if (!confirmed) return
    setBusyKey(item.key)
    try {
      await deleteCloudDraft(item.id)
      await clearLocalDraft(item.key)
      await refresh()
    } catch {
      setError("Could not remove this inspection.")
    } finally {
      setBusyKey(null)
    }
  }

  return <>
    <button type="button" className="tp-inspection-btn tp-in-progress-btn" onClick={onToggle} aria-expanded={open}>
      In Progress Inspections{items.length ? ` (${items.length}/10)` : ""}
    </button>
    {open && <section className="tp-in-progress-list" aria-label="In progress inspections">
      <h3>In Progress Inspections <span>{items.length}/10</span></h3>
      <p>Saved on this device. Select a registration number to continue.</p>
      {error && <p className="tp-form-error" role="alert">{error}</p>}
      {!items.length && !error && <p>No inspections in progress.</p>}
      {items.map((item) => <div className="tp-in-progress-row" key={item.key}>
        <div><strong>{item.registrationNumber || "Registration number not entered"}</strong>
          <small>{item.reportId ? "Editing report" : "New report"} · {new Date(item.savedAt).toLocaleString()}</small></div>
        <button type="button" className="tp-form-btn tp-form-btn-primary" onClick={() => onResume(item)}>Continue</button>
        <button type="button" className="tp-form-btn tp-form-btn-secondary" disabled={busyKey === item.key} onClick={() => remove(item)}>Remove</button>
      </div>)}
    </section>}
  </>
}
