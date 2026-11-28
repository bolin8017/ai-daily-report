// Report sanitizing for the 11ty build (eleventy.config.js).
//
// LLM-generated HTML is sanitized at data-load time to close the indirect
// XSS path (compromised RSS → prompt injection → malicious HTML in report).
// Only fields a template renders with `| safe` are sanitized: sanitize-html
// entity-encodes `&`, so running it over a field the template then
// autoescapes would double-escape (`&amp;amp;`). Keep this list in step with
// the `| safe` uses under site/_includes.

import sanitizeHtml from 'sanitize-html';
import { scrubUrls } from './site-url.js';

const SANITIZE_OPTS = {
  allowedTags: sanitizeHtml.defaults.allowedTags.concat(['h3', 'h4', 'h5', 'details', 'summary']),
  allowedAttributes: {
    ...sanitizeHtml.defaults.allowedAttributes,
    a: ['href', 'target', 'rel'],
  },
  allowedSchemes: ['http', 'https'],
};

const s = (v) => (typeof v === 'string' ? sanitizeHtml(v, SANITIZE_OPTS) : v);

/**
 * Sanitize a report in place and return it.
 * @param {any} report
 */
export function sanitizeReport(report) {
  if (!report || typeof report !== 'object') return report;
  // url-named fields render into href= across the templates; drop any that
  // aren't http(s) so a javascript: link never depends on CSP alone.
  scrubUrls(report);

  // lead.html is rendered with `| safe` in v2 and legacy templates.
  if (report.lead?.html) report.lead.html = s(report.lead.html);

  // v2.x (schema_version 2 or 2.1): every signals field is rendered
  // autoescaped by v2/section-signals.njk, so none is sanitized here.
  if (report.schema_version === 2 || report.schema_version === 2.1) return report;

  // Legacy v1.x (lens/ai-builder.njk renders these with `| safe`;
  // sleeper.body is autoescaped there, so it is left alone).
  if (report.contrarian?.body) report.contrarian.body = s(report.contrarian.body);
  for (const sig of report.signals ?? []) {
    if (sig.body) sig.body = s(sig.body);
    if (sig.evidence) sig.evidence = s(sig.evidence);
  }
  for (const pred of report.predictions ?? []) {
    if (pred.text) pred.text = s(pred.text);
    if (pred.prediction) pred.prediction = s(pred.prediction);
  }
  return report;
}
