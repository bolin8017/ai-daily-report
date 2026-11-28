// Repair known LLM-drift patterns in editorial.json before EditorialSchema
// validation, so cosmetic synthesizer variance never aborts a full daily run.
//
// Two patterns are handled:
//
//   1. `signals.predictions` (new predictions): an entry missing the
//      schema-required `text` / `resolution_date` is dropped (one entry, never
//      the whole run); an out-of-enum `status` (e.g. an invented
//      "needs_revision") is coerced to "unverifiable".
//   2. `signals.prediction_updates` (verdicts on past predictions,
//      `{id, status, note}`): an entry without a string `id` is dropped; a
//      status outside hit / miss / unclear becomes "unclear" — the ledger
//      treats that as "not settled today", so a malformed verdict can never
//      close a prediction; a missing `note` becomes "". Whether the id is real
//      is Stage 4's check (src/lib/predictions.js), not this one.
//
// Pure and in-place: mutates `editorial.signals.{predictions,prediction_updates}`,
// returning a stats object. No fs access, so it is unit-testable;
// scripts/synthesize.sh wires in the file I/O.

const VALID_STATUS = new Set(['pending', 'resolved-yes', 'resolved-no', 'unverifiable']);
const VALID_VERDICT = new Set(['hit', 'miss', 'unclear']);

/**
 * @param {object} editorial  parsed editorial.json (mutated in place)
 * @returns {{statusCoerced: number, dropped: number}}
 */
export function repairEditorial(editorial) {
  const stats = { statusCoerced: 0, dropped: 0 };

  const signals = editorial?.signals;
  if (!signals || typeof signals !== 'object') return stats;

  if (Array.isArray(signals.predictions)) {
    const out = [];
    for (const entry of signals.predictions) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.text !== 'string' || typeof entry.resolution_date !== 'string') {
        stats.dropped++;
        continue;
      }
      if (typeof entry.status === 'string' && !VALID_STATUS.has(entry.status)) {
        out.push({ ...entry, status: 'unverifiable' });
        stats.statusCoerced++;
      } else {
        out.push(entry);
      }
    }
    signals.predictions = out;
  }

  if (Array.isArray(signals.prediction_updates)) {
    const out = [];
    for (const entry of signals.prediction_updates) {
      if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') {
        stats.dropped++;
        continue;
      }
      const coerce = !VALID_VERDICT.has(entry.status);
      if (coerce) stats.statusCoerced++;
      out.push({
        ...entry,
        status: coerce ? 'unclear' : entry.status,
        note: typeof entry.note === 'string' ? entry.note : '',
      });
    }
    signals.prediction_updates = out;
  }

  return stats;
}
