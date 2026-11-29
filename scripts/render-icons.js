#!/usr/bin/env node
/**
 * App icon set of "קרן זוית": one geometric mark (an open book whose top outer page corner is folded over: the
 * "corner" of the name), written as SVG sources to assets/icon-src/ and rendered to the PNGs app.json uses.
 *
 *   node scripts/render-icons.js          # write SVGs + render PNGs + verify them
 *   node scripts/render-icons.js --check  # verify the committed PNGs only
 *
 * Dev-time only: renders with the Playwright Chromium (`require('playwright')`, not a project dependency) and
 * verifies with Python + Pillow. Nothing here ships in the app.
 *
 * Outputs (all 1024 x 1024 unless noted):
 *   assets/icon.png                        opaque navy square, mark at full-bleed scale (iOS / legacy / web)
 *   assets/play-store-icon-512.png         512 x 512, opaque, same art as icon.png (Google Play Console)
 *   assets/adaptive-icon.png               transparent, colour mark inside the 66% safe circle (Android adaptive fg)
 *   assets/adaptive-icon-monochrome.png    transparent, pure white silhouette, same geometry (Android 13+ themed)
 *   assets/splash-icon.png                 transparent colour mark (expo-splash-screen, on BACKGROUND)
 *   assets/favicon.png                     64 x 64, opaque (web)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');
const SRC = path.join(ASSETS, 'icon-src');

const BACKGROUND = '#16263B'; // deep navy (app.json adaptiveIcon.backgroundColor / splash backgroundColor)
const PAGE_LEFT = '#F6EFE2'; // parchment
const PAGE_RIGHT = '#F2E6CE'; // a shade warmer: the two pages read apart at a glance
const GOLD = '#D2AE6D'; // the dark theme's accent (src/theme.ts)
const WHITE = '#FFFFFF';

/** Scale of the mark around the canvas centre: adaptive = inside the 66 / 108 safe circle, full = full-bleed icon. */
const SCALE_ADAPTIVE = 0.96;
const SCALE_FULL = 1.22;
/** Android masks keep a centred circle of 66 / 108 of the canvas; the mark must stay inside it (with a margin). */
const SAFE_RADIUS = (1024 * 66) / 108 / 2; // 312.9 px

// ---- geometry (1024 canvas, centre 512 / 512, before scaling) -------------------------------------------------
// Two straight-edged pages rising from the spine (open book seen from the front), 14 px spine gap.
const SPINE_L = 505;
const SPINE_R = 519;
const OUTER_L = 268;
const OUTER_R = 756;
const TOP_SPINE = 396;
const TOP_OUTER = 356;
const BOTTOM_SPINE = 676;
const BOTTOM_OUTER = 636;
const FOLD = 96; // length of the folded corner along each edge
const GAP = 12; // gap between the flap and the page (keeps the silhouette readable in one colour)
const LINE_W = 14; // text lines (cut out of the pages)

const pt = (x, y) => `${x.toFixed(1)} ${y.toFixed(1)}`;
const slope = (TOP_SPINE - TOP_OUTER) / (OUTER_R - SPINE_R); // y drop per px towards the spine

// Folded corner: C = the page corner, A / B = fold points on the top / outer edge, C2 = C reflected over AB.
const C = [OUTER_R, TOP_OUTER];
const topLen = Math.hypot(OUTER_R - SPINE_R, TOP_SPINE - TOP_OUTER);
const u = [-(OUTER_R - SPINE_R) / topLen, (TOP_SPINE - TOP_OUTER) / topLen];
const A = [C[0] + FOLD * u[0], C[1] + FOLD * u[1]];
const B = [C[0], C[1] + FOLD];
const M = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
const C2 = [2 * M[0] - C[0], 2 * M[1] - C[1]];

