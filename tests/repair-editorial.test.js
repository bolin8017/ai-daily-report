// Unit tests for src/lib/repair-editorial.js — softens known synthesizer drift
// before EditorialSchema validation so cosmetic variance never aborts a full
// daily run. The 2026-05-27 run aborted when 43/43 malformed prediction_updates
// hit EditorialSchema unrepaired.
//
// Two lists, two shapes: `predictions` are new PredictionItems;
// `prediction_updates` are {id, status, note} verdicts on past predictions.

import { describe, expect, it } from 'vitest';
import { repairEditorial } from '../src/lib/repair-editorial.js';
import { EditorialSchema } from '../src/schemas/editorial.js';

const NOTHING = { statusCoerced: 0, dropped: 0, nullsRemoved: 0, idsAssigned: 0, countsFixed: 0 };

function baseEditorial(signalsOverride = {}) {
  return {
    schema_version: '2.1-editorial',
    date: '2026-05-27',
    theme: 'ai-builder',
    lead: { html: '<p>lead</p>' },
    signals: {
      focus: [{ id: 'sig.focus.0', title: 's', body: 'b', audience: 'general' }],
      predictions: [
        {
          id: 'pred-new',
          text: 'a fresh prediction',
          resolution_date: '2026-12-31',
          status: 'pending',
        },
      ],
      prediction_updates: [],
      ...signalsOverride,
    },
  };
}

describe('repairEditorial — predictions', () => {
  it('drops a new prediction missing text/resolution_date rather than aborting the run', () => {
    const ed = baseEditorial({ predictions: [{ id: 'ghost', status: 'pending' }] });
    const stats = repairEditorial(ed);
    expect(stats.dropped).toBe(1);
    expect(ed.signals.predictions).toHaveLength(0);
    expect(() => EditorialSchema.parse(ed)).not.toThrow();
  });

  it('coerces an unknown status enum to unverifiable on an otherwise-complete entry', () => {
    const ed = baseEditorial({
      predictions: [
        {
          id: 'pred-a',
          text: 'A happens by date',
          resolution_date: '2026-09-30',
          status: 'needs_revision',
        },
      ],
    });
    const stats = repairEditorial(ed);
    expect(stats.statusCoerced).toBe(1);
    expect(ed.signals.predictions[0].status).toBe('unverifiable');
  });

  it('leaves a complete entry untouched (idempotent — no clobber of LLM text)', () => {
    const ed = baseEditorial();
    const before = structuredClone(ed);
    const stats = repairEditorial(ed);
    expect(stats).toEqual(NOTHING);
    expect(ed).toEqual(before);
  });
});

// Each of these used to reject the whole editorial and cost another synthesis
// (review 2026-12-22, rpt-21).
describe('repairEditorial — small slips', () => {
  it('reads null as absent, wherever it stands', () => {
    const ed = baseEditorial({ sleeper: null, contrarian: { title: 'c', evidence: null } });
    ed.signals.focus[0].mechanism = null;
    ed.signals.focus[0].source_links = ['tech.models.0', null];
    expect(repairEditorial(ed).nullsRemoved).toBe(4);
    expect(ed.signals).not.toHaveProperty('sleeper');
    expect(ed.signals.focus[0].source_links).toEqual(['tech.models.0']);
    expect(EditorialSchema.safeParse(ed).success).toBe(true);
  });

  it('reads a null list of predictions as an empty one', () => {
    const ed = baseEditorial({ predictions: null });
    repairEditorial(ed);
    expect(EditorialSchema.parse(ed).signals.predictions).toEqual([]);
  });

  it('numbers a prediction that has no id, without reusing one', () => {
    const p = { text: 't', resolution_date: '2026-12-31' };
    const ed = baseEditorial({ predictions: [{ ...p, id: 'pred-2' }, { ...p }, { ...p, id: '' }] });
    expect(repairEditorial(ed).idsAssigned).toBe(2);
    expect(ed.signals.predictions.map((e) => e.id)).toEqual(['pred-2', 'pred-1', 'pred-3']);
    expect(EditorialSchema.safeParse(ed).success).toBe(true);
  });

  it('reads a cross_source count written as text, and drops one that is no number', () => {
    const ed = baseEditorial({ sleeper: { title: 's', cross_source: 'several' } });
    ed.signals.focus[0].cross_source = '4';
    repairEditorial(ed);
    expect(ed.signals.focus[0].cross_source).toBe(4);
    expect(ed.signals.sleeper).toEqual({ title: 's' });
  });
});

describe('repairEditorial — prediction_updates', () => {
  it('keeps a well-formed verdict as is', () => {
    const update = { id: '2026-03-01:pred-a', status: 'hit', note: '已發布' };
    const ed = baseEditorial({ prediction_updates: [update] });
    expect(repairEditorial(ed)).toEqual(NOTHING);
    expect(ed.signals.prediction_updates).toEqual([update]);
    expect(() => EditorialSchema.parse(ed)).not.toThrow();
  });

  it('turns an out-of-enum status into unclear, never into a verdict', () => {
    const ed = baseEditorial({
      prediction_updates: [
        { id: 'a', status: 'resolved-yes', note: 'n' },
        { id: 'b', note: 'n' },
      ],
    });
    expect(repairEditorial(ed).statusCoerced).toBe(2);
    expect(ed.signals.prediction_updates.map((u) => u.status)).toEqual(['unclear', 'unclear']);
    expect(() => EditorialSchema.parse(ed)).not.toThrow();
  });

  it('fills a missing note and drops an entry without an id', () => {
    const ed = baseEditorial({
      prediction_updates: [{ id: 'a', status: 'miss' }, { status: 'hit', note: 'n' }, null],
    });
    expect(repairEditorial(ed)).toMatchObject({ dropped: 1, nullsRemoved: 1 });
    expect(ed.signals.prediction_updates).toEqual([{ id: 'a', status: 'miss', note: '' }]);
    expect(() => EditorialSchema.parse(ed)).not.toThrow();
  });
});
