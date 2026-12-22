// Renders the 訊號 tab partial on its own: the site build only shows that it
// compiles, not that its numbers match the cards below them.

import path from 'node:path';
import nunjucks from 'nunjucks';
import { describe, expect, it } from 'vitest';

const env = new nunjucks.Environment(
  new nunjucks.FileSystemLoader(path.resolve(import.meta.dirname, '../site/_includes')),
  { autoescape: true },
);
const render = (signals) => env.render('v2/section-signals.njk', { report: { signals } });
const prediction = (id) => ({ id, text: `t ${id}`, resolution_date: '2026-12-31' });

describe('訊號 tab', () => {
  // 2026-12-21 said 「1 項」 above 13 cards (review 2026-12-22, rpt-27).
  it('counts resolved and new predictions together', () => {
    const verdict = (id) => ({ ...prediction(id), status: 'hit', note: 'n' });
    const updates = [verdict('a'), verdict('b')];
    expect(render({ predictions: [prediction('c')], prediction_updates: updates })).toContain(
      '3 項',
    );
    expect(render({ predictions: [prediction('c')] })).toContain('1 項');
    expect(render({ predictions: [], prediction_updates: updates })).toContain('2 項');
  });

  // The number used to be one the model made up (review 2026-12-22, rpt-22).
  it('counts the sources a focus card links to, whatever the model wrote', () => {
    const card = (extra) => ({ focus: [{ id: 'f', title: 't', ...extra }], predictions: [] });
    expect(render(card({ cross_source: 5, source_links: ['x', 'y'] }))).toMatch(
      /跨來源：<\/em>2 則/,
    );
    expect(render(card({ cross_source: 5, source_links: ['x'] }))).not.toContain('跨來源');
    expect(render(card({ cross_source: 5 }))).not.toContain('跨來源');
  });
});
