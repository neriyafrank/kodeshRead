#!/usr/bin/env node
/**
 * Google Play Feature Graphic of "קרן זוית": opaque RGB 1024 x 500 PNG (assets/play-store-feature-1024x500.png).
 * Same pipeline as scripts/render-icons.js: the gold L + book emblem comes from assets/icon-src/mark.js, rendered with the
 * Playwright Chromium; the text uses the bundled Taamey Frank CLM. Dev-time only, nothing here ships in the app.
 *
 *   node scripts/render-feature-graphic.js          # render + verify
 *   node scripts/render-feature-graphic.js --check  # verify the committed PNG only
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { L_PATH, BOOK_PATH, GOLD, NAVY_BG } = require('../assets/icon-src/mark');

const ASSETS = path.join(__dirname, '..', 'assets');
const OUT = path.join(ASSETS, 'play-store-feature-1024x500.png');
const W = 1024;
const H = 500;
const TITLE = 'קרן זוית';
const SUBTITLE = 'ספריית קודש פתוחה — תמיד איתך, גם אופליין';
/** Two balanced lines, broken after the dash. */
const SUBTITLE_HTML = SUBTITLE.replace(' — ', ' —<br>');

/** The exact emblem geometry of mark.js (book transform included), cropped to its own bounding box (304..720). */
function emblem(size) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="288 288 448 448" width="${size}" height="${size}">
  <defs><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="304" y1="304" x2="720" y2="720">
    <stop offset="0" stop-color="${GOLD[0]}"/><stop offset="1" stop-color="${GOLD[1]}"/></linearGradient></defs>
  <g fill="none">
    <path d="${L_PATH}" fill="url(#g)"/>
    <path transform="translate(556 468) scale(1.12) translate(-556 -468)" d="${BOOK_PATH}" stroke="url(#g)" stroke-width="28" stroke-linejoin="miter" stroke-miterlimit="4" stroke-linecap="butt"/>
  </g></svg>`;
}

function html() {
  const font = (w, f) => `@font-face{font-family:"Taamey Frank CLM";font-weight:${w};src:url("file://${path.join(ASSETS, 'fonts', f)}")}`;
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><style>
${font(400, 'TaameyFrankCLM-Medium.ttf')}${font(700, 'TaameyFrankCLM-Bold.ttf')}
html,body{margin:0;width:${W}px;height:${H}px;overflow:hidden}
body{background:linear-gradient(135deg,${NAVY_BG[0]},${NAVY_BG[1]});font-family:"Taamey Frank CLM",serif;
  display:flex;flex-direction:row;align-items:center;justify-content:space-between;box-sizing:border-box;padding:0 96px}
/* RTL: the first child sits on the right (emblem), the text block on the left side */
.mark{flex:none;display:flex}
.text{flex:none;width:430px;text-align:right;direction:rtl;display:flex;flex-direction:column;align-items:flex-start}
h1{margin:0;font-size:112px;line-height:1.1;font-weight:700;color:${GOLD[0]};letter-spacing:0}
.rule{width:96px;height:4px;background:${GOLD[1]};margin:22px 0 24px;border-radius:2px}
p{margin:0;font-size:36px;line-height:1.4;font-weight:400;color:#DCE3EC}
</style></head><body>
<div class="mark">${emblem(300)}</div>
<div class="text"><h1>${TITLE}</h1><div class="rule"></div><p>${SUBTITLE_HTML}</p></div>
</body></html>`;
}

function py(code, args) {
  return execFileSync('python3', ['-I', '-c', code, ...args], { encoding: 'utf8' });
}

async function render() {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const tmp = path.join(require('os').tmpdir(), 'kz-feature.html');
    fs.writeFileSync(tmp, html());
    await page.goto('file://' + tmp);
    await page.evaluate(() => document.fonts.ready);
    const ok = await page.evaluate(() => document.fonts.check('700 40px "Taamey Frank CLM"'));
    if (!ok) throw new Error('Taamey Frank CLM did not load');
    await page.screenshot({ path: OUT, clip: { x: 0, y: 0, width: W, height: H } });
    await page.close();
    fs.unlinkSync(tmp);
  } finally {
    await browser.close();
  }
  py(`
from PIL import Image
import sys
im = Image.open(sys.argv[1]).convert('RGB')
im.save(sys.argv[1], optimize=True)
`, [OUT]);
}

function verify() {
  const r = JSON.parse(py(`
import sys, json
from PIL import Image
im = Image.open(sys.argv[1])
rgb = im.convert('RGB')
bg = rgb.getpixel((0, 0))
# bounding box of everything that differs clearly from the gradient (art), to check the margins
px = rgb.load(); w, h = im.size
x0, y0, x1, y1 = w, h, 0, 0
for y in range(h):
    for x in range(w):
        r, g, b = px[x, y]
        if r + g + b > 330:
            x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y)
print(json.dumps({'size': [w, h], 'mode': im.mode, 'bbox': [x0, y0, x1, y1], 'corner': bg}))
`, [OUT]));
  const fail = [];
  if (r.size[0] !== W || r.size[1] !== H) fail.push(`size ${r.size.join('x')} != ${W}x${H}`);
  if (r.mode !== 'RGB') fail.push(`mode ${r.mode}, expected RGB (opaque)`);
  const [x0, y0, x1, y1] = r.bbox;
  if (x0 < 48 || y0 < 48 || W - x1 < 48 || H - y1 < 48) fail.push(`art too close to the edge: ${JSON.stringify(r.bbox)}`);
  if (fail.length) throw new Error(`feature graphic check failed:\n  ${fail.join('\n  ')}`);
  console.log(`play-store-feature-1024x500.png ${r.size.join('x')} ${r.mode} art bbox=${JSON.stringify(r.bbox)} ok`);
}

(async () => {
  if (!process.argv.includes('--check')) await render();
  verify();
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
