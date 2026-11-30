import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { approveClientProfile, deleteClientProfile, getClientProfile, getFinalizedClientProfile, listClientProfiles } from "../../../api/clients"
import { downloadClientProfilePdf } from "./downloadClientProfile"
import ClientProfileForm from "./ClientProfileForm"
import { confirmDialog } from "../../../components/ConfirmDialog"
import ApprovedBy from "../../../components/ApprovedBy"

const ROLE_LABELS = { ceo: "CEO", admin: "Admin", accountant: "Accountant", technician: "Technician" }

// pending_ceo now means "waiting for every role with the Approve tick";
// waiting_for lists the roles still to approve.
function statusLabel(p) {
  if (p.status === "approved") return "Approved"
  if (p.status === "pending_owner" || !p.waiting_for?.length) return "Awaiting Owner"
  return `Awaiting ${p.waiting_for.map((r) => ROLE_LABELS[r] || r).join(", ")}`
}

const STATUS_CLASSES = {
  pending_ceo: "tp-report-status-pending",
  pending_owner: "tp-report-status-modifications",
  approved: "tp-report-status-checked",
}

function departmentPeople(p) {
  return [
    ["Marketing", p.marketing_person_name],
    ["Technical", p.technical_person_name],
    ["Purchasing", p.purchasing_person_name],
  ].filter(([, name]) => name && name !== "N/A")
}

// `can(permission)` says which actions the signed-in role may use; the owner
// panel leaves it out, giving full access.
const allowAll = () => true

