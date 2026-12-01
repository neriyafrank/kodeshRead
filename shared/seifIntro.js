'use strict';
/**
 * Siman intro prefix in front of an inline seif marker on the SAME line:
 *   "דיני ברכת השחיטה. ובו ח' סעיפים: (א) השוחט ..."   /   "<b>... ובו סעיף אחד:</b> (א) ..."
 * Anchored at the start of the line and only for the "ובו … סעיפ…:" summary, so a mid-sentence "(א)"
 * footnote of a Gemara / commentary line is never taken for a seif marker. Works on raw display text
 * (HTML tags allowed around the summary) and on normalized text (final letters folded, geresh stripped).
 * Returns { prefix, key, rest } ("prefix" = text before the marker, "rest" = text after "(א)"), or null.
 */
const INTRO_RE = new RegExp(
  '^((?:\\s|<[^>]*>|[\\u200E\\u200F])*[^()\\[\\]<>]{0,120}?\\u05D5\\u05D1\\u05D5\\s+(?:[^()\\[\\]<>:]{0,30}?\\s)?' +
    '\\u05E1\\u05E2\\u05D9[\\u05E4\\u05E3][\\u05D0-\\u05EA]{0,3}(?:\\s+[^()\\[\\]<>:]{0,12})?\\s*:(?:\\s|<\\/?[a-zA-Z][^>]*>)*)' +
    '[(\\[]\\s*([\\u05D0-\\u05EA]{1,4})\\s*[)\\]]\\s*',
);

function introSeifMarker(text) {
  const m = INTRO_RE.exec(String(text || ''));
  if (!m) return null;
  return { prefix: m[1], key: m[2], rest: String(text).slice(m[0].length) };
}

module.exports = { introSeifMarker };
