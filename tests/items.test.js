import { describe, expect, it } from 'vitest';
import {
  AudienceTag,
  ItemBase,
  MarketItem,
  PredictionItem,
  PulseItem,
  ShippedItem,
  SignalItem,
  TechItem,
} from '../src/schemas/items.js';

describe('AudienceTag', () => {
  it('accepts general / work / both', () => {
    expect(AudienceTag.parse('general')).toBe('general');
    expect(AudienceTag.parse('work')).toBe('work');
    expect(AudienceTag.parse('both')).toBe('both');
  });
  it('rejects other values', () => {
    expect(() => AudienceTag.parse('other')).toThrow();
  });
});

describe('ItemBase', () => {
  it('requires id; defaults audience to general', () => {
    const parsed = ItemBase.parse({ id: 'shipped.trending.0:foo/bar' });
    expect(parsed.id).toBe('shipped.trending.0:foo/bar');
    expect(parsed.audience).toBe('general');
  });
  it('accepts unknown auxiliary fields via passthrough', () => {
    const parsed = ItemBase.parse({ id: 'x', extra: 'hello' });
    expect(parsed.extra).toBe('hello');
  });
  it('rejects missing id', () => {
    expect(() => ItemBase.parse({})).toThrow();
  });
});

describe('ShippedItem', () => {
  it('parses a minimal shipped item', () => {
    const parsed = ShippedItem.parse({
      id: 'shipped.trending.0:vllm-project/vllm',
      name: 'vllm',
    });
    expect(parsed.name).toBe('vllm');
    expect(parsed.audience).toBe('general');
  });
});

describe('PulseItem', () => {
  it('parses a minimal pulse item', () => {
    const parsed = PulseItem.parse({
      id: 'pulse.hn.0:hn-1',
      title: 'Show HN: foo',
    });
    expect(parsed.title).toBe('Show HN: foo');
  });
});

describe('MarketItem', () => {
  it('parses companies array', () => {
    const parsed = MarketItem.parse({
      id: 'market.ma.0:reuters-abc',
      title: 'AcquiHire',
      companies: ['Anthropic', 'Stripe'],
    });
    expect(parsed.companies).toEqual(['Anthropic', 'Stripe']);
  });

  it('accepts items without companies/region, and archived items that carry region', () => {
    const base = { id: 'market.ma.0:reuters-abc', title: 'AcquiHire' };
    expect(MarketItem.safeParse(base).success).toBe(true);
    expect(MarketItem.safeParse({ ...base, region: 'us', companies: ['X'] }).success).toBe(true);
  });
});

describe('TechItem', () => {
  it('parses benchmark_changes nested', () => {
    const parsed = TechItem.parse({
      id: 'tech.benchmarks.0:mteb-foo',
      title: 'MTEB rank shift',
      benchmark_changes: { new_top_5: ['foo'], rank_changes: ['bar: #5→#2'] },
    });
    expect(parsed.benchmark_changes.new_top_5).toEqual(['foo']);
  });
});

describe('SignalItem', () => {
  it('accepts mechanism + product_opportunity', () => {
    const parsed = SignalItem.parse({
      id: 'signals.focus.0',
      title: 'X happens',
      mechanism: 'because Y',
      product_opportunity: 'build Z',
    });
    expect(parsed.mechanism).toBe('because Y');
  });
  it('declares the contrarian resolution_date + verification fields', () => {
    const parsed = SignalItem.parse({
      id: 'contrarian-x',
      title: 'X',
      resolution_date: '2027-03-31',
      verification: 'check the 10-Q',
    });
    expect(parsed.resolution_date).toBe('2027-03-31');
    expect(parsed.verification).toBe('check the 10-Q');
  });
  it('does not enforce a date format on resolution_date', () => {
    expect(() => SignalItem.parse({ title: 'X', resolution_date: '2027 Q1' })).not.toThrow();
  });
  it('rejects a non-string verification', () => {
    expect(() => SignalItem.parse({ title: 'X', verification: 3 })).toThrow();
  });
});

describe('PredictionItem', () => {
  it('requires resolution_date', () => {
    expect(() => PredictionItem.parse({ id: 'p1', text: 'x will happen' })).toThrow();
  });
  it('defaults status to pending', () => {
    const parsed = PredictionItem.parse({
      id: 'p1',
      text: 'x will happen',
      resolution_date: '2026-12-31',
    });
    expect(parsed.status).toBe('pending');
  });
});
