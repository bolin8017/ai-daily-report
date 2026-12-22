// The two operator debug tools. Both used to answer with something that looked
// like a result and was not (review 2026-12-22, doc-10).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-scripts-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('sim-section-condense.mjs', () => {
  it('replays all three section files, not only the pulse one', () => {
    const now = new Date().toISOString();
    const item = (source, n) => ({ source, title: `t${n}`, url: `https://x/${n}`, published: now });
    const write = (section, items) =>
      fs.writeFileSync(path.join(dir, `feeds-${section}.json`), JSON.stringify({ items }));
    write('pulse', [item('lwn', 1), item('ithome', 2)]);
    write('market', [item('ithome', 2), item('inside', 3)]);
    write('tech', [item('openai', 4)]);

    const r = spawnSync('node', ['scripts/sim-section-condense.mjs', dir], { encoding: 'utf8' });
    expect(r.stderr).toMatch(/^pulse: 2 items/m);
    expect(r.stderr).toMatch(/^market: 2 items/m);
    expect(r.stderr).toMatch(/^tech: 1 items/m);
  });
});

describe('drill-fallback.sh', () => {
  // Stands in for `node src/collect.js`: prints what the providers would see.
  const drill = (args, env = {}) => {
    fs.writeFileSync(
      path.join(dir, 'node'),
      '#!/bin/sh\necho "rsshub=$RSSHUB_URL jina=$JINA_DISABLED firecrawl=$FIRECRAWL_DISABLED"\n',
      { mode: 0o755 },
    );
    return spawnSync('bash', [path.resolve('scripts/drill-fallback.sh'), ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ...env },
    });
  };

  // With Jina up, nothing ever reaches Firecrawl. And .env turns Firecrawl off
  // by default, which would read as a dead provider.
  it('disables several providers, and leaves the one under test on', () => {
    const { stdout } = drill(['rsshub', 'jina'], { FIRECRAWL_DISABLED: '1' });
    expect(stdout).toMatch(/rsshub=\S+\.invalid jina=1 firecrawl=0/);
  });

  it('rejects an unknown provider before fetching anything', () => {
    const r = drill(['rsshub', 'jinna']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unknown provider: jinna');
    expect(r.stdout).not.toContain('rsshub=');
  });
});