const leftPage = `M${pt(SPINE_L, TOP_SPINE)} L${pt(OUTER_L, TOP_OUTER)} L${pt(OUTER_L, BOTTOM_OUTER)} L${pt(SPINE_L, BOTTOM_SPINE)} Z`;
const rightPage = `M${pt(SPINE_R, TOP_SPINE)} L${pt(...A)} L${pt(...B)} L${pt(OUTER_R, BOTTOM_OUTER)} L${pt(SPINE_R, BOTTOM_SPINE)} Z`;
const flap = `M${pt(...A)} L${pt(...B)} L${pt(...C2)} Z`;

/** Text lines parallel to the top edge (`offset` below it), from `x0` to `x1`; left page mirrors the right one. */
function textLine(side, offset, from, to) {
  const yAt = (x) => (side === 'left' ? TOP_SPINE - slope * (SPINE_L - x) : TOP_SPINE - slope * (x - SPINE_R)) + offset;
  return `M${pt(from, yAt(from))} L${pt(to, yAt(to))}`;
}
const lines = [
  textLine('left', 70, 470, 304),
  textLine('left', 122, 470, 304),
  textLine('left', 174, 470, 304),
  textLine('left', 226, 470, 356),
  textLine('right', 70, 554, 618),
  textLine('right', 122, 554, 618),
  textLine('right', 174, 554, 720),
  textLine('right', 226, 606, 720),
];

// Gold cover under the pages: a chevron following the bottom edges, 16 px below them.
const coverY = (x) => BOTTOM_SPINE + 31 - slope * Math.abs(x - 512);
const cover = `M${pt(250, coverY(250))} L${pt(512, BOTTOM_SPINE + 31)} L${pt(774, coverY(774))}`;
const COVER_W = 30;

/** Vertical centre of the drawn mark (top of the pages .. bottom of the cover stroke): moved onto the canvas centre. */
const markTop = TOP_OUTER;
const markBottom = BOTTOM_SPINE + 31 + COVER_W / 2;
const centreShift = 512 - (markTop + markBottom) / 2;

function mark({ scale, mono }) {
  const fill = (c) => (mono ? WHITE : c);
  const t = `translate(512 512) scale(${scale}) translate(-512 ${(-512 + centreShift).toFixed(1)})`;
  return `
  <defs>
    <mask id="pages" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
      <rect width="1024" height="1024" fill="#fff"/>
      <path d="${lines.join(' ')}" stroke="#000" stroke-width="${LINE_W}" stroke-linecap="round" fill="none"/>
      <path d="${flap}" stroke="#000" stroke-width="${GAP * 2}" stroke-linejoin="round" fill="#000"/>
    </mask>
  </defs>
  <g transform="${t}">
    <g mask="url(#pages)">
      <path d="${leftPage}" fill="${fill(PAGE_LEFT)}"/>
      <path d="${rightPage}" fill="${fill(PAGE_RIGHT)}"/>
    </g>
    <path d="${flap}" fill="${fill(GOLD)}" stroke="${fill(GOLD)}" stroke-width="6" stroke-linejoin="round"/>
    <path d="${cover}" fill="none" stroke="${fill(GOLD)}" stroke-width="${COVER_W}" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`;
}

function svg({ size = 1024, background, scale, mono = false }) {
  const bg = background ? `\n  <rect width="1024" height="1024" fill="${background}"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- קרן זוית app icon. Generated by scripts/render-icons.js: edit the script, not this file. -->
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 1024 1024">${bg}${mark({ scale, mono })}
</svg>
`;
}

const SOURCES = {
  'icon.svg': svg({ background: BACKGROUND, scale: SCALE_FULL }),
  'adaptive-icon.svg': svg({ scale: SCALE_ADAPTIVE }),
  'adaptive-icon-monochrome.svg': svg({ scale: SCALE_ADAPTIVE, mono: true }),
};

/** [png, svg source, size, opaque] */
const OUTPUTS = [
  ['icon.png', 'icon.svg', 1024, true],
  ['play-store-icon-512.png', 'icon.svg', 512, true],
  ['favicon.png', 'icon.svg', 64, true],
  ['adaptive-icon.png', 'adaptive-icon.svg', 1024, false],
  ['adaptive-icon-monochrome.png', 'adaptive-icon-monochrome.svg', 1024, false],
  ['splash-icon.png', 'adaptive-icon.svg', 1024, false],
];

