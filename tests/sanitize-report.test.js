import { describe, expect, it } from 'vitest';
import { sanitizeReport } from '../src/lib/sanitize-report.js';

const XSS = '<p>a</p><script>alert(1)</script>';

describe('sanitizeReport (v2.x)', () => {
  const make = () => ({
    schema_version: 2.1,
    lead: { html: `<p>Blocks &amp; Files</p>${XSS}` },
    signals: {
      focus: [{ body: 'Blocks & Files', evidence: 'A & B' }],
      sleeper: { body: 'R&D' },
      contrarian: { body: 'Q&A' },
      predictions: [{ text: 'X & Y', rationale: 'M&A' }],
    },
  });

  it('keeps & raw in fields the templates render autoescaped', () => {
    const r = sanitizeReport(make());
    expect(r.signals.focus[0].body).toBe('Blocks & Files');
    expect(r.signals.focus[0].evidence).toBe('A & B');
    expect(r.signals.sleeper.body).toBe('R&D');
    expect(r.signals.contrarian.body).toBe('Q&A');
    expect(r.signals.predictions[0].text).toBe('X & Y');
    expect(r.signals.predictions[0].rationale).toBe('M&A');
  });

  it('still sanitizes lead.html, which is rendered with | safe', () => {
    const r = sanitizeReport(make());
    expect(r.lead.html).not.toContain('<script');
    expect(r.lead.html).toContain('Blocks &amp; Files');
  });
});

describe('sanitizeReport (legacy v1)', () => {
  it('sanitizes fields the lens template renders with | safe', () => {
    const r = sanitizeReport({
      lead: { html: XSS },
      contrarian: { body: XSS },
      sleeper: { body: 'R&D' },
      signals: [{ body: XSS, evidence: XSS }],
      predictions: [{ text: XSS, prediction: XSS }],
    });
    expect(r.contrarian.body).not.toContain('<script');
    expect(r.signals[0].body).not.toContain('<script');
    expect(r.signals[0].evidence).not.toContain('<script');
    expect(r.predictions[0].text).not.toContain('<script');
    expect(r.predictions[0].prediction).not.toContain('<script');
    expect(r.sleeper.body).toBe('R&D');
  });
});

describe('sanitizeReport (misc)', () => {
  it('scrubs non-http url fields and passes through non-objects', () => {
    const r = sanitizeReport({ schema_version: 2.1, signals: {}, x: { url: 'javascript:1' } });
    expect(r.x.url).toBeUndefined();
    expect(sanitizeReport(null)).toBeNull();
  });
});
