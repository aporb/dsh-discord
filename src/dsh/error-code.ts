/**
 * Stable diagnostic code for a failure.
 *
 * Diagnostics must never log `String(cause)` or `cause.message`: Node fs and
 * host-RPC error messages embed absolute paths (e.g. "ENOENT: no such file or
 * directory, open '/…/…'"), and these plugins log locally. A code identifies
 * the failure class (`ENOENT`, `EACCES`, …) without the path; anything without
 * a usable string code degrades to `'error'`.
 *
 * Shared by deliverable file delivery and the session-root resolver so there
 * is exactly one implementation (HY-2), not a second helper.
 */
export function errorCode(cause: unknown): string {
  if (typeof cause !== 'object' || cause === null) return 'error'
  const code = (cause as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : 'error'
}