// awaitingMe: the Profile Approvals view — only profiles waiting for this user's approval.
export default function ClientProfiles({ token, role, draftOwner, can = allowAll, awaitingMe = false, title = "Client Profiles", emptyLabel }) {
  const requestNumber = useRef(0)
  const [page, setPage] = useState(0)
  const [profiles, setProfiles] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [showForm, setShowForm] = useState(false)
  const [search, setSearch] = useState("")
  const [openProfile, setOpenProfile] = useState(null)
  const [openMode, setOpenMode] = useState("view")
  const [openLoadError, setOpenLoadError] = useState("")
  const [actionError, setActionError] = useState("")
  const [headerBottom, setHeaderBottom] = useState(0)
  // id + action ("delete" / "approve") of the row whose request is in flight.
  const [busy, setBusy] = useState(null)
  const [downloadingId, setDownloadingId] = useState(null)
  const [downloadProgress, setDownloadProgress] = useState("")

  // `silent` refreshes keep the table on screen instead of flashing "Loading…".
  async function refresh(q, { silent = false } = {}) {
    if (!silent) setLoading(true)
    const requestId = ++requestNumber.current
    setError("")
    try {
      const data = await listClientProfiles(token, q, page, { awaitingMe })
      if (requestId === requestNumber.current) setProfiles(data)
    } catch (err) {
      if (requestId === requestNumber.current) setError(err.message || "Could not load client profiles.")
    } finally {
      if (!silent && requestId === requestNumber.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (!token) return
    const timer = setTimeout(() => refresh(search), 300)
    return () => { clearTimeout(timer); requestNumber.current += 1 }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, search, page, awaitingMe])

  useLayoutEffect(() => {
    if (!showForm && !openProfile) return
    const header = document.querySelector(".od-app .od-greeting")
    if (!header) return
    const update = () => setHeaderBottom(Math.max(0, Math.ceil(header.getBoundingClientRect().bottom)))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(header)
    window.addEventListener("resize", update)
    window.addEventListener("scroll", update, { passive: true })
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", update)
      window.removeEventListener("scroll", update)
    }
  }, [showForm, openProfile])

  function handleCreated() {
    setShowForm(false)
    refresh(search, { silent: true })
  }

  function handleUpdated() {
    setOpenProfile(null)
    refresh(search, { silent: true })
  }

  async function openProfileIn(id, mode) {
    setOpenLoadError("")
    try {
      setOpenProfile(await getClientProfile(token, id))
      setOpenMode(mode)
    } catch (err) {
      setOpenLoadError(err.message || "Could not load client profile.")
    }
  }

  async function handleApprove(id) {
    setActionError("")
    setBusy({ id, action: "approve" })
    try {
      await approveClientProfile(token, id)
      // Reload: the profile may now wait on someone else, or leave the approvals list.
      await refresh(search, { silent: true })
    } catch (err) {
      setActionError(err.message || "Could not approve client profile.")
    } finally {
      setBusy(null)
    }
  }

  async function handleDelete(id) {
    const confirmed = await confirmDialog({
      title: "Delete client profile?",
      message: "This cannot be undone.",
      confirmLabel: "Delete",
      danger: true,
    })
    if (!confirmed) return
    setActionError("")
    setBusy({ id, action: "delete" })
    try {
      await deleteClientProfile(token, id)
      setProfiles((prev) => prev.filter((p) => p.id !== id))
    } catch (err) {
      setActionError(err.message || "Could not delete client profile.")
    } finally {
      setBusy(null)
    }
  }

  async function handleDownload(id) {
    setActionError("")
    setDownloadingId(id)
    setDownloadProgress("Preparing PDF…")
    try {
      const profile = await getFinalizedClientProfile(token, id)
      await downloadClientProfilePdf(profile, setDownloadProgress)
    } catch (err) {
      setActionError(err.message || "Could not download the finalized client profile.")
    } finally {
      setDownloadingId(null)
      setDownloadProgress("")
    }
  }

  return (
    <div>
      {!awaitingMe && !showForm && can("clients.create") && (
        <button type="button" className="tp-inspection-btn" onClick={() => setShowForm(true)}>
          + Create Client Profile
        </button>
      )}

      {actionError && <div className="tp-form-error">{actionError}</div>}

      {openLoadError && <div className="tp-form-error">{openLoadError}</div>}

      {showForm && (
        <div className="cp-form-overlay" style={{ "--cp-header-bottom": `${headerBottom}px` }}>
          <ClientProfileForm token={token} draftOwner={draftOwner} onClose={() => setShowForm(false)} onCreated={handleCreated} />
        </div>
      )}

      {openProfile && (
        <div className="cp-form-overlay" style={{ "--cp-header-bottom": `${headerBottom}px` }}>
          <ClientProfileForm
            token={token}
            profile={openProfile}
            readOnly={openMode === "view"}
            onClose={() => setOpenProfile(null)}
            onUpdated={handleUpdated}
          />
        </div>
      )}

      <div className="tp-card">
        <div className="tp-card-head">
          <div className="tp-card-title">{title}</div>
        </div>

        <div className="cp-search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="7" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            type="text"
            placeholder="Search by client name, phone, NIC, vehicle number, chassis, country…"
            value={search}
            onChange={(e) => { setPage(0); setSearch(e.target.value) }}
          />
        </div>

        {loading && <p>Loading client profiles…</p>}
        {error && <div className="tp-form-error">{error}</div>}

        {!loading && !error && (
          <table className="tp-table">
            <thead>
              <tr>
                <th>Local Client</th>
                <th>Foreign Client</th>
                <th>NIC</th>
                <th>Vehicle No.</th>
                <th>Chassis No.</th>
                <th>Department</th>
                <th>Status</th>
                <th>Created</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {profiles.length === 0 && (
                <tr>
                  <td colSpan={9} className="tp-muted">
                    {search
                      ? "No client profiles match your search."
                      : emptyLabel || "No client profiles yet."}
                  </td>
                </tr>
              )}
              {profiles.map((p) => {
                const canEdit = can("clients.edit") && (role === "owner" || role === "ceo" || p.status !== "approved")
                // Every role with the Approve tick approves first; the owner gives the final approval.
                const canApprove =
                  can("clients.approve") &&
                  (role === "owner" ? p.status === "pending_owner" : (p.waiting_for || []).includes(role))
                return (
                  <tr key={p.id}>
                    <td>
                      {p.has_local_client ? (
                        <>
                          {p.local_client_name}
                          {p.local_client_phone ? <div className="tp-muted">{p.local_client_phone}</div> : null}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {p.has_foreign_client ? (
                        <>
                          {p.foreign_client_name}
                          {p.foreign_client_country ? ` (${p.foreign_client_country})` : ""}
                          {p.foreign_client_phone ? <div className="tp-muted">{p.foreign_client_phone}</div> : null}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="tp-muted">{p.previous_owner_nic || "—"}</td>
                    <td>{p.vehicle_number || "—"}</td>
                    <td className="tp-muted">{p.chassis_number || "—"}</td>
                    <td className="tp-muted">
                      {departmentPeople(p).map(([dept, name]) => (
                        <div key={dept}>
                          {dept}: {name}
                        </div>
                      ))}
                      {departmentPeople(p).length === 0 && "—"}
                    </td>
                    <td>
                      <span className={`tp-report-status ${STATUS_CLASSES[p.status] || ""}`}>
                        {statusLabel(p)}
                      </span>
                      <ApprovedBy approvals={p.role_approvals} />
                    </td>
                    <td className="tp-muted">{new Date(p.created_at).toLocaleDateString()}</td>
                    <td>
                      <div className="tp-reports-actions">
                        <button type="button" className="tp-reports-btn" onClick={() => openProfileIn(p.id, "view")}>
                          View
                        </button>
                        {canEdit && (
                          <button type="button" className="tp-reports-btn" onClick={() => openProfileIn(p.id, "edit")}>
                            Edit
                          </button>
                        )}
                        {canApprove && (
                          <button
                            type="button"
                            className="tp-reports-btn tp-reports-btn-checked"
                            disabled={busy?.id === p.id}
                            onClick={() => handleApprove(p.id)}
                          >
                            {busy?.id === p.id && busy.action === "approve" ? (
                              <>
                                <span className="tp-btn-spinner" aria-hidden="true" />
                                Approving…
                              </>
                            ) : (
                              "Approve"
                            )}
                          </button>
                        )}
                        {can("clients.delete") && (
                          <button
                            type="button"
                            className="tp-reports-btn tp-reports-btn-danger"
                            disabled={busy?.id === p.id}
                            onClick={() => handleDelete(p.id)}
                          >
                            {busy?.id === p.id && busy.action === "delete" ? (
                              <>
                                <span className="tp-btn-spinner" aria-hidden="true" />
                                Deleting…
                              </>
                            ) : (
                              "Delete"
                            )}
                          </button>
                        )}
                        {p.status === "approved" && can("clients.view") && (
                          <button
                            type="button"
                            className="tp-reports-btn cp-download-btn"
                            disabled={downloadingId !== null}
                            onClick={() => handleDownload(p.id)}
                            title="Download finalized client profile PDF"
                          >
                            {downloadingId === p.id ? downloadProgress || "Preparing PDF…" : "Download PDF"}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
