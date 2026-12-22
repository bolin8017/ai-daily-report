/**
 * Remove every null from a parsed LLM reply, in place: object keys that hold
 * null and null list entries. A model writes null for "I have nothing here",
 * which is what leaving the key out means to the schemas.
 *
 * @param {unknown} value
 * @returns {number} how many were removed
 */
export function dropNulls(value) {
  if (value === null || typeof value !== 'object') return 0;
  let removed = 0;
  if (Array.isArray(value)) {
    const kept = value.filter((v) => v !== null);
    removed = value.length - kept.length;
    value.splice(0, value.length, ...kept);
  } else {
    for (const [key, v] of Object.entries(value)) {
      if (v !== null) continue;
      delete value[key];
      removed++;
    }
  }
  for (const v of Object.values(value)) removed += dropNulls(v);
  return removed;
}
