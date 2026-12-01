import { lazy, Suspense, useEffect, useRef, useState } from "react"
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

const pause = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms))

async function loadSession() {
  let lastError
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try { return await me() } catch (err) {
      lastError = err
      if (attempt < 2) await pause(err.status === 401 ? 500 : 750 * (attempt + 1))
    }
  }
  throw lastError
}

function App() {
  const [session, setSession] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [sessionNotice, setSessionNotice] = useState("")
  const [startupError, setStartupError] = useState("")
  const [retrySession, setRetrySession] = useState(0)
  const checkingUnauthorized = useRef(false)

  useEffect(() => {
    let active = true
    // Remove credentials saved by older versions. Sessions now use an HttpOnly cookie.
    try { localStorage.removeItem("thimadu_session") } catch { /* Storage may be disabled. */ }
    const expired = async () => {
      if (checkingUnauthorized.current) return
      checkingUnauthorized.current = true
      // A 401 from an old in-flight request can arrive after a new login.
      // Confirm the current cookie twice before clearing the new session.
      const epoch = currentAuthEpoch()
      try {
        let user
        try { user = await me() } catch (err) {
          if (err.status !== 401) return
          await pause(800)
          user = await me()
        }
        if (active && epoch === currentAuthEpoch()) {
          const next = toSession(user)
          setSession(previous => previous && (sameSessionAccess(previous, next) ? previous : next))
        }
      } catch (err) {
        if (active && epoch === currentAuthEpoch() && err.status === 401) {
          setSession(null)
          setError("")
          setSessionNotice(err.message === "Not authenticated."
            ? "This device did not send its sign-in cookie. Please sign in again."
            : "Your session expired or was ended. Please sign in again.")
        }
      } finally { checkingUnauthorized.current = false }
    }
    window.addEventListener("thimadu:unauthorized", expired)
    loadSession().then(user => {
      if (active) setSession(toSession(user))
    }).catch((err) => {
      if (active && err.status !== 401) setStartupError("Could not check your session. Check your connection and retry.")
    }).finally(() => { if (active) setLoading(false) })
    return () => {
      active = false
      window.removeEventListener("thimadu:unauthorized", expired)
    }
  }, [retrySession])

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
    const accessRefresh = window.setInterval(refresh, 5 * 60 * 1000)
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
  if (startupError && !session) return <div role="alert" className="tp-form-error">
    {startupError} <button type="button" onClick={() => {
      setStartupError("")
      setLoading(true)
      setRetrySession((value) => value + 1)
    }}>Retry</button>
  </div>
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
