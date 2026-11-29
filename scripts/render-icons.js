'use strict';
// Regenerates every app icon PNG from assets/icon-src/mark.js (no deps beyond Playwright's Chromium).
//   node scripts/render-icons.js [--preview]   (--preview also writes masked / small-size contact sheets)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { svg } = require('../assets/icon-src/mark');

const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');

// name, size, opaque, mono, scale of the mark inside the canvas
const TARGETS = [
  { name: 'icon.png', size: 1024, opaque: true, scale: 1.3 },
  { name: 'play-store-icon-512.png', size: 512, opaque: true, scale: 1.3 },
  { name: 'adaptive-icon.png', size: 1024, opaque: false, scale: 1 },
  { name: 'adaptive-icon-monochrome.png', size: 1024, opaque: false, mono: true, scale: 1 },
  { name: 'splash-icon.png', size: 1024, opaque: false, scale: 1 },
  { name: 'favicon.png', size: 64, opaque: true, scale: 1.4 },
];

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** rgba: Uint8Array w*h*4. opaque => 8-bit RGB (colour type 2, no alpha channel). */
function encodePng(rgba, w, h, opaque) {
  const bpp = opaque ? 3 : 4;
  const raw = Buffer.alloc((w * bpp + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * bpp + 1)] = 0;
    for (let x = 0; x < w; x++) for (let c = 0; c < bpp; c++) raw[y * (w * bpp + 1) + 1 + x * bpp + c] = rgba[(y * w + x) * 4 + c];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = opaque ? 2 : 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent('<canvas id="c"></canvas>');
  const render = (svgText, size) =>
    page.evaluate(async ([s, n]) => {
      const img = new Image();
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s);
      await img.decode();
      const c = document.getElementById('c'); c.width = n; c.height = n;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, n, n); ctx.drawImage(img, 0, 0, n, n);
      return Array.from(ctx.getImageData(0, 0, n, n).data);
    }, [svgText, size]);

  for (const t of TARGETS) {
    const px = await render(svg({ bg: t.opaque, mono: t.mono, scale: t.scale }), t.size);
    fs.writeFileSync(path.join(ASSETS, t.name), encodePng(Uint8Array.from(px), t.size, t.size, t.opaque));
    console.log('wrote', t.name, `${t.size}x${t.size}`, t.opaque ? 'opaque' : 'alpha');
  }
  if (process.argv.includes('--preview')) {
    const out = process.env.PREVIEW_DIR || path.join(ROOT, 'assets/icon-src/preview');
    fs.mkdirSync(out, { recursive: true });
    const b64 = (n) => 'data:image/png;base64,' + fs.readFileSync(path.join(ASSETS, n)).toString('base64');
    const html = `<body style="margin:0;background:#888;display:flex;gap:24px;padding:24px;align-items:center;font:0">
      <div style="width:300px;height:300px;border-radius:50%;overflow:hidden;background:#16263B;position:relative"><img src="${b64('adaptive-icon.png')}" width=300 height=300></div>
      <div style="width:300px;height:300px;border-radius:50%;overflow:hidden;background:#fff"><img src="${b64('icon.png')}" width=300 height=300></div>
      <div style="width:300px;height:300px;border-radius:22%;overflow:hidden;background:#16263B"><img src="${b64('adaptive-icon-monochrome.png')}" width=300 height=300></div>
      ${[96, 72, 48].map((s) => `<img src="${b64('icon.png')}" width=${s} height=${s} style="border-radius:50%">`).join('')}
      <img src="${b64('favicon.png')}" width=64 height=64></body>`;
    const p2 = await browser.newPage({ viewport: { width: 1350, height: 350 } });
    await p2.setContent(html);
    await p2.screenshot({ path: path.join(out, 'sheet.png') });
  }
  await browser.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