async function render() {
  fs.mkdirSync(SRC, { recursive: true });
  for (const [name, text] of Object.entries(SOURCES)) fs.writeFileSync(path.join(SRC, name), text);
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  try {
    for (const [png, source, size] of OUTPUTS) {
      const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
      const body = fs.readFileSync(path.join(SRC, source), 'utf8').replace(/<\?xml[^>]*>\s*/, '').replace(/width="1024" height="1024" viewBox/, `width="${size}" height="${size}" viewBox`);
      await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${body}</body></html>`);
      await page.screenshot({ path: path.join(ASSETS, png), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
      await page.close();
    }
  } finally {
    await browser.close();
  }
  // Opaque outputs: drop the alpha channel (stores want RGB, no transparency).
  py(`
from PIL import Image
import sys
for p in sys.argv[1:]:
    im = Image.open(p).convert('RGBA')
    bg = Image.new('RGB', im.size, '${BACKGROUND}')
    bg.paste(im, mask=im.split()[3])
    bg.save(p, optimize=True)
`, OUTPUTS.filter((o) => o[3]).map((o) => path.join(ASSETS, o[0])));
}

function py(code, args) {
  return execFileSync('python3', ['-I', '-c', code, ...args], { encoding: 'utf8' });
}

/** Dimensions, colour mode, non-empty art and the safe-circle margin of every PNG. Throws on a failure. */
function verify() {
  const report = py(`
import sys, json, math
from PIL import Image
out = {}
for p in sys.argv[1:]:
    im = Image.open(p)
    rgba = im.convert('RGBA')
    w, h = im.size
    a = rgba.split()[3]
    bbox = a.point(lambda v: 255 if v > 8 else 0).getbbox()
    # farthest visible pixel from the centre (alpha > 8)
    far = 0.0
    px = a.load()
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            if px[x, y] > 8:
                d = math.hypot(x + 0.5 - w / 2, y + 0.5 - h / 2)
                if d > far: far = d
    colours = len(set(rgba.resize((64, 64)).get_flattened_data()))
    out[p.split('/')[-1]] = { 'size': [w, h], 'mode': im.mode, 'bbox': bbox, 'far': round(far, 1), 'colours': colours,
      'opaque_pixels': sum(1 for v in a.get_flattened_data() if v > 8) }
print(json.dumps(out))
`, OUTPUTS.map((o) => path.join(ASSETS, o[0])));
  const info = JSON.parse(report);
  const fail = [];
  for (const [png, , size, opaque] of OUTPUTS) {
    const i = info[png];
    if (i.size[0] !== size || i.size[1] !== size) fail.push(`${png}: ${i.size.join('x')} != ${size}`);
    if (opaque && i.mode !== 'RGB') fail.push(`${png}: mode ${i.mode}, expected RGB (no alpha)`);
    if (!opaque && i.mode !== 'RGBA') fail.push(`${png}: mode ${i.mode}, expected RGBA (transparent)`);
    if (i.colours < 3) fail.push(`${png}: looks empty (${i.colours} colours)`);
    if (!opaque) {
      if (i.far > SAFE_RADIUS - 8) fail.push(`${png}: art reaches ${i.far}px from the centre (safe circle ${SAFE_RADIUS.toFixed(1)}px)`);
      if (i.opaque_pixels < 1024 * 1024 * 0.08) fail.push(`${png}: too little art (${i.opaque_pixels} px)`);
    }
  }
  for (const [png, i] of Object.entries(info)) {
    console.log(`${png.padEnd(30)} ${i.size.join('x').padEnd(10)} ${i.mode.padEnd(5)} bbox=${JSON.stringify(i.bbox)} far=${i.far}`);
  }
  if (fail.length) throw new Error(`icon check failed:\n  ${fail.join('\n  ')}`);
  console.log(`icons ok (safe circle radius ${SAFE_RADIUS.toFixed(1)}px)`);
}

(async () => {
  if (!process.argv.includes('--check')) await render();
  verify();
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
