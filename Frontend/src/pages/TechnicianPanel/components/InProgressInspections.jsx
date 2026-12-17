import { useEffect, useState } from "react"
import { clearLocalDraft, listPausedInspections } from "../../../components/localDraft"
import { deleteCloudDraft, deleteReport, listAllDraftActivity, listArchivedInspections, listCloudDrafts, reportViewUrl, restoreRemovedDraft } from "../../../api/reports"
import { confirmDialog } from "../../../components/ConfirmDialog"

export default function InProgressInspections({ draftOwner, open, onToggle, onResume, showAllHistory = false, showActive = true }) {
  const [items, setItems] = useState([])
  const [error, setError] = useState("")
  const [busyKey, setBusyKey] = useState(null)
  const [historyOpen, setHistoryOpen] = useState(!showActive)
  const [removed, setRemoved] = useState([])
  const [historyPage, setHistoryPage] = useState(0)
  const [historyError, setHistoryError] = useState("")
  const [historyLoading, setHistoryLoading] = useState(false)
  const [activityOpen, setActivityOpen] = useState(false)
  const [activity, setActivity] = useState([])
  const [activityPage, setActivityPage] = useState(0)
  const [activityError, setActivityError] = useState("")

  async function refresh() {
    if (!draftOwner || !showActive) return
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

  useEffect(() => {
    if (!open || !historyOpen || !draftOwner) return
    let active = true
    setHistoryLoading(true)
    listArchivedInspections(historyPage, showAllHistory).then((rows) => {
      if (active) setRemoved((previous) => historyPage ? [...previous, ...rows] : rows)
    }).catch((err) => {
      if (active) setHistoryError(err.message || "Could not load removed inspections.")
    }).finally(() => { if (active) setHistoryLoading(false) })
    return () => { active = false }
  }, [open, historyOpen, draftOwner, historyPage, showAllHistory])

  useEffect(() => {
    if (!open || !activityOpen || !showAllHistory) return
    let active = true
    listAllDraftActivity(activityPage).then((rows) => {
      if (active) setActivity((previous) => activityPage ? [...previous, ...rows] : rows)
    }).catch((err) => { if (active) setActivityError(err.message || "Could not load draft activity.") })
    return () => { active = false }
  }, [open, activityOpen, activityPage, showAllHistory])

  async function remove(item) {
    const confirmed = await confirmDialog({
      title: "Archive inspection in progress?",
      message: "This moves the inspection out of In Progress. A saved copy remains in Archived Inspections.",
      confirmLabel: "Archive",
      danger: true,
    })
    if (!confirmed) return
    setBusyKey(item.key)
    try {
      await deleteCloudDraft(item.id)
      await clearLocalDraft(item.key)
      await refresh()
      if (historyOpen) {
        setHistoryPage(0)
        setRemoved(await listArchivedInspections(0, showAllHistory))
      }
    } catch {
      setError("Could not remove this inspection.")
    } finally {
      setBusyKey(null)
    }
  }

  async function restore(item) {
    setBusyKey(item.id)
    setHistoryError("")
    try {
      await restoreRemovedDraft(item.id)
      await refresh()
      setRemoved((items) => items.map((row) => row.id === item.id ? { ...row, restored: true, canRestore: false } : row))
    } catch (err) {
      setHistoryError(err.message || "Could not restore this inspection.")
    } finally {
      setBusyKey(null)
    }
  }

  async function removeReport(item) {
    if (!item.reportId || !item.reportExists || !item.canDeleteReport) return
    const confirmed = await confirmDialog({
      title: "Delete submitted inspection report?",
      message: "The report will be removed from Inspection Reports. Its archive history will remain.",
      confirmLabel: "Delete Report",
      danger: true,
    })
    if (!confirmed) return
    setBusyKey(item.id)
    setHistoryError("")
    try {
      await deleteReport(true, item.reportId)
      setRemoved((items) => items.map((row) => row.reportId === item.reportId
        ? { ...row, reportExists: false, canDeleteReport: false } : row))
    } catch (err) {
      setHistoryError(err.message || "Could not delete this report.")
    } finally {
      setBusyKey(null)
    }
  }

  return <>
    <button type="button" className="tp-inspection-btn tp-in-progress-btn" onClick={onToggle} aria-expanded={open}>
      {showActive ? `In Progress Inspections${items.length ? ` (${items.length}/10)` : ""}` : "Archived Inspections"}
    </button>
    {open && <section className="tp-in-progress-list" aria-label={showActive ? "In progress inspections" : "Archived inspections"}>
      {showActive && <>
      <h3>In Progress Inspections <span>{items.length}/10</span></h3>
      <p>Select a registration number to continue.</p>
      {error && <p className="tp-form-error" role="alert">{error}</p>}
      {!items.length && !error && <p>No inspections in progress.</p>}
      {items.map((item) => <div className="tp-in-progress-row" key={item.key}>
        <div><strong>{item.registrationNumber || "Registration number not entered"}</strong>
          <small>{item.reportId ? "Editing report" : "New report"} · {new Date(item.savedAt).toLocaleString()}</small></div>
        <button type="button" className="tp-form-btn tp-form-btn-primary" onClick={() => onResume(item)}>Continue</button>
        <button type="button" className="tp-form-btn tp-form-btn-secondary" disabled={busyKey === item.key} onClick={() => remove(item)}>Archive</button>
      </div>)}
      </>}
      {showActive && <>
      <button type="button" className="tp-form-btn tp-form-btn-secondary" onClick={() => {
        setHistoryOpen((value) => !value)
        setHistoryPage(0)
        setHistoryError("")
      }} aria-expanded={historyOpen}>Archived Inspections</button>
      </>}
      {historyOpen && <div className="tp-in-progress-history">
        <h4>Archived Inspections</h4>
        <p>Submitted reports and archived drafts stay here. Archived drafts can be restored.</p>
        {historyError && <p className="tp-form-error" role="alert">{historyError}</p>}
        {!historyLoading && !removed.length && !historyError && <p>No archived inspections saved yet.</p>}
        {removed.map((item) => <div className="tp-in-progress-row" key={item.id}>
          <div><strong>{item.registrationNumber || "Registration number not entered"}</strong>
            <small>{item.userName ? `${item.userName} · ` : ""}{item.event === "completed" ? "Submitted" : "Archived draft"} · {new Date(item.savedAt).toLocaleString()}</small></div>
          {item.event === "removed" && item.canRestore && <button type="button" className="tp-form-btn tp-form-btn-primary"
            disabled={busyKey === item.id} onClick={() => restore(item)}>{busyKey === item.id ? "Restoring…" : "Restore"}</button>}
          {item.event === "removed" && item.restored && <small>Restored</small>}
          {item.event === "completed" && item.reportExists && <a className="tp-form-btn tp-form-btn-secondary"
            href={reportViewUrl(item.reportId)} target="_blank" rel="noreferrer">View Report</a>}
          {item.event === "completed" && !item.reportExists && <small>Report deleted</small>}
          {item.event === "completed" && item.canDeleteReport && <button type="button" className="tp-form-btn tp-form-btn-secondary"
            disabled={busyKey === item.id} onClick={() => removeReport(item)}>{busyKey === item.id ? "Deleting…" : "Delete Report"}</button>}
        </div>)}
        {historyLoading && <p>Loading…</p>}
        {removed.length >= (historyPage + 1) * 50 && !historyLoading && <button type="button" className="tp-form-btn tp-form-btn-secondary"
          onClick={() => setHistoryPage((page) => page + 1)}>Load more</button>}
      </div>}
      {showAllHistory && <>
        <button type="button" className="tp-form-btn tp-form-btn-secondary" onClick={() => {
          setActivityOpen((value) => !value)
          setActivityPage(0)
          setActivityError("")
        }} aria-expanded={activityOpen}>Draft Activity</button>
        {activityOpen && <div className="tp-in-progress-history">
          <h4>Draft Activity</h4>
          {activityError && <p className="tp-form-error" role="alert">{activityError}</p>}
          {!activity.length && !activityError && <p>No draft activity recorded yet.</p>}
          {activity.map((entry) => <div className="tp-in-progress-row" key={entry.id}>
            <div><strong>{entry.registrationNumber || "Registration number not entered"}</strong>
              <small>{entry.userName} · {entry.event} · {new Date(entry.savedAt).toLocaleString()}</small></div>
          </div>)}
          {activity.length >= (activityPage + 1) * 50 && <button type="button" className="tp-form-btn tp-form-btn-secondary"
            onClick={() => setActivityPage((page) => page + 1)}>Load more</button>}
        </div>}
      </>}
    </section>}
  </>
}
