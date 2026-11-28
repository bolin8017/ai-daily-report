---
paths:
  - "src/**/*.js"
  - "eleventy.config.js"
---

# Node.js source conventions

## Module system

- ESM only (`"type": "module"` in package.json). Use `import`/`export`, never `require()`
- `__dirname` equivalent: `path.dirname(fileURLToPath(import.meta.url))`
- Node built-ins use the `node:` prefix: `import fs from 'node:fs'`

## Formatting (Biome)

- 2-space indent, single quotes, semicolons always, trailing commas
- Line width 100 (see `biome.json`)
- Run `npm run lint` / `npm run format` before committing JS changes

## Fetcher provider pattern

Providers in `src/fetchers/providers/` are importable functions, not CLIs (only `src/fetchers/miniflux.js` has a CLI mode: `node src/fetchers/miniflux.js [--health]`):

1. Export a named async function (e.g., `githubSearchApiProvider`) that returns `{ ok: boolean, items: Array, ...meta }`
2. At the bottom, register it: `defineProvider('<name>', fn)` from `src/fetchers/providers/_registry.js`
3. The function never calls `process.stdout.write` or `process.exit`; failures are `{ ok: false, items: [], error }`

When adding a new provider, add a side-effect import in `src/collect.js`; `src/fetchers/run-all.js` runs the registered chains in parallel.

To run one provider standalone, write a throwaway `.mjs` that imports the exported function and prints the result, and run it with `node --env-file=.env` (providers do not load `.env` themselves; `scripts/run.sh` does):

```js
import { githubSearchApiProvider } from './src/fetchers/providers/github-search-api.js';
console.log(JSON.stringify(await githubSearchApiProvider({}, {}), null, 2));
```

Pass the `(config, ctx)` that provider reads; some ignore both.

## Condense dual-mode pattern

`src/lib/condense.js` exports `condenseAll()` for in-process use and detects `isMain` for standalone file-in/file-out mode. Same separation: the export never touches `process`.

## Error handling

- Top-level `main().catch(...)` with `process.exit(1)` in entry scripts (collect.js)
- Fetchers: individual failures are `{ ok: false, items: [], error: msg }`, not thrown
- `runAll()` tolerates a fraction of sources failing — `src/collect.js` passes `minHealthy: Math.ceil(sources.length / 3)`; failures are recorded in `metadata.degraded`

## Schema-first development

When changing data shapes:
1. Update the Zod schema in `src/schemas/` first
2. Update the prompts under `themes/<ACTIVE_THEME>/` (`synthesizer.md`, `sections/<id>/curator.md`) if the field is agent-produced
3. Update 11ty templates (`site/_includes/`) if the field is rendered
4. Run `npm test` to verify schema fixtures still pass
