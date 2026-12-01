// Store forms in IndexedDB so photo and file data URLs do not hit the small
// localStorage quota. Drafts stay on this device and are scoped to an account.
const DATABASE = "thimadu-local-drafts"
const STORE = "drafts"

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function access(key, mode, action) {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode)
    const request = action(transaction.objectStore(STORE), key)
    let result
    request.onsuccess = () => { result = request.result }
    transaction.oncomplete = () => { db.close(); resolve(result) }
    transaction.onabort = () => { db.close(); reject(transaction.error || request.error) }
    transaction.onerror = () => { db.close(); reject(transaction.error || request.error) }
  })
}

const pending = new Map()

function inOrder(key, action) {
  const previous = pending.get(key) || Promise.resolve()
  const current = previous.catch(() => {}).then(action)
  pending.set(key, current)
  current.finally(() => { if (pending.get(key) === current) pending.delete(key) }).catch(() => {})
  return current
}

export const readLocalDraft = (key) => inOrder(key, () => access(key, "readonly", (store, id) => store.get(id)))
export const saveLocalDraft = (key, draft) => inOrder(key, () => access(key, "readwrite", (store, id) => store.put(draft, id)))
export const clearLocalDraft = (key) => inOrder(key, () => access(key, "readwrite", (store, id) => store.delete(id)))

const inspectionPrefix = (owner) => `${owner}:inspection:`

export async function listPausedInspections(owner) {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const results = []
    const transaction = db.transaction(STORE, "readonly")
    const cursor = transaction.objectStore(STORE).openCursor(IDBKeyRange.bound(inspectionPrefix(owner), `${inspectionPrefix(owner)}\uffff`))
    cursor.onsuccess = () => {
      const row = cursor.result
      if (!row) return
      if (row.value?.paused) results.push({ key: row.key, reportId: row.value.reportId || null,
        registrationNumber: row.value.data?.registrationNumber || "", savedAt: row.value.savedAt,
        scanNumber: row.value.data?.scanNumber || 1 })
      row.continue()
    }
    transaction.oncomplete = () => { db.close(); resolve(results.sort((a, b) => b.savedAt - a.savedAt)) }
    transaction.onabort = () => { db.close(); reject(transaction.error) }
  })
}

export function pauseInspection(owner, sourceKey, targetKey, draft) {
  return inOrder(sourceKey, async () => {
    const db = await openDatabase()
    return new Promise((resolve, reject) => {
      let count = 0
      const transaction = db.transaction(STORE, "readwrite")
      const store = transaction.objectStore(STORE)
      const cursor = store.openCursor(IDBKeyRange.bound(inspectionPrefix(owner), `${inspectionPrefix(owner)}\uffff`))
      cursor.onsuccess = () => {
        const row = cursor.result
        if (row) {
          if (row.value?.paused && row.key !== targetKey) count += 1
          row.continue()
        } else if (count >= 10) {
          transaction.abort()
          reject(new Error("You can keep up to 10 inspections in progress. Finish or remove one first."))
        } else {
          store.put({ ...draft, paused: true }, targetKey)
          if (sourceKey !== targetKey) store.delete(sourceKey)
        }
      }
      transaction.oncomplete = () => { db.close(); resolve(targetKey) }
      transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Could not save this inspection.")) }
    })
  })
}
