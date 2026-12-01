import { advanceAuthEpoch, apiRequest } from "./client"

export async function login(email, password) {
  const result = await apiRequest("/auth/login", { method: "POST", body: { email, password }, notifyOnUnauthorized: false })
  advanceAuthEpoch()
  // Do not show a signed-in workspace until this browser proves it sends the
  // newly set cookie back. Some older iPhone PWAs appeared to sign in and then
  // immediately fell back to the login screen on the first account check.
  try {
    let user
    try { user = await me() } catch (err) {
      if (err.status !== 401) throw err
      await new Promise((resolve) => window.setTimeout(resolve, 500))
      user = await me()
    }
    return { ...result, user }
  } catch (err) {
    throw new Error(err.status === 401
      ? "This device did not keep the sign-in cookie. Open the latest app version and try again."
      : "Could not verify sign-in. Check your connection and try again.")
  }
}

export function me() {
  return apiRequest("/auth/me", { notifyOnUnauthorized: false })
}

export function createUser(token, { email, fullName, password, role }) {
  return apiRequest("/auth/users", {
    method: "POST",
    token,
    body: { email, full_name: fullName, password, role },
  })
}

export function listUsers(token) {
  return apiRequest("/auth/users", { token })
}

export function setUserActive(token, userId, active) {
  return apiRequest(`/auth/users/${userId}/${active ? "activate" : "deactivate"}`, {
    method: "PATCH",
    token,
  })
}

export function deleteUser(token, userId) {
  return apiRequest(`/auth/users/${userId}`, { method: "DELETE", token })
}

export function changePassword(token, { currentPassword, newPassword }) {
  return apiRequest("/auth/change-password", {
    method: "PATCH",
    token,
    body: { current_password: currentPassword, new_password: newPassword },
  })
}

export function changeName(token, fullName) {
  return apiRequest("/auth/me/name", {
    method: "PATCH",
    token,
    body: { full_name: fullName },
  })
}


export function requestPasswordOtp({ token, email }) {
  return apiRequest(token ? "/auth/password-otp" : "/auth/forgot-password", {
    method: "POST",
    token,
    body: token ? undefined : { email },
  })
}

export function resetPasswordWithOtp({ token, email, otp, newPassword, challengeId }) {
  return apiRequest(token ? "/auth/change-password-with-otp" : "/auth/reset-password", {
    method: "POST",
    token,
    body: { ...(token ? {} : { email }), otp, challenge_id: challengeId, new_password: newPassword },
  })
}

export async function logout() {
  const result = await apiRequest("/auth/logout", { method: "POST" })
  advanceAuthEpoch()
  return result
}
