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
