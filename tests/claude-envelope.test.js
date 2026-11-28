import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractJsonText, parseEnvelope, resolvedModel } from '../src/lib/claude-envelope.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sample = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/claude-envelope-sample.json'), 'utf8'),
);

describe('parseEnvelope', () => {
  it('maps a success envelope to a normalized stage-usage record', () => {
    const rec = parseEnvelope(sample, 'curate.market');
    expect(rec).toEqual({
      stage: 'curate.market',
      cost_usd: 0.0123,
      duration_ms: 18342,
      num_turns: 6,
      input_tokens: 41280,
      output_tokens: 1840,
      cache_read_tokens: 38000,
      cache_creation_tokens: 0,
      is_error: false,
      session_id: 'a1b2c3d4-0000-4000-8000-000000000000',
    });
  });

  it('returns a minimal error record for null/garbage input', () => {
    expect(parseEnvelope(null, 'synthesize')).toEqual({ stage: 'synthesize', is_error: true });
  });

  it('omits fields that are absent rather than emitting undefined', () => {
    const rec = parseEnvelope({ num_turns: 2 }, 'faithfulness');
    expect(rec).toEqual({ stage: 'faithfulness', num_turns: 2 });
  });
});

describe('resolvedModel', () => {
  it('reads the id an alias resolved to from modelUsage', () => {
    const env = { modelUsage: { 'claude-haiku-5-5': { outputTokens: 4 } } };
    expect(resolvedModel(env)).toBe('claude-haiku-5-5');
    expect(parseEnvelope(env, 'curate.pulse').model).toBe('claude-haiku-5-5');
  });

  it('picks the model that wrote the most output when several are listed', () => {
    const env = {
      modelUsage: {
        'claude-fable-5-2': { outputTokens: 900 },
        'claude-sonnet-5-5': { outputTokens: 28000 },
      },
    };
    expect(resolvedModel(env)).toBe('claude-sonnet-5-5');
  });

  it('is undefined when the envelope names no model', () => {
    expect(resolvedModel(null)).toBeUndefined();
    expect(resolvedModel({ modelUsage: {} })).toBeUndefined();
  });
});

describe('extractJsonText', () => {
  it('returns a bare JSON reply unchanged (trimmed)', () => {
    expect(extractJsonText('  {"a":"```"}\n')).toBe('{"a":"```"}');
  });

  it('unwraps a markdown fence', () => {
    expect(extractJsonText('```json\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it('drops prose around the outermost object', () => {
    expect(extractJsonText('Here it is:\n{"a":{"b":1}}\nDone.')).toBe('{"a":{"b":1}}');
  });

  it('returns empty string for a non-string result', () => {
    expect(extractJsonText(undefined)).toBe('');
  });
});
