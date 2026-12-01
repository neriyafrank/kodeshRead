#!/usr/bin/env node
/**
 * App icon set of "קרן זוית": one geometric mark (a bold L-shaped corner with a minimalist open book nestled
 * in its inner corner), whose geometry lives in assets/icon-src/mark.js, written as SVG sources to assets/icon-src/ and rendered to the PNGs app.json uses.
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

const { svg, NAVY: BACKGROUND } = require('../assets/icon-src/mark'); // deep navy (app.json adaptiveIcon / splash backgroundColor)

/** Scale of the mark around the canvas centre: adaptive = inside the 66 / 108 safe circle, full = full-bleed icon. */
const SCALE_ADAPTIVE = 1;
const SCALE_FULL = 1.3;
const SCALE_FAVICON = 1.4;
/** Android masks keep a centred circle of 66 / 108 of the canvas; the mark must stay inside it (with a margin). */
const SAFE_RADIUS = (1024 * 66) / 108 / 2; // 312.9 px

const SOURCES = {
  'icon.svg': svg({ bg: true, scale: SCALE_FULL }),
  'favicon.svg': svg({ bg: true, scale: SCALE_FAVICON }),
  'adaptive-icon.svg': svg({ scale: SCALE_ADAPTIVE }),
  'adaptive-icon-monochrome.svg': svg({ scale: SCALE_ADAPTIVE, mono: true }),
};

/** [png, svg source, size, opaque] */
const OUTPUTS = [
  ['icon.png', 'icon.svg', 1024, true],
  ['play-store-icon-512.png', 'icon.svg', 512, true],
  ['favicon.png', 'favicon.svg', 64, true],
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
      const body = fs.readFileSync(path.join(SRC, source), 'utf8').replace(/<\?xml[^>]*>\s*/, '').replace(/(<svg[^>]*?)\swidth="1024"\sheight="1024"/, `$1 width="${size}" height="${size}"`);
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
    lum = rgba.convert('L')
    art = lum.point(lambda v: 255 if v > 110 else 0).getbbox()
    margin = None if art is None else [art[0], art[1], w - art[2], h - art[3]]
    out[p.split('/')[-1]] = { 'art_margin': margin, 'size': [w, h], 'mode': im.mode, 'bbox': bbox, 'far': round(far, 1), 'colours': colours,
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
    if (opaque && size >= 512) {
      // The mark (colour differs from the navy background) must keep >= 18% padding on every side.
      const m = i.art_margin;
      if (m === null || Math.min(...m) < size * 0.18) fail.push(`${png}: art margins ${JSON.stringify(m)} < 18% of ${size}px (clipped or too tight)`);
    }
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
