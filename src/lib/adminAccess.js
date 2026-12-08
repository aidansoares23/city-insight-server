/**
 * Whether a signed-in user may use the admin tools: their email must be on the
 * ADMIN_EMAILS allowlist and must not be marked unverified by Google.
 * @param {{ email?: string|null, emailVerified?: boolean }|null|undefined} user
 * @param {Set<string>} allowlist lowercase emails
 */
function isAdminUser(user, allowlist) {
  const email = String(user?.email || "").trim().toLowerCase();
  if (!email || !allowlist?.size) return false;
  if (user?.emailVerified === false) return false;
  return allowlist.has(email);
}

module.exports = { isAdminUser };
