'use strict';
// "קרן זוית" emblem: a bold L-shaped corner with a minimalist open book nestled in its inner corner.
// All geometry lives in a 1024 design space; `scale` grows/shrinks it around the canvas centre.
const GOLD = ['#F2E6CE', '#D4AF6A'];
const NAVY = '#16263B';
const NAVY_BG = ['#1B314C', '#0F1C2E'];

// L bounding box 304..720 (half-size 208 => farthest corner 294px from centre, inside the 300px safe circle).
const L_PATH = 'M304 304H392V632H720V720H304Z';
// Open book (stroke-only): two arched pages + outer cover line, centred in the L's inner space.
const BOOK_PATH =
  'M436 522V412Q496 378 556 420Q616 378 676 412V522Q616 496 556 540Q496 496 436 522Z' + // closed outline: arched pages + cover
  'M556 420V540'; // spine
const BOOK_STROKE = 28;

function markGroup(fill, scale) {
  const t = `translate(512 512) scale(${scale}) translate(-512 -512)`;
  return `<g transform="${t}" fill="none">
    <path d="${L_PATH}" fill="${fill}"/>
    <path transform="translate(556 468) scale(1.12) translate(-556 -468)" d="${BOOK_PATH}" stroke="${fill}" stroke-width="${BOOK_STROKE}" stroke-linejoin="miter" stroke-miterlimit="4" stroke-linecap="butt"/>
  </g>`;
}

const goldDef = `<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="304" y1="304" x2="720" y2="720">
    <stop offset="0" stop-color="${GOLD[0]}"/><stop offset="1" stop-color="${GOLD[1]}"/></linearGradient>`;
const bgDef = `<linearGradient id="b" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="${NAVY_BG[0]}"/><stop offset="1" stop-color="${NAVY_BG[1]}"/></linearGradient>`;

function svg({ bg, mono, scale }) {
  const fill = mono ? '#FFFFFF' : 'url(#g)';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>${goldDef}${bgDef}</defs>
  ${bg ? '<rect width="1024" height="1024" fill="url(#b)"/>' : ''}
  ${markGroup(fill, scale)}
</svg>`;
}

module.exports = { svg, GOLD, NAVY, NAVY_BG, L_PATH, BOOK_PATH };
