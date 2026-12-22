// The record of reports still owed to the `data` branch: a day is added before
// its first push and struck off after a successful one (publish.js). Its own
// module so that the production runner can read it without loading the schemas.

import { readFileSync, rmSync } from 'node:fs';
import { atomicWriteFileSync } from '../lib/fs-atomic.js';

export const UNPUBLISHED_PATH = 'data/unpublished.json';

/** @returns {string[]} YYYY-MM-DD, oldest first */
export function unpublishedDays(file = UNPUBLISHED_PATH) {
  try {
    return JSON.parse(readFileSync(file, 'utf8')).dates;
  } catch {
    return [];
  }
}

export function setUnpublished(dates, file = UNPUBLISHED_PATH) {
  if (dates.length === 0) rmSync(file, { force: true });
  else atomicWriteFileSync(file, `${JSON.stringify({ dates })}\n`);
}
