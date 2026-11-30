import { lazy, Suspense, useEffect, useState } from "react"
import Login from "./pages/Login"
const OwnerPanel = lazy(() => import("./pages/OwnerPanel"))
const StaffPanel = lazy(() => import("./pages/StaffPanel"))
import { me, logout } from "./api/auth"
import { currentAuthEpoch } from "./api/client"
import { confirmLogout } from "./components/unsavedChanges"
import "./components/pwaInstallPrompt"

// The CEO uses the owner panel, limited to what the owner allows in Customize.
// Every other role uses the staff panel, shaped by the same permissions.
const panels = { owner: OwnerPanel, ceo: OwnerPanel }

function toSession(user) {
  return { role: user.role, username: user.email, fullName: user.full_name, permissions: user.permissions || [] }
}

function sameSessionAccess(previous, next) {
  if (!previous || previous.role !== next.role || previous.fullName !== next.fullName) return false
  const before = [...previous.permissions].sort()
  const after = [...next.permissions].sort()
  return before.length === after.length && before.every((permission, index) => permission === after[index])
}

function App() {
  const [session, setSession] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [sessionNotice, setSessionNotice] = useState("")

  useEffect(() => {
    let active = true
    // Remove credentials saved by older versions. Sessions now use an HttpOnly cookie.
    try { localStorage.removeItem("thimadu_session") } catch { /* Storage may be disabled. */ }
    const expired = () => {
      // A 401 from an old in-flight request can arrive after a new login.
      // Confirm the current cookie before clearing the new session.
      const epoch = currentAuthEpoch()
      me().then(user => {
        if (active && epoch === currentAuthEpoch()) {
          const next = toSession(user)
          setSession(previous => previous && (sameSessionAccess(previous, next) ? previous : next))
        }
      }).catch(err => {
        if (active && epoch === currentAuthEpoch() && err.status === 401) {
          setSession(null)
          setError("")
          setSessionNotice("Your session ended. Please sign in again.")
        }
      })
    }
    window.addEventListener("thimadu:unauthorized", expired)
    me().then(user => {
      if (active) setSession(toSession(user))
    }).catch(() => {}).finally(() => { if (active) setLoading(false) })
    return () => {
      active = false
      window.removeEventListener("thimadu:unauthorized", expired)
    }
  }, [])

  const hasSession = Boolean(session)
  useEffect(() => {
    if (!hasSession) return
    let active = true
    // Pick up permission changes the owner made while this tab was in the background.
    const refresh = () => {
      if (document.visibilityState !== "visible") return
      me().then(user => {
        if (!active) return
        const next = toSession(user)
        setSession(previous => previous && (sameSessionAccess(previous, next) ? previous : next))
      }).catch(err => {
        if (active && err.status === 401) {
          window.dispatchEvent(new CustomEvent("thimadu:unauthorized"))
        }
      })
    }
    refresh()
    document.addEventListener("visibilitychange", refresh)
    const accessRefresh = window.setInterval(refresh, 15000)
    return () => {
      active = false
      document.removeEventListener("visibilitychange", refresh)
      window.clearInterval(accessRefresh)
    }
  }, [hasSession])

  async function handleLogout() {
    if (!(await confirmLogout())) return
    try {
      await logout()
      setSession(null)
      setError("")
      setSessionNotice("")
    } catch (err) {
      setError(`Could not sign out: ${err.message}`)
    }
  }

  if (loading) return <p role="status">Loading your account...</p>
  if (!session) return <Login notice={sessionNotice} onLogin={(user) => { setSessionNotice(""); setSession(toSession(user)) }} />
  const ActivePanel = panels[session.role] ?? StaffPanel
  return <>
    {error && <div role="alert">{error}</div>}
    {/* Panels use this flag for an authenticated view; it contains no credential. */}
    <Suspense fallback={<p role="status">Loading workspace...</p>}>
    <ActivePanel role={session.role} permissions={session.permissions} username={session.fullName || session.username}
      draftOwner={session.username} token={true} onLogout={handleLogout} onNameChanged={(user) => setSession(toSession(user))} />
    </Suspense>
  </>
}

export default App
