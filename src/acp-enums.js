// ACP v1 plan entry values, shared by delegate.js's sanitizer and the output shape so the two
// cannot drift. Grok Build sends its todo list as plan entries.

export const PLAN_PRIORITIES = /** @type {const} */ (["high", "medium", "low"]);

export const PLAN_STATUSES = /** @type {const} */ (["pending", "in_progress", "completed"]);
