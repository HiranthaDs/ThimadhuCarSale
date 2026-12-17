import { useEffect, useId } from "react"
import { confirmDialog } from "./ConfirmDialog"

// Forms that currently hold unsaved entries: id -> what would be lost.
const dirtyForms = new Map()
const discardTasks = new Set()
const notifyDirtyForms = () => window.dispatchEvent(new Event("thimadu:unsaved-changes"))

export const hasUnsavedChanges = () => dirtyForms.size > 0

export function registerDiscardTask(task) {
  discardTasks.add(task)
  return () => discardTasks.delete(task)
}

async function discardOpenForms({ preserveInspectionDrafts = false } = {}) {
  try {
    await Promise.all([...discardTasks].map((task) => task()))
  } catch {
    return false
  }
  window.dispatchEvent(new CustomEvent("thimadu:discard-unsaved", { detail: { preserveInspectionDrafts } }))
  dirtyForms.clear()
  notifyDirtyForms()
  return true
}

// Closing or refreshing the browser tab: the browser shows its own "Leave site?" prompt.
window.addEventListener("beforeunload", (e) => {
  if (dirtyForms.size === 0) return
  e.preventDefault()
  e.returnValue = ""
})

// A form calls this with whether it has unsaved entries; leaving the page or
// closing the form then asks first (see confirmDiscard).
export function useUnsavedChanges(isDirty, label) {
  const id = useId()
  useEffect(() => {
    if (!isDirty) return undefined
    dirtyForms.set(id, label)
    notifyDirtyForms()
    return () => { dirtyForms.delete(id); notifyDirtyForms() }
  }, [id, isDirty, label])
}

// Resolves true when it's fine to close: nothing is unsaved, or the user chose
// to discard it. Use before anything that would close an open form.
export async function confirmDiscard() {
  if (dirtyForms.size === 0) return true
  const label = [...dirtyForms.values()][0]
  const inspection = label === "inspection report"
  const discard = await confirmDialog({
    title: inspection ? "Save inspection to In Progress?" : `Discard this ${label}?`,
    message: inspection ? "Your current answers will be saved before leaving this form."
      : "Everything you've entered will be lost.",
    confirmLabel: inspection ? "Save to In Progress" : "Discard",
    cancelLabel: "Keep editing",
    danger: !inspection,
  })
  return discard ? discardOpenForms({ preserveInspectionDrafts: inspection }) : false
}

// The form's ✕ button: always asks, even before anything has been entered.
export async function confirmCloseForm(label) {
  const unsaved = dirtyForms.size > 0
  const inspection = label === "inspection report"
  const close = await confirmDialog({
    title: inspection ? "Save inspection to In Progress?" : `Close this ${label}?`,
    message: inspection ? "Your current answers will be saved before leaving this form."
      : unsaved ? "Everything you've entered will be lost." : "You can open it again at any time.",
    confirmLabel: inspection ? "Save to In Progress" : "Close",
    cancelLabel: "Keep editing",
    danger: unsaved && !inspection,
  })
  return close ? discardOpenForms({ preserveInspectionDrafts: inspection }) : false
}

// Logging out: always asks, and warns about unsaved entries in the same popup.
export async function confirmLogout() {
  const unsaved = dirtyForms.size > 0
  const inspectionOpen = [...dirtyForms.values()].includes("inspection report")
  const logout = await confirmDialog({
    title: "Are you sure you want to log out?",
    message: unsaved
      ? inspectionOpen ? "Your open inspection will be saved to In Progress before logout."
        : "You have unsaved entries in an open form. They will be lost."
      : "You'll need to sign in again to continue.",
    confirmLabel: "Log out",
    cancelLabel: "Cancel",
    danger: unsaved,
  })
  return logout ? discardOpenForms({ preserveInspectionDrafts: inspectionOpen }) : false
}
