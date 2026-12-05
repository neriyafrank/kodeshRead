/**
 * Text of the app-wide error screen's "פרטי שגיאה" (src/components/AppErrorBoundary.tsx): the error message, the first
 * stack lines and where / when it happened, short enough to paste into a WhatsApp message. Pure (self-tested); no
 * tracking SDK: the tester copies it by hand.
 */
'use strict';

/** Stack lines kept (the top frames say where it broke; the rest is React internals). */
const STACK_LINES = 8;
/** Hard cap of the whole report (a pasted message stays readable). */
const MAX_REPORT_CHARS = 2000;

function errorMessage(error) {
  if (error == null) return 'Unknown error';
  if (typeof error === 'string') return error || 'Unknown error';
  const name = error.name && error.name !== 'Error' ? `${error.name}: ` : '';
  return `${name}${error.message || String(error)}`;
}

/** The first `max` stack frames (the "Error: message" header line dropped: the message is printed separately). */
function stackSnippet(error, max = STACK_LINES) {
  const stack = error && typeof error.stack === 'string' ? error.stack : '';
  return stack
    .split('\n')
    // "at f (http://host/…/entry.bundle?platform=…&…:1342:7)" -> "at f (entry.bundle:1342:7)": file name + position only.
    .map((l) => l.trim().replace(/(?:[a-z]+:\/\/)?[^\s()]*\/([^/\s()?]+)(?:\?[^\s():]*)?(:\d+(?::\d+)?)/gi, '$1$2'))
    .filter((l) => l && !/^\w*Error\b.*:/.test(l))
    .slice(0, max);
}

/**
 * @param {unknown} error
 * @param {{ where?: string|null, platform?: string|null, version?: string|null, time?: string|null }} [ctx]
 */
function formatErrorReport(error, ctx) {
  const c = ctx || {};
  const lines = [`קרן זוית: שגיאה לא צפויה${c.where ? ` (${c.where})` : ''}`, errorMessage(error)];
  const frames = stackSnippet(error);
  if (frames.length) lines.push('', ...frames);
  const meta = [c.version ? `version ${c.version}` : null, c.platform || null, c.time || null].filter(Boolean);
  if (meta.length) lines.push('', meta.join(' · '));
  const text = lines.join('\n');
  return text.length > MAX_REPORT_CHARS ? `${text.slice(0, MAX_REPORT_CHARS - 1)}…` : text;
}

module.exports = { STACK_LINES, MAX_REPORT_CHARS, errorMessage, stackSnippet, formatErrorReport };
