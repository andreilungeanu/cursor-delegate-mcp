/**
 * Every failure carries a `reason`, so a caller can tell "fix your arguments" from "retry"
 * without parsing prose. Errors off the wire also carry the agent's JSON-RPC `code`, and its own
 * error name (`error.data.code`) as `dataCode` when it sent one. A note goes on a new error with
 * the old one as its `cause`: a caught error may be frozen or a primitive.
 *
 * @typedef {Error & { reason?: string, code?: number, method?: string, dataCode?: string }} DelegateError
 */

/**
 * @param {string | undefined} reason
 * @param {string} message
 * @param {{ code?: number, method?: string, dataCode?: unknown, cause?: unknown }} [extra]
 * @returns {Readonly<DelegateError>}
 */
export function makeError(reason, message, { code, method, dataCode, cause } = {}) {
  /** @type {DelegateError} */
  const err = new Error(message, cause === undefined ? undefined : { cause });
  if (reason !== undefined) err.reason = reason;
  if (code !== undefined) err.code = code;
  if (method !== undefined) err.method = method;
  if (typeof dataCode === "string") err.dataCode = dataCode;
  return err;
}
