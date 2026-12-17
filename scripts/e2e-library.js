#!/usr/bin/env node
/**
 * End-to-end check of the Library & Updates Manager and the first-launch onboarding card
 * in the web preview (Playwright).
 *
 *   npm run web                          # terminal 1 (Metro on :8081, sample DB as core)
 *   npm run e2e:library [-- --shots=DIR] # terminal 2
 *
 * The browser has no file system, so download / import buttons are disabled there; this
 * covers the screen, the core-library stats, removing the core library (-> onboarding
 * card, personal library untouched) and restoring it on reload. Downloading, verifying
 * and indexing are covered in Node by `npm test`.
 *
 * Cloud library (two stages of `library-latest`: core = ספריית יסוד, extended = הרחבה לספרייה מלאה): the browser has no file
 * system, so the test mocks library-manifest.json (core package + `extended`) and four tiny zip chunks (page.route) and runs the
 * real pipeline over in-memory storage (globalThis.__KODESHREAD_E2E_CLOUD__): fresh install = two choices with exact sizes
 * (ספריית יסוד | ספרייה מלאה = combined), the one-tap full download core -> extended with ONE overall progress bar, a core-only
 * download that never touches the extended parts, "הרחב לספרייה מלאה" with only the extended size once core is installed
 * (downloads ONLY the extended parts, can be cancelled), a monolithic older install updating to both stages, an older persisted
 * `{ edition, version }` record loading cleanly, the low-storage warning and the install.
 *
 * On-demand books (the only base infrastructure, no starter database): with no full library (core removed) the app loads
 * books-index.json (mocked with page.route from the REAL index + books.pack built out of the sample library, Range-aware like
 * GitHub's CDN) and shows the WHOLE tree with ☁ markers; a tap on בראשית downloads just its slice (one Range request, SHA-256)
 * and opens it, the commentary drawer offers the missing commentaries (one tap / "הורד מפרשים עיקריים"), multi-select downloads
 * several books, a downloaded book re-opens without any request, the cached index serves a broken network, and the manager
 * lists the downloaded books.
 *
 * Also the Library screen's "לימוד יומי" bar ("today" pinned to 2026-05-25, the week after a
 * Shabbat Shavuot: ארץ ישראל reads בהעלותך, חו"ל still נשא): Hebrew date, the persisted ארץ
 * ישראל / חו"ל switch changing the parsha, missing books greyed, and a tap opening the aliyah.
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { zipSync } = require('fflate');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildBookPack } = require('./build-book-pack');

const BASE = process.env.E2E_URL || 'http://localhost:8081';
const shotsArg = process.argv.find((a) => a.startsWith('--shots='));
const SHOTS = shotsArg ? shotsArg.slice('--shots='.length) : null;

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('playwright is not installed: npm i -D playwright (or run where it is available)');
  process.exit(2);
}

(async () => {
  const browser = await chromium.launch();
  // timezoneId: the daily-study location is auto-detected from the device zone (a device in Israel -> ארץ ישראל).
  const page = await browser.newPage({ viewport: { width: 400, height: 820 }, deviceScaleFactor: SHOTS ? 2 : 1, timezoneId: 'Asia/Jerusalem' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  if (process.env.E2E_DEBUG) page.on('console', (m) => ['error', 'warning'].includes(m.type()) && console.log('[console]', m.type(), m.text().slice(0, 400)));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript(() => {
    globalThis.__KODESHREAD_TODAY__ = '2026-05-25';
    globalThis.__KODESHREAD_E2E_CLOUD__ = true;
    // The first-launch onboarding gate is off for every suite; the onboarding section re-enables it explicitly.
    globalThis.__KODESHREAD_SKIP_ONBOARDING__ = true;
    const tz = sessionStorage.getItem('e2e.tz');
    if (tz) globalThis.__KODESHREAD_TZ__ = tz;
    const free = Number(sessionStorage.getItem('e2e.freeBytes'));
    if (free) globalThis.__KODESHREAD_FREE_BYTES__ = free;
  });

  // --- mocked two-stage cloud release (2 chunks of a real zip of a fake SQLite file per stage) ---
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const mkStage = (name, size) => {
    const db = Buffer.concat([Buffer.from('SQLite format 3\0'), crypto.randomBytes(size)]);
    const zip = Buffer.from(zipSync({ [`${name}_library.db`]: new Uint8Array(db) }, { level: 6 }));
    const half = Math.ceil(zip.length / 2);
    const chunks = [zip.subarray(0, half), zip.subarray(half)];
    return {
      db,
      zip,
      chunks,
      pkg: {
        bookCount: name === 'core' ? 506 : 7168,
        paragraphCount: name === 'core' ? 400000 : 834567,
        uncompressedDbBytes: db.length,
        totalZipBytes: zip.length,
        fullZipSha256: sha(zip),
        parts: chunks.map((c, i) => ({ name: `${name}_library.db.zip.part-0${i + 1}`, sizeBytes: c.length, sha256: sha(c) })),
      },
    };
  };
  const stages = { core: mkStage('core', 48 * 1024), extended: mkStage('extended', 160 * 1024) };
  const manifestOf = (over) => ({
    sourceRepo: 'Otzaria/otzaria-library + Otzaria/SefariaExport',
    scope: 'all',
    version: 'cloud-e2e-1',
    builtAt: '2026-11-20T10:00:00.000Z',
    ...stages.core.pkg,
    extended: stages.extended.pkg,
    // An incremental update (shared/libraryDelta.js) from another version: validated, never applied in the browser preview
    // (no installed database of that version): the flow must download exactly the full parts.
    deltas: [
      {
        kind: 'core',
        format: 1,
        fromVersion: 'e2e-older',
        toVersion: (over && over.version) || 'cloud-e2e-1',
        schemaVersion: 6,
        baseFingerprint: 'a'.repeat(64),
        targetFingerprint: 'b'.repeat(64),
        changedBooks: 1,
        removedBooks: 0,
        targetDbBytes: stages.core.db.length,
        uncompressedDbBytes: 4096,
        totalZipBytes: 100,
        fullZipSha256: 'c'.repeat(64),
        parts: [{ name: 'core_library.delta.e2e-older.db.zip.part-01', sizeBytes: 100, sha256: 'd'.repeat(64) }],
      },
    ],
    ...over,
  });
  const cloud = { current: manifestOf() };
  const cloudManifest = cloud.current;
  let cloudRequests = [];
  const partsByName = new Map(Object.values(stages).flatMap((st) => st.pkg.parts.map((p, i) => [p.name, st.chunks[i]])));
  // Range-aware like GitHub's CDN: `Range: bytes=N-` -> 206 with the rest. `cloudNet.cutOnce` serves a part's FIRST
  // request cut in half (a dropped connection); `cloudNet.holdMs` keeps a part "in flight" so the test can pause it.
  const cloudNet = { cutOnce: new Set(), holdMs: new Map(), offline: false, manifestOffline: false };
  let cloudRanges = [];
  await page.route('**/releases/download/library-latest/**', async (route) => {
    const name = decodeURIComponent(route.request().url().split('/').pop());
    const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-range, content-length' };
    if (name === 'library-manifest.json' && cloudNet.manifestOffline) return route.abort('internetdisconnected');
    if (name === 'library-manifest.json') return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(cloud.current) });
    const full = partsByName.get(name);
    if (!full) return route.fulfill({ status: 404, headers: cors, body: '' });
    if (cloudNet.offline) return route.abort('internetdisconnected'); // airplane mode (routes answer even when the context is offline)
    const range = route.request().headers().range || null;
    cloudRequests.push(name);
    cloudRanges.push([name, range]);
    // The second part of each stage is "in flight" while the test reads the progress.
    const hold = cloudNet.holdMs.get(name) ?? (/part-02$/.test(name) ? (name.startsWith('extended') ? 2500 : 1200) : 0);
    if (hold) await new Promise((r) => setTimeout(r, hold));
    const from = Number((/^bytes=(\d+)-$/.exec(range || '') || [])[1] || 0);
    let body = full.subarray(from);
    let end = full.length - 1;
    if (cloudNet.cutOnce.delete(name)) {
      body = body.subarray(0, Math.floor(body.length / 2)); // the connection drops half-way
      end = from + body.length - 1;
    }
    const status = from > 0 || end < full.length - 1 ? 206 : 200;
    const headers = status === 206 ? { ...cors, 'content-range': `bytes ${from}-${end}/${full.length}` } : cors;
    // A paused / cancelled download aborted this request meanwhile: nothing to answer.
    return route.fulfill({ status, contentType: 'application/octet-stream', headers, body }).catch(() => undefined);
  });
  // The old classic release is never requested any more.
  const classicRequests = [];
  await page.route('**/releases/download/library-classic-latest/**', (route) => {
    classicRequests.push(route.request().url());
    return route.abort();
  });
  const cleanCorpus = (t) => t.replace(/[\u2066-\u2069]/g, '');
  // --- mocked on-demand books (the REAL books.pack + books-index.json of the sample library, Range-aware) -------------
  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-books-'));
  const built = buildBookPack({ db: path.join(__dirname, '..', 'assets', 'db', 'library.db'), out: packDir, routeSplit: true });
  const packBytes = fs.readFileSync(built.packFile);
  const bookIndex = JSON.parse(fs.readFileSync(built.indexFile, 'utf8'));
  const bookNet = { failIndex: 1, offline: false, delayMs: 0, requests: [] };
  const titleOfBook = (t) => bookIndex.books.find((b) => b.title === t && !b.isCommentary);
  await page.route('**/releases/download/library-latest/books-index.json*', (route) => {
    const cors = { 'access-control-allow-origin': '*' };
    bookNet.requests.push('index');
    if (bookNet.offline || bookNet.failIndex > 0) {
      bookNet.failIndex = Math.max(0, bookNet.failIndex - 1);
      return route.fulfill({ status: 503, headers: cors, body: 'unavailable' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(bookIndex) });
  });
  await page.route('**/releases/download/library-latest/books.pack*', async (route) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-range, content-length' };
    if (bookNet.offline) return route.abort('internetdisconnected');
    const m = /^bytes=(\d+)-(\d+)$/.exec(route.request().headers().range || '');
    if (!m) return route.fulfill({ status: 200, headers: cors, body: packBytes }); // a server that ignores Range
    const [start, end] = [Number(m[1]), Math.min(Number(m[2]), packBytes.length - 1)];
    bookNet.requests.push(`range:${start}-${end}`);
    if (bookNet.delayMs) await new Promise((r) => setTimeout(r, bookNet.delayMs));
    return route
      .fulfill({ status: 206, contentType: 'application/octet-stream', headers: { ...cors, 'content-range': `bytes ${start}-${end}/${packBytes.length}` }, body: packBytes.subarray(start, end + 1) })
      .catch(() => undefined);
  });
  const tid = (id) => page.locator(`[data-testid="${id}"]`);
  /** The Reader header has no Back button any more: browser back = Android system Back (Reader > Home). */
  const readerHome = async () => {
    await page.goBack();
    await page.waitForFunction(() => !/\/reader/.test(location.pathname), null, { timeout: 20000 });
  };
  const shot = (name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);
  const step = (name) => console.log(`✓ ${name}`);
  /** The manager's "מתקדם / ייבוא ידני" accordion is collapsed by default (its content is unmounted). */
  const openAdvanced = async () => {
    if ((await tid('advanced-toggle').last().getAttribute('aria-expanded')) !== 'true') await tid('advanced-toggle').last().click();
    await tid('manifest-url').last().waitFor();
  };

  try {
    await page.goto(BASE + '/', { timeout: 180000 });
    await tid('open-library-manager').waitFor({ timeout: 180000 });
    assert.strictEqual(await tid('onboarding-card').count(), 0, 'no onboarding while a core library exists');
    step('library screen has the manager button, no onboarding');

    // --- "אודות": reachable from the manager (Home has no entry; Home's button is "הגדרות"); header / browser Back pop exactly one screen -------------------
    assert.strictEqual(await tid('open-about').count(), 0, 'no אודות entry on Home');
    assert.strictEqual((await tid('open-library-manager').innerText()).trim(), 'הגדרות', 'Home button is labelled הגדרות');
    assert.strictEqual(await tid('open-library-manager').getAttribute('aria-label'), 'הגדרות');
    await tid('open-library-manager').click();
    await tid('manager-open-about').click();
    await tid('about-screen').waitFor();
    const aboutText = (await tid('about-screen').innerText()).replace(/[\u2066-\u2069]/g, '');
    for (const needle of ['על האפליקציה', 'קרן זוית היא אפליקציה', `גרסה ${require('../app.json').expo.version}`, 'חינמית ותישאר חינמית לעולם', 'באישור צוות אוצריא', 'https://www.otzaria.org', 'לבקשת הבעלים', 'כמות שהם']) assert.ok(aboutText.includes(needle), `about screen lacks: ${needle}`);
    for (const gone of ['Sivan22', 'CC BY-NC-SA', 'פירוט שינויים']) assert.ok(!aboutText.includes(gone), `about screen still has: ${gone}`);
    for (const [id, url] of [['about-otzaria-link', 'https://www.otzaria.org'], ['about-privacy-link', require('../shared/about').ABOUT.privacyUrl]]) {
      await page.evaluate(() => { globalThis.__opened = []; window.open = (u) => { globalThis.__opened.push(String(u)); return null; }; });
      await tid(id).click();
      await page.waitForFunction(() => globalThis.__opened.length === 1);
      assert.deepStrictEqual((await page.evaluate(() => globalThis.__opened)).map((u) => new URL(u).href), [new URL(url).href], id);
    }
    await shot('about');
    await tid('header-back').last().click(); // Home > הגדרות > About > Back = Manager
    await tid('about-screen').waitFor({ state: 'hidden' });
    await tid('manager-open-about').waitFor();
    await tid('manager-open-about').click();
    await tid('about-screen').waitFor();
    await tid('header-back').last().click(); // Home > Manager > About > Back = Manager
    await tid('about-screen').waitFor({ state: 'hidden' });
    await tid('manager-open-about').waitFor();
    await tid('manager-open-about').click();
    await tid('about-screen').waitFor();
    await page.goBack(); // stack pop, as with system Back
    await tid('about-screen').waitFor({ state: 'hidden' });
    await tid('manager-open-about').waitFor();
    await tid('header-back').last().click();
    await tid('open-library-manager').waitFor();
    step('אודות via הגדרות / manager (none on Home), version, the three license links, Back pops one screen');



    await tid('open-library-manager').click();
    await tid('cloud-info').waitFor();
    // Redesigned manager: a clean primary card; every technical item sits in the collapsed advanced section.
    assert.strictEqual(await tid('advanced-toggle').getAttribute('aria-expanded'), 'false', 'advanced is collapsed by default');
    for (const id of ['core-info', 'manifest-url', 'download-core', 'build-core', 'remove-core', 'cloud-details']) assert.strictEqual(await tid(id).count(), 0, `${id} hidden while advanced is collapsed`);
    await tid('check-update').waitFor();
    const primary = (await tid('cloud-library-card').innerText()).replace(/[\u2066-\u2069]/g, '');
    assert.ok(!/מקור|src|sample|פסקאות|קישורי פרשנים|manifest/.test(primary), `no technical clutter on the primary card: ${primary}`);
    await tid('advanced-toggle').click();
    assert.strictEqual(await tid('advanced-toggle').getAttribute('aria-expanded'), 'true');
    await tid('core-info').waitFor();
    for (const id of ['manifest-url', 'download-core', 'build-core', 'remove-core']) assert.strictEqual(await tid(id).count(), 1, `${id} inside the advanced section`);
    const stats = await tid('core-info').innerText();
    const sampleBooks = require('fs')
      .readdirSync(require('path').join(__dirname, '..', 'raw_library', 'sample'), { recursive: true })
      .filter((f) => String(f).endsWith('.txt')).length;
    assert.ok(new RegExp(`ספרים\\s*${sampleBooks}\\b`).test(stats), `core stats (${sampleBooks} sample books): ${stats}`);
    assert.ok(/sample/.test(stats), 'source shown');
    const url = await tid('manifest-url').inputValue();
    assert.ok(/releases\/download\/library-latest\/library-manifest\.json$/.test(url), `the advanced URL defaults to the cloud library manifest (releases/latest is the APK release): ${url}`);
    assert.strictEqual(await tid('download-core').getAttribute('aria-disabled'), 'true', 'download disabled on web');
    assert.strictEqual(await tid('import-files').getAttribute('aria-disabled'), 'true', 'import disabled on web');
    await shot('manager');
    await tid('advanced-toggle').click();
    await tid('core-info').waitFor({ state: 'detached' });
    assert.strictEqual(await tid('advanced-toggle').getAttribute('aria-expanded'), 'false', 'advanced folds again');
    await tid('advanced-toggle').click();
    await tid('core-info').waitFor();
    step('manager: primary card is clean; advanced section toggles open / closed and holds core stats + release URL + build / remove');

    // --- Cloud library card (multi-part release) -------------------------------------------------
    await tid('cloud-library-card').waitFor();
    await tid('cloud-info').waitFor();
    await openAdvanced();
    const clean = (t) => t.replace(/[\u2066-\u2069]/g, ''); // bidi isolates are invisible
    const info = clean(await tid('cloud-info').innerText());
    const CORE_BYTES = stages.core.pkg.totalZipBytes;
    const EXT_BYTES = stages.extended.pkg.totalZipBytes;
    const fmt = (n) => (n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
    assert.ok(/מותקנת: ספרייה מלאה/.test(info) && /ספרים/.test(info) && !/cloud-e2e-1|מקור|src/.test(info), `human-readable status only: ${info}`);
    const details = clean(await tid('cloud-details').innerText());
    assert.ok(/ספרים בענן\s*7,674/.test(details) && /cloud-e2e-1/.test(details) && /נבנתה/.test(details), details);
    assert.ok(clean(await tid('cloud-size-core').innerText()).startsWith(fmt(CORE_BYTES)), await tid('cloud-size-core').innerText());
    assert.ok(clean(await tid('cloud-size-extended').innerText()).startsWith(fmt(EXT_BYTES)), await tid('cloud-size-extended').innerText());
    assert.strictEqual(await tid('cloud-storage-warning-full').count(), 0, 'no warning while the storage is unknown');
    assert.strictEqual(await page.locator('[data-testid^="cloud-installed-edition"], [data-testid^="cloud-switch"]').count(), 0, 'no tier badge or switch hint');
    const cardText = await tid('cloud-library-card').innerText();
    assert.ok(!/בסיסית|מותקן כעת/.test(cardText), cardText);
    // The sample library of the preview is a monolithic install (no `part`): the complete library of an older build.
    // It is offered ONE button: update to the two-stage library (both stages, combined size). Nothing to choose.
    assert.strictEqual(await tid('cloud-download-update-full').count(), 1);
    assert.strictEqual(await page.locator('[data-testid="cloud-download-core"], [data-testid="cloud-download-expand"]').count(), 0, 'no core-only / expand choice for a complete older install');
    assert.ok(clean(await tid('cloud-download-update-full').innerText()).includes('עדכן לספרייה מלאה'), await tid('cloud-download-update-full').innerText());
    assert.ok(clean(await tid('cloud-download-update-full-size').innerText()).startsWith(fmt(CORE_BYTES + EXT_BYTES)), await tid('cloud-download-update-full-size').innerText());
    assert.ok((await tid('cloud-installed-stage').innerText()).includes('ספרייה מלאה'));
    const cloudAlign = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="cloud-library-card"]');
      const card = el.getBoundingClientRect();
      return [...el.querySelectorAll('div')]
        .filter((e) => !e.children.length && !e.closest('[data-testid="cloud-info"]') && /[א-ת]{3}/.test(e.innerText || '') && e.getBoundingClientRect().width > 120)
        .map((e) => {
          const r = document.createRange();
          r.selectNodeContents(e);
          return { text: e.innerText.trim().slice(0, 24), align: getComputedStyle(e).textAlign, gapRight: card.right - r.getBoundingClientRect().right, gapLeft: r.getBoundingClientRect().left - card.left };
        });
    });
    assert.ok(cloudAlign.length >= 3, `cloud card labels (${cloudAlign.length})`);
    for (const t of cloudAlign) assert.ok(t.align === 'right' && t.gapRight < t.gapLeft + 1, `"${t.text}" flush right (${t.align}, ${Math.round(t.gapRight)} / ${Math.round(t.gapLeft)})`);
    await shot('cloud-card');
    step('cloud card: exact core / extended sizes from the manifest; a monolithic older install is offered one update to both stages (combined size), RTL');

    // --- No internet: the settings screen says so in Hebrew (never "Network request failed" / "Failed to fetch") -----------
    cloudNet.manifestOffline = true;
    await tid('check-update').click();
    await tid('cloud-offline').waitFor({ timeout: 30000 });
    const offlineText = await tid('cloud-offline').innerText();
    assert.ok(/אין חיבור לאינטרנט/.test(offlineText) && /הספרים שכבר במכשיר זמינים/.test(offlineText), offlineText);
    assert.ok(!/fetch|network|error/i.test(await tid('cloud-library-card').innerText()), 'no raw error text');
    assert.strictEqual(await tid('cloud-error').count(), 0, 'not shown as an error');
    await shot('manager-offline');
    // Back online: the browser's `online` event reads the manifest again, the update button returns.
    cloudNet.manifestOffline = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await tid('cloud-download-update-full').waitFor({ timeout: 30000 });
    assert.strictEqual(await tid('cloud-offline').count(), 0);
    step('no internet: the manager shows "אין חיבור לאינטרנט" (not a raw error); back online it recovers by itself');

    /** Records every distinct progress line of the running job (the unified bar), starting now. */
    const watchProgress = () =>
      page.evaluate(() => {
        globalThis.__seenProgress = [];
        globalThis.__kodeshreadCloudInstalled = [];
        const grab = () => {
          const t = (document.querySelector('[data-testid="job-status"]')?.innerText || '').replace(/[⁦-⁩]/g, '');
          if (t && !globalThis.__seenProgress.includes(t)) globalThis.__seenProgress.push(t);
        };
        globalThis.__progressTimer && clearInterval(globalThis.__progressTimer);
        globalThis.__progressTimer = setInterval(grab, 30);
      });
    const seenProgress = async () => (await page.evaluate(() => globalThis.__seenProgress)).join('\n');
    const installedList = () => page.evaluate(() => globalThis.__kodeshreadCloudInstalled);
    const finishJob = async () => {
      await tid('job-result').waitFor({ timeout: 40000 });
      const text = await tid('job-result').innerText();
      await page.evaluate(() => globalThis.__kodeshreadJobs.getState().clearResult());
      await page.waitForFunction(() => !document.querySelector('[data-testid="job-result"]'));
      return text;
    };

    // A monolithic install updates to the two-stage library: both stages are staged first, then installed (never mixed).
    cloudRequests = [];
    await watchProgress();
    await tid('cloud-download-update-full').click();
    await tid('job-status').waitFor();
    await page.waitForFunction(() => /הרחבה לספרייה מלאה · חלק 2 מתוך 2 · \d+ (KB|MB) \/ \d+ (KB|MB) · \d+%/.test((document.querySelector('[data-testid="job-status"]')?.innerText || '').replace(/[⁦-⁩]/g, '')), null, { timeout: 20000 });
    await shot('cloud-progress');
    const cloudDone = await finishJob();
    assert.deepStrictEqual(cloudRequests, ['core_library.db.zip.part-01', 'core_library.db.zip.part-02', 'extended_library.db.zip.part-01', 'extended_library.db.zip.part-02'], 'core parts first, then the extended parts, sequentially');
    assert.ok(cloudDone.includes('הותקנה מהענן') && cloudDone.includes('ספרייה מלאה') && cloudDone.includes('cloud-e2e-1') && cloudDone.includes('7,674'), cloudDone);
    assert.deepStrictEqual(await installedList(), ['core:cloud-e2e-1', 'extended:cloud-e2e-1'], 'both staged (SHA-256 verified) databases reached the install step, core first');
    const COMBINED = fmt(CORE_BYTES + EXT_BYTES);
    const seen = await seenProgress();
    assert.ok(/ספריית יסוד · חלק 1 מתוך 2/.test(seen) && /הרחבה לספרייה מלאה · חלק 2 מתוך 2/.test(seen), seen);
    for (const line of seen.split('\n').flatMap((t) => t.split('\n'))) {
      const m = /· (\d+ (?:KB|MB)) \/ (\d+ (?:KB|MB)) · (\d+)%/.exec(line);
      if (m) assert.strictEqual(m[2], COMBINED, `every progress line shows the combined total (${line})`);
    }
    const recorded = await page.evaluate(() => JSON.parse(localStorage.getItem('kodeshread.librarySettings') || '{}').state?.installedCloud);
    assert.deepStrictEqual(recorded, { version: 'cloud-e2e-1', stage: 'full' }, 'the installed cloud version + stage are recorded');
    step(`older monolithic install -> core + extended in one flow: one bar over ${COMBINED}, core staged first, both installed`);

    const coreVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'assets', 'db', 'db-version.json'), 'utf8')).version;
    assert.ok(coreVersion, 'db-version.json has a version');
    const reopenManager = async () => {
      await page.goto(BASE + '/', { timeout: 180000 });
      await tid('open-library-manager').last().waitFor({ timeout: 180000 });
      await tid('open-library-manager').last().click();
      await tid('cloud-info').waitFor({ timeout: 60000 });
      // The card renders before the manifest answers: wait for its verdict (an action button, the error, or "up to date")
      // so the assertions below never race the (async) release check.
      await page.waitForFunction(
        () => {
          const card = [...document.querySelectorAll('[data-testid="cloud-library-card"]')].pop();
          return !!card && (!!card.querySelector('[data-testid^="cloud-download"],[data-testid="cloud-error"],[data-testid="cloud-offline"],[data-testid="cloud-all-installed"]') || /✓ הגרסה/.test(card.innerText));
        },
        null,
        { timeout: 60000 },
      );
    };
    const setRecord = (record) =>
      page.evaluate((r) => localStorage.setItem('kodeshread.librarySettings', JSON.stringify({ state: { manifestUrl: null, onboardingDismissed: true, installedCloud: r }, version: 1 })), record);

    // 1. Backward compatibility: a persisted v1 record of an older build ({ edition: 'classic', version }) loads cleanly (migrated).
    await setRecord({ edition: 'classic', version: coreVersion });
    await reopenManager();
    assert.strictEqual(await tid('cloud-download-update-full').count(), 1);
    assert.ok(!/בסיסית|מותקן כעת/.test(await tid('cloud-library-card').innerText()), 'a recorded classic install shows no tier');
    step('an older persisted { edition: classic } record loads cleanly: the install is offered the two-stage update, nothing to choose');

    // 2. ספריית יסוד installed (core of the cloud build): ONE button, "הרחב לספרייה מלאה", with only the extended size.
    cloud.current = manifestOf({ version: coreVersion });
    await setRecord({ version: coreVersion, stage: 'core' });
    await reopenManager();
    assert.strictEqual(await page.locator('[data-testid^="cloud-download"]:not([data-testid$="-size"])').count(), 1, 'a single expand button');
    assert.ok(clean(await tid('cloud-download-expand').innerText()).includes('הרחב לספרייה מלאה'), await tid('cloud-download-expand').innerText());
    assert.ok(clean(await tid('cloud-download-expand-size').innerText()).startsWith(fmt(EXT_BYTES)), `only the remaining extended size: ${await tid('cloud-download-expand-size').innerText()}`);
    assert.ok((await tid('cloud-installed-stage').innerText()).includes('ספריית יסוד'));
    await shot('cloud-expand');
    cloudRequests = [];
    await watchProgress();
    await tid('cloud-download-expand').click();
    await tid('job-status').waitFor();
    await page.waitForFunction(() => /הרחבה לספרייה מלאה · חלק 2 מתוך 2/.test((document.querySelector('[data-testid="job-status"]')?.innerText || '').replace(/[\u2066-\u2069]/g, '')), null, { timeout: 20000 }).catch(async (e) => {
      throw new Error(`${e.message}\nstatus: ${await page.locator('[data-testid="job-status"]').innerText().catch(() => '-')}\nresult: ${await page.locator('[data-testid="job-result"]').innerText().catch(() => '-')}\nrequests: ${cloudRequests}`);
    });
    await finishJob();
    assert.deepStrictEqual(cloudRequests, ['extended_library.db.zip.part-01', 'extended_library.db.zip.part-02'], 'expanding downloads ONLY the extended parts; core.db is never downloaded again');
    assert.deepStrictEqual(await installedList(), [`extended:${coreVersion}`]);
    for (const line of (await seenProgress()).split('\n')) {
      const m = /· (\d+ (?:KB|MB)) \/ (\d+ (?:KB|MB)) · (\d+)%/.exec(line);
      if (m) assert.strictEqual(m[2], fmt(EXT_BYTES), `the bar of an expansion is the extended size only (${line})`);
    }
    assert.deepStrictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('kodeshread.librarySettings')).state.installedCloud), { version: coreVersion, stage: 'full' });
    step('"הרחב לספרייה מלאה": one button with the extended size only; only the extended parts are downloaded, bar = extended size');

    // 2b. Pause / network drop / airplane mode / resume of the expansion: the bytes are never fetched twice, the bar never
    //     goes back, and the SHA-256 verified database is installed.
    await setRecord({ version: coreVersion, stage: 'core' });
    await reopenManager();
    const [E1, E2] = stages.extended.pkg.parts.map((p) => p.name);
    const E1_HALF = Math.floor(stages.extended.chunks[0].length / 2);
    cloudRequests = [];
    cloudRanges = [];
    cloudNet.cutOnce.add(E1); // the first answer for part 1 is cut half-way
    cloudNet.holdMs.set(E2, 4000); // part 2 stays in flight long enough to press "השהה"
    await watchProgress();
    await tid('cloud-download-expand').click();
    await tid('job-status').waitFor();
    assert.ok((await tid('job-download-hint').innerText()).includes('אפשר לצאת מהאפליקציה במהלך ההורדה') && !(await tid('job-download-hint').innerText()).includes('להשהות'), 'the job card says you can leave the app during the download (no pause wording)');
    await page.waitForFunction(() => /חלק 2 מתוך 2/.test((document.querySelector('[data-testid="job-status"]')?.innerText || '').replace(/[\u2066-\u2069]/g, '')), null, { timeout: 20000 });
    assert.deepStrictEqual(cloudRanges.slice(0, 2), [[E1, null], [E1, `bytes=${E1_HALF}-`]], 'after the drop, part 1 continued at the exact byte (HTTP Range), not from 0');
    await tid('job-pause').click();
    await tid('job-result').waitFor({ timeout: 20000 });
    const pausedText = await tid('job-result').innerText();
    assert.ok(pausedText.includes('ההורדה הושהתה') && pausedText.includes('ההתקדמות נשמרה'), pausedText);
    assert.deepStrictEqual(await installedList(), [], 'nothing is installed while paused');
    await page.evaluate(() => globalThis.__kodeshreadJobs.getState().clearResult());
    await tid('cloud-pending').waitFor();
    const extPct = Math.floor((stages.extended.chunks[0].length / EXT_BYTES) * 100);
    assert.ok((await tid('cloud-pending-status').innerText()).includes('ההורדה מושהית'));
    assert.ok(clean(await tid('cloud-pending-progress').innerText()).endsWith(`· ${extPct}%`), `the card shows the saved progress (${extPct}%): ${await tid('cloud-pending-progress').innerText()}`);
    await shot('cloud-paused');
    step(`network drop mid-part resumed with Range at byte ${E1_HALF}; "השהה" keeps ${extPct}% and the card offers "המשך הורדה"`);

    // Airplane mode, then "המשך הורדה": a clean waiting state; back online -> continues and installs.
    await page.context().setOffline(true);
    cloudNet.offline = true;
    cloudNet.holdMs.set(E2, 0);
    await tid('cloud-resume').click();
    await tid('job-status').waitFor();
    await page.waitForFunction(() => /ממתין לחיבור לרשת/.test(document.querySelector('[data-testid="job-status"]')?.innerText || ''), null, { timeout: 20000 }).catch(async (e) => {
      throw new Error(`${e.message}\nonLine: ${await page.evaluate(() => navigator.onLine)}\njob: ${JSON.stringify(await page.evaluate(() => globalThis.__kodeshreadJobs.getState().job))}\nresult: ${await tid('job-result').innerText().catch(() => '-')}\nseen: ${await seenProgress()}`);
    });
    assert.strictEqual(await page.evaluate(() => globalThis.__kodeshreadJobs.getState().job?.download), 'waiting_for_network');
    await shot('cloud-offline');
    await page.context().setOffline(false);
    cloudNet.offline = false;
    await finishJob();
    cloudNet.holdMs.clear();
    assert.deepStrictEqual(cloudRequests.filter((n) => n === E1).length, 2, 'part 1 was never downloaded again after the pause (verified on disk)');
    assert.deepStrictEqual(await installedList(), [`extended:${coreVersion}`], 'the resumed expansion is installed');
    const resumedPcts = (await seenProgress()).split('\n').map((l) => /· (\d+)%/.exec(l)).filter(Boolean).map((m) => Number(m[1]));
    assert.ok(resumedPcts.length > 2 && resumedPcts.every((v, i) => i === 0 || v >= resumedPcts[i - 1]), `monotonic across drop + pause + offline + resume: ${resumedPcts}`);
    assert.strictEqual(await tid('cloud-pending').count(), 0, 'no pending download left after the install');
    step('airplane mode -> "ממתין לחיבור לרשת…"; back online the resumed download completes, monotonic bar, installed');

    // 3. The expansion can be cancelled mid-way: nothing but extended parts were requested, the core record stays.
    await setRecord({ version: coreVersion, stage: 'core' });
    await reopenManager();
    cloudRequests = [];
    await tid('cloud-download-expand').click();
    await tid('job-status').waitFor();
    await page.waitForFunction(() => /חלק 2 מתוך 2/.test((document.querySelector('[data-testid="job-status"]')?.innerText || '').replace(/[\u2066-\u2069]/g, '')), null, { timeout: 20000 });
    await page.evaluate(() => globalThis.__kodeshreadJobs.getState().requestCancel());
    await tid('job-result').waitFor({ timeout: 40000 });
    assert.ok(!((await installedList()) || []).length, 'a cancelled expansion installs nothing');
    assert.ok(cloudRequests.every((n) => n.startsWith('extended_')), cloudRequests.join());
    assert.strictEqual((await page.evaluate(() => JSON.parse(localStorage.getItem('kodeshread.librarySettings')).state.installedCloud)).stage, 'core', 'core stays recorded as installed');
    await page.evaluate(() => globalThis.__kodeshreadJobs.getState().clearResult());
    await page.waitForFunction(() => !document.querySelector('[data-testid="job-result"]'));
    step('a cancelled expansion keeps ספריית יסוד and installs nothing; the card still offers הרחב');

    // 4. Up to date: the cloud version equals the installed full library.
    await setRecord({ version: coreVersion, stage: 'full' });
    cloud.current = manifestOf({ version: coreVersion });
    await reopenManager();
    assert.ok(!(await tid('cloud-library-card').innerText()).includes('קיים עדכון'), 'a legacy full install at the cloud version has no update');
    cloud.current = manifestOf();
    // The record is dropped again so the later steps see a plain library.
    await page.evaluate(() => {
      const k = 'kodeshread.librarySettings';
      const cur = JSON.parse(localStorage.getItem(k));
      cur.state.installedCloud = null;
      localStorage.setItem(k, JSON.stringify(cur));
    });
    assert.deepStrictEqual(classicRequests, [], 'the removed classic release is never requested');

    // Failure card: the exact sub-step + native error, and "copy error details".
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE }).catch(() => undefined);
    const diag = 'finalize:swap_file · rename failed: Device or resource busy [EBUSY]';
    await page.evaluate((d) => {
      const jobs = globalThis.__kodeshreadJobs.getState();
      jobs.start('buildCore', 'מסיים את הבנייה…', { resumable: true });
      globalThis.__kodeshreadJobs.getState().finish({ ok: false, message: 'הספרייה נבנתה במלואה, אבל שלב הסיום וההתקנה נכשל.', diagnostic: d, retryable: true });
    }, diag);
    await tid('job-error-details').waitFor();
    assert.strictEqual((await tid('job-error-details-text').innerText()).trim(), diag);
    assert.strictEqual((await tid('job-error-details-copy').innerText()).trim(), 'העתק פרטי שגיאה');
    await tid('job-error-details-copy').click();
    await page.waitForFunction(() => /הועתק|ההעתקה נכשלה/.test(document.querySelector('[data-testid="job-error-details-copy"]').innerText));
    const copied = (await tid('job-error-details-copy').innerText()).trim();
    if (copied.startsWith('הועתק')) {
      const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(() => null);
      if (clip != null) assert.ok(clip.startsWith(`קרן זוית error: ${diag}\n`) && /context: job buildCore/.test(clip), clip);
    }
    await shot('failure-diagnostic');
    await page.evaluate(() => globalThis.__kodeshreadJobs.getState().clearResult());
    await page.waitForFunction(() => !document.querySelector('[data-testid="job-result"]'));
    step(`failure card shows the sub-step diagnostic + copy button (${copied})`);

    await openAdvanced();
    await tid('remove-core').click();
    await tid('job-result').waitFor();
    const removed = await tid('job-result').innerText();
    assert.ok(removed.includes('הוסרה'), removed);
    assert.strictEqual(await tid('core-info').count(), 0);
    step('core library removed (personal library kept)');

    await page.goBack();
    await tid('library-filter').waitFor();
    assert.strictEqual(await tid('onboarding-card').count(), 0, 'no starter / welcome card: the whole library tree is the home screen');
    step('core removed: Home shows the library tree (no starter section, no welcome card)');

    // --- On-demand books: no full library -> the WHOLE cloud tree, one tap downloads a book ----------------------
    const bidi = (t) => t.replace(/[\u2066-\u2069]/g, ''); // bidi isolates are invisible
    await tid('index-error').waitFor();
    await tid('index-retry').click();
    await tid('library-filter').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid^="tree-sec-"]').length > 3, null, { timeout: 30000 });
    await shot('ondemand-tree');
    assert.ok(bookNet.requests.filter((r) => r === 'index').length >= 2, 'the index was requested again by the retry button');
    assert.strictEqual(await tid('index-error').count(), 0);
    // The tree lists every book of the index, not just some "starter" selection.
    const catalogCount = await page.evaluate(() => globalThis.__kodeshreadBookLibrary.getState().index.books.length);
    assert.strictEqual(catalogCount, bookIndex.books.length);
    await tid('library-filter').fill('בראשית');
    const genesis = titleOfBook('בראשית');
    await tid(`tree-book-${genesis.appBookId}`).first().waitFor({ timeout: 20000 });
    const marker = bidi(await tid(`book-cloud-${genesis.appBookId}`).innerText());
    assert.ok(/^☁/.test(marker) && /MB|KB/.test(marker), `a book that is not on the device is marked with ☁ and its size (${marker})`);
    step(`the whole cloud tree (${catalogCount} books) is shown with ☁ · size markers; offline-first-launch error -> retry`);

    // Nothing downloaded yet: the notice explains why the tree / search are here and what a tap on a ☁ book does.
    await tid('library-notice-empty').waitFor({ timeout: 10000 });
    assert.ok(/☁/.test(await tid('library-notice').innerText()), 'the notice explains the ☁ markers');
    assert.ok(await tid('library-notice-action').isVisible(), 'the notice offers the library download');
    await tid('open-search').click();
    await tid('search-library-notice-empty').waitFor({ timeout: 10000 });
    await shot('library-notice-search');
    await page.goBack();
    await tid('library-filter').waitFor();
    step('library notice: Home + Search explain browsing / opening / searching before the library is downloaded');

    // The Daily Study bar stays above the tree; a missing book offers the download (never a dead end).
    assert.ok(await tid('library-daily').isVisible(), 'the לימוד יומי bar is visible above the tree');
    const dailyBox = await tid('library-daily').boundingBox();
    const treeBox = await tid('library-filter').boundingBox();
    assert.ok(dailyBox.y + dailyBox.height <= treeBox.y + 2, 'the daily bar is above the tree');
    step('Daily Study bar: always visible above the library tree');

    // Tap: ONE Range request for that book, banner while it runs, then the reader opens it.
    bookNet.delayMs = 1200;
    bookNet.requests.length = 0;
    await tid(`tree-book-${genesis.appBookId}`).first().click();
    await tid('book-download-banner').waitFor({ timeout: 5000 });
    assert.ok((await tid('book-download-label').first().innerText()).includes('בראשית'));
    await shot('ondemand-loading');
    await tid('para-3').waitFor({ timeout: 30000 });
    bookNet.delayMs = 0;
    const ranges = bookNet.requests.filter((r) => r.startsWith('range:'));
    assert.strictEqual(ranges.length, 1, `one HTTP Range request for one book (${ranges.join(', ')})`);
    assert.deepStrictEqual(ranges[0], `range:${genesis.offset}-${genesis.offset + genesis.length - 1}`, 'exactly the slice of the book');
    assert.ok((await tid('para-3').innerText()).length > 5, 'verse text rendered from the downloaded book');
    await page.waitForFunction(() => !document.querySelector('[data-testid="book-download-banner"]'));
    step('tap on a ☁ book: downloads exactly its slice (1 Range request, SHA-256 verified) and opens it');

    // The commentary drawer: the commentaries are not on the device: offered for download, one tap or the main ones at once.
    await tid('para-3').click();
    await tid('missing-books').waitFor({ timeout: 20000 });
    const missingMain = tid('missing-download-main');
    await missingMain.waitFor();
    await shot('ondemand-drawer-missing');
    bookNet.requests.length = 0;
    await missingMain.click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="missing-download-main"]'), null, { timeout: 30000 });
    await tid('commentary-card-header').first().waitFor({ timeout: 30000 }).catch(() => undefined);
    assert.ok(bookNet.requests.some((r) => r.startsWith('range:')), 'the main commentaries were fetched with Range');
    await page.waitForFunction(() => /רש"י|אונקלוס/.test(document.body.innerText), null, { timeout: 30000 });
    await shot('ondemand-drawer-rashi');
    step('commentary drawer: missing commentaries offered, "הורד מפרשים עיקריים" brings them and the cards appear');

    // Back on the tree: the downloaded book has no ☁; re-opening it makes no request at all.
    await page.goBack();
    await tid('library-filter').waitFor();
    await tid('library-filter').fill('בראשית');
    await tid(`tree-book-${genesis.appBookId}`).first().waitFor();
    assert.strictEqual(await tid(`book-cloud-${genesis.appBookId}`).count(), 0, 'no ☁ once the book is on the device');
    bookNet.requests.length = 0;
    await tid(`tree-book-${genesis.appBookId}`).first().click();
    await tid('para-3').waitFor({ timeout: 10000 });
    assert.strictEqual(bookNet.requests.filter((r) => r.startsWith('range:')).length, 0, 'a downloaded book opens without any request');
    await page.goBack();
    assert.strictEqual(await tid('library-notice').count(), 0, 'Home: no notice once books are on the device (the ☁ markers tell them apart)');
    await tid('open-search').click();
    await tid('search-library-notice-partial').waitFor({ timeout: 10000 });
    await page.goBack();
    await tid('library-filter').waitFor();
    step('a downloaded book loses its ☁ and re-opens instantly with no download');

    // Multi-select: tick two more books (folders tick their books), no commentaries, download them together.
    await tid('library-filter-clear').click();
    await tid('pick-toggle').click();
    const numbers = titleOfBook('במדבר') || bookIndex.books.find((b) => !b.isCommentary && b.appBookId !== genesis.appBookId && b.part === 'core');
    await tid('library-filter').fill(numbers.title);
    await tid(`pick-book-${numbers.appBookId}`).first().waitFor({ timeout: 20000 });
    await tid(`pick-book-${numbers.appBookId}`).first().click();
    await tid('pick-level-none').click();
    assert.ok((await tid('pick-summary').innerText()).includes('1 נבחרו'), await tid('pick-summary').innerText());
    await shot('ondemand-pick');
    bookNet.requests.length = 0;
    await tid('pick-download').click();
    await page.waitForFunction((id) => globalThis.__kodeshreadBookLibrary && !document.querySelector(`[data-testid="book-cloud-${id}"]`) && document.querySelector(`[data-testid="tree-book-${id}"]`), numbers.appBookId, { timeout: 30000 });
    assert.strictEqual(bookNet.requests.filter((r) => r.startsWith('range:')).length, 1);
    assert.strictEqual(await tid('pick-bar').count(), 0, 'the selection bar closes after the download');
    step('multi-select: a ticked book downloads with the chosen commentary level (none), the bar closes');

    // The manager lists the downloaded books.
    await tid('open-library-manager').click();
    await tid('downloaded-books-card').waitFor();
    const countText = await tid('downloaded-books-count').innerText();
    assert.ok(/\d+ ספרים במכשיר/.test(countText), countText);
    await shot('ondemand-manager');
    step('library manager: the downloaded books card (count, update, remove)');

    // הורדה לפי מאגרים: the whole תנ"ך corpus, base books only, in one job; status per corpus; remove again.
    await tid('corpus-download-card').waitFor();
    await tid('corpus-row-tanach').waitFor({ timeout: 30000 });
    for (const id of ['corpus-row-bavli', 'corpus-row-halacha', 'corpus-row-shulchan-aruch', 'corpus-level-none', 'corpus-level-main', 'corpus-level-all']) assert.strictEqual(await tid(id).count(), 1, id);
    // ONE list, no overlap: no section next to a preset of the same books (no second תנ"ך, no "תלמוד" next to "בבלי").
    for (const id of ['corpus-row-talmud', 'corpus-row-preset-tanach', 'corpus-row-shelf-tanach']) assert.strictEqual(await tid(id).count(), 0, `${id} is gone`);
    const corpusLabels = await page.$$eval('[data-testid^="corpus-row-"]', (els) => els.map((e) => e.innerText.split('\n').map((t) => t.trim()).find((t) => t && !/^[☐☑▣]$/.test(t))));
    assert.strictEqual(new Set(corpusLabels).size, corpusLabels.length, `every corpus once: ${corpusLabels.join(', ')}`);
    // הלכה is the parent of its works: ticking it ticks שולחן ערוך; tapping it again clears.
    await tid('corpus-row-halacha').click();
    assert.strictEqual(await tid('corpus-row-shulchan-aruch').getAttribute('aria-checked'), 'true', 'the parent ticks its works');
    assert.ok(cleanCorpus(await tid('corpus-summary').innerText()).includes('נבחרו: הלכה'), await tid('corpus-summary').innerText());
    await tid('corpus-row-halacha').click();
    assert.strictEqual(await tid('corpus-row-shulchan-aruch').getAttribute('aria-checked'), 'false');
    assert.strictEqual(await tid('corpus-download').getAttribute('aria-disabled'), 'true', 'nothing selected: download disabled');
    assert.ok((await tid('corpus-summary').innerText()).includes('סמנו'), 'empty selection hint');
    await tid('corpus-level-none').click();
    // בראשית and במדבר (the sample's תנ"ך base books) were downloaded above: the corpus is complete without commentaries.
    await page.waitForFunction(() => /✓ במכשיר/.test(document.querySelector('[data-testid="corpus-status-tanach"]')?.textContent || ''), null, { timeout: 10000 });
    await tid('corpus-level-all').click();
    assert.ok(!/✓ במכשיר/.test(cleanCorpus(await tid('corpus-status-tanach').innerText())), 'with every commentary the corpus is incomplete again');
    await tid('corpus-level-none').click();
    step('corpus status: תנ"ך without commentaries = ✓ במכשיר (its books were downloaded one by one); with all commentaries it is incomplete');
    const bavliBase = bookIndex.books.filter((b) => !b.isCommentary && /בבלי/.test(b.category || ''));
    assert.ok(/ספרים ·/.test(cleanCorpus(await tid('corpus-status-bavli').innerText())), 'בבלי: nothing on the device yet');
    await tid('corpus-row-bavli').click();
    assert.strictEqual(await tid('corpus-row-bavli').getAttribute('aria-checked'), 'true');
    const sumText = cleanCorpus(await tid('corpus-summary').innerText());
    assert.ok(sumText.includes('נבחרו: תלמוד בבלי') && sumText.includes(`להורדה ${bavliBase.length} ספרים`), sumText);
    await shot('ondemand-corpora');
    bookNet.requests.length = 0;
    await tid('corpus-download').click();
    await page.waitForFunction(() => /✓ במכשיר/.test(document.querySelector('[data-testid="corpus-status-bavli"]')?.textContent || ''), null, { timeout: 60000 });
    assert.ok(bookNet.requests.some((r) => r.startsWith('range:')), 'the corpus was fetched with Range requests');
    assert.strictEqual(await tid('corpus-row-bavli').getAttribute('aria-checked'), 'false', 'the selection clears after a complete download');
    step('corpus download: "בבלי" without commentaries downloads every missing tractate in one job; its row turns ✓ במכשיר');
    // Ticked again: nothing to download, the downloaded copies can be removed (the confirm dialog is accepted).
    await tid('corpus-row-bavli').click();
    assert.ok(cleanCorpus(await tid('corpus-summary').innerText()).includes('כבר במכשיר'));
    assert.strictEqual(await tid('corpus-download').getAttribute('aria-disabled'), 'true', 'all there: nothing to download');
    await tid('corpus-remove').click();
    await page.waitForFunction(() => !/✓ במכשיר/.test(document.querySelector('[data-testid="corpus-status-bavli"]')?.textContent || ''), null, { timeout: 30000 });
    await tid('corpus-clear').click();
    assert.strictEqual(await tid('corpus-remove').count(), 0);
    step('corpus remove: the downloaded copies of a ticked corpus are deleted (they turn ☁ again)');

    // Every book on the device: no download buttons anywhere (Home toolbar, manager cards); updates / removal stay.
    await tid('downloaded-all').click();
    await tid('downloaded-all').waitFor({ state: 'detached', timeout: 90000 });
    await tid('cloud-all-installed').waitFor({ timeout: 10000 });
    for (const id of ['cloud-download-core', 'cloud-download-full', 'cloud-download-again', 'corpus-download', 'corpus-level-none', 'corpus-level-main', 'corpus-level-all']) assert.strictEqual(await tid(id).count(), 0, `${id} hidden once every book is on the device`);
    assert.strictEqual(cleanCorpus(await tid('corpus-title').innerText()), 'מאגרים במכשיר', 'the corpus card only removes now');
    assert.ok(/✓ במכשיר/.test(cleanCorpus(await tid('corpus-status-bavli').innerText())));
    for (const id of ['check-update', 'downloaded-check', 'downloaded-update', 'downloaded-remove']) assert.strictEqual(await tid(id).count(), 1, `${id} stays`);
    await shot('ondemand-all-installed-manager');
    await page.goBack();
    await tid('library-filter').waitFor();
    for (const id of ['pick-toggle', 'download-all', 'open-corpus-download', 'pick-bar']) assert.strictEqual(await tid(id).count(), 0, `Home: ${id} hidden once every book is on the device`);
    assert.strictEqual(await page.locator('[data-testid^="book-cloud-"]').count(), 0, 'no ☁ marker left');
    await shot('ondemand-all-installed-home');
    step('every book downloaded: Home has no בחירת ספרים / הורד הכל / מאגרים, the manager no download buttons (updates + removal stay)');
    // Back to a device without downloaded books (the package flows below start from nothing installed).
    await tid('open-library-manager').last().click();
    await tid('downloaded-remove').click();
    await tid('downloaded-all').waitFor({ timeout: 30000 });
    assert.strictEqual(await tid('cloud-all-installed').count(), 0);
    await tid('corpus-level-main').waitFor();
    step('removing the downloaded books brings the download buttons back');

    // The index is cached on the device: the whole tree shows again with no network (the cache is what the next launch reads).
    const cached = await page.evaluate(() => localStorage.getItem('kodeshread.booksIndex.v1'));
    assert.ok(cached && JSON.parse(cached).books.length === bookIndex.books.length, 'books-index.json is cached for offline launches');
    step('offline: the index is cached on the device (the next launch shows the whole tree without a network)');

    await tid('cloud-library-card').waitFor();
    step('the cloud library card (full / core download) stays one tap away in the manager');

    // First download, nothing installed: TWO clear choices with their exact sizes.
    await tid('cloud-download-core').waitFor({ timeout: 30000 });
    const cleanText = (t) => t.replace(/[\u2066-\u2069]/g, '');
    const coreSize = cleanText(await tid('cloud-download-core-size').innerText());
    const fullSize = cleanText(await tid('cloud-download-full-size').innerText());
    const fmt2 = (n) => (n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
    const CB = stages.core.pkg.totalZipBytes;
    const EB = stages.extended.pkg.totalZipBytes;
    assert.ok(coreSize.startsWith(fmt2(CB)) && coreSize.includes('506'), `ספריית יסוד: core size only (${coreSize})`);
    assert.ok(fullSize.startsWith(fmt2(CB + EB)) && fullSize.includes('7,674'), `ספרייה מלאה: combined size (${fullSize})`);
    assert.ok(cleanText(await tid('cloud-download-core').innerText()).includes('ספריית יסוד') && cleanText(await tid('cloud-download-full').innerText()).includes('הורד ספרייה מלאה'));
    assert.strictEqual(await page.locator('[data-testid="cloud-download-expand"], [data-testid^="cloud-download-update"]').count(), 0, 'no expand / update before anything is installed');
    await shot('cloud-choose');
    step('first download: two choices — ספריית יסוד (core size) and ספרייה מלאה (combined size)');

    // ספריית יסוד: core only, the extended parts are never requested.
    cloudRequests = [];
    await page.evaluate(() => {
      globalThis.__kodeshreadCloudInstalled = [];
    });
    await tid('cloud-download-core').click();
    await tid('job-result').waitFor({ timeout: 40000 });
    assert.deepStrictEqual(cloudRequests, ['core_library.db.zip.part-01', 'core_library.db.zip.part-02']);
    assert.deepStrictEqual(await page.evaluate(() => globalThis.__kodeshreadCloudInstalled), ['core:cloud-e2e-1']);
    assert.deepStrictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('kodeshread.librarySettings')).state.installedCloud), { version: 'cloud-e2e-1', stage: 'core' });
    assert.ok((await tid('job-result').innerText()).includes('ספריית יסוד'));
    await page.evaluate(() => globalThis.__kodeshreadJobs.getState().clearResult());
    await page.waitForFunction(() => !document.querySelector('[data-testid="job-result"]'));
    step('ספריית יסוד: only core parts downloaded and installed, stage recorded as core');

    // הורד ספרייה מלאה (one tap): core -> extended in ONE flow with ONE progress bar; core is installed as soon as it is staged.
    await page.evaluate(() => localStorage.setItem('kodeshread.librarySettings', JSON.stringify({ state: { manifestUrl: null, onboardingDismissed: false, installedCloud: null }, version: 1 })));
    cloudRequests = [];
    await page.evaluate(() => {
      globalThis.__seenProgress = [];
      globalThis.__kodeshreadCloudInstalled = [];
      globalThis.__progressTimer && clearInterval(globalThis.__progressTimer);
      globalThis.__progressTimer = setInterval(() => {
        const t = (document.querySelector('[data-testid="job-status"]')?.innerText || '').replace(/[\u2066-\u2069]/g, '');
        if (t && !globalThis.__seenProgress.includes(t)) globalThis.__seenProgress.push(t);
      }, 30);
    });
    await tid('cloud-download-full').click();
    await tid('job-result').waitFor({ timeout: 60000 });
    assert.deepStrictEqual(cloudRequests, ['core_library.db.zip.part-01', 'core_library.db.zip.part-02', 'extended_library.db.zip.part-01', 'extended_library.db.zip.part-02'], 'core -> extended, one after the other');
    assert.deepStrictEqual(await page.evaluate(() => globalThis.__kodeshreadCloudInstalled), ['core:cloud-e2e-1', 'extended:cloud-e2e-1'], 'core installed first, then the expansion');
    const seenLines = (await page.evaluate(() => globalThis.__seenProgress)).join('\n');
    assert.ok(/ספריית יסוד · חלק 1 מתוך 2/.test(seenLines) && /הרחבה לספרייה מלאה · חלק 2 מתוך 2/.test(seenLines), seenLines);
    const totals = new Set([...seenLines.matchAll(/\/ (\d+ (?:KB|MB)) · \d+%/g)].map((m) => m[1]));
    assert.deepStrictEqual([...totals], [fmt2(CB + EB)], `ONE total (core + extended) on every progress line: ${[...totals]}`);
    const pcts = [...seenLines.matchAll(/· (\d+)%/g)].map((m) => Number(m[1]));
    assert.ok(pcts.length > 2 && pcts.every((v, i) => i === 0 || v >= pcts[i - 1] - 0) , `the overall percentage only goes up: ${pcts}`);
    assert.deepStrictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('kodeshread.librarySettings')).state.installedCloud), { version: 'cloud-e2e-1', stage: 'full' });
    assert.ok(/ספרייה מלאה/.test(await tid('job-result').innerText()) && (await tid('job-result').innerText()).includes('7,674'));
    await page.evaluate(() => globalThis.__kodeshreadJobs.getState().clearResult());
    await page.waitForFunction(() => !document.querySelector('[data-testid="job-result"]'));
    step(`הורד ספרייה מלאה: core -> extended in one flow, one bar over ${fmt2(CB + EB)}, core installed first`);
    await page.goBack();
    await tid('open-library-manager').last().waitFor();

    // --- 3-screen first-launch onboarding (no library on the device here: the downloads above were mocked) ------------
    {
      const cleanOb = (t) => t.replace(/[⁦-⁩]/g, '');
      const reopenOnboarding = async () => {
        await tid('open-library-manager').last().click();
        await tid('manager-open-about').click();
        await tid('about-open-onboarding').click();
        await tid('onboarding-screen').waitFor();
      };
      const pagerTo = (x) => page.evaluate((v) => { document.querySelector('[data-testid="onboarding-pager"]').scrollLeft = v; }, x);
      const seenFlag = () => page.evaluate(() => JSON.parse(localStorage.getItem('kodeshread.librarySettings')).state.onboardingSeen);
      const jobDone = (timeout) => page.waitForFunction(() => !!globalThis.__kodeshreadJobs.getState().result, null, { timeout });
      const onHome = () => tid('open-library-manager').last().waitFor();

      // Gate: a device that already has books (personal / downloaded books here) is never sent to the onboarding, even when
      // it was not seen yet. (The redirect itself for a truly empty device is covered in `npm test`: shouldShowOnboarding.)
      await page.evaluate(() => { globalThis.__KODESHREAD_SKIP_ONBOARDING__ = false; globalThis.__kodeshreadLibrarySettings.getState().setOnboardingSeen(true); globalThis.__kodeshreadLibrarySettings.getState().setOnboardingSeen(false); });
      await new Promise((r) => setTimeout(r, 600));
      assert.strictEqual(await tid('onboarding-screen').count(), 0, 'no onboarding redirect on a device with books');
      await page.evaluate(() => { globalThis.__KODESHREAD_SKIP_ONBOARDING__ = true; });
      step('the first-launch gate leaves a device that already has books on Home');
      await reopenOnboarding();

      // Screen 1
      const welcome = cleanOb(await tid('onboarding-welcome').innerText());
      for (const t of ['ברוכים הבאים לקרן זוית', 'ספריית קודש שלמה בכיס — מהירה, נקייה ומותאמת ללימוד יומיומי.', 'ללא פרסומות', 'עבודה מלאה באופליין', 'לימוד יומי']) assert.ok(welcome.includes(t), `welcome: ${t}`);
      assert.strictEqual(cleanOb(await tid('onboarding-next').innerText()).trim(), 'המשך');
      const skipBox = await tid('onboarding-skip').boundingBox();
      assert.ok(skipBox.x < 120, `דלג sits at the top-end (left in RTL): x=${skipBox.x}`);
      const dot1 = await tid('onboarding-dot-1').boundingBox();
      const dot3 = await tid('onboarding-dot-3').boundingBox();
      assert.ok(dot1.x > dot3.x, 'pagination dots run right-to-left');
      await shot('onboarding-1');
      // Screen 2 (button)
      await tid('onboarding-next').click();
      const study = cleanOb(await tid('onboarding-study').innerText());
      for (const t of ['לומדים מהר ובנוחות', 'קפיצה מהירה בקיצורים', 'מקלידים "רמב"ם מלכים ז" או "שבת ב:" ופותחים ישר את המקור המדויק.', 'מפרשים לצד הטקסט', 'לחיצה על פסוק או קטע פותחת את רש"י, תוספות ואת שאר המפרשים.', 'לשוניות ולימוד יומי', 'לומדים בכמה ספרים במקביל, חוזרים ללשוניות שנסגרו, ופותחים דף יומי ורמב"ם יומי ישר ממסך הבית.']) assert.ok(study.includes(t), `study: ${t}`);
      assert.strictEqual(await tid('onboarding-skip').count(), 1, 'דלג on screen 2');
      await new Promise((r) => setTimeout(r, 500));
      await shot('onboarding-2');
      // Screen 3 by swiping the pager (scroll to the left edge = last page)
      await pagerTo(0);
      await page.waitForFunction(() => !document.querySelector('[data-testid="onboarding-skip"]'), null, { timeout: 10000 });
      assert.strictEqual(await tid('onboarding-next').count(), 0, 'no המשך / דלג on the action screen');
      const action = cleanOb(await tid('onboarding-action').innerText());
      const someBooks = await page.evaluate(() => !!document.querySelector('[data-testid="onboarding-action-subtitle"]')?.textContent?.includes('כבר הורדו ספרים'));
      assert.ok(action.includes('בוחרים איך מתחילים ללמוד') && (someBooks ? action.includes('כבר הורדו ספרים למכשיר.') && action.includes('כל ספר נוסף נפתח בלחיצה') : action.includes('כרגע לא מותקן אף ספר על המכשיר.') && action.includes('כל ספר נפתח בלחיצה ויורד למכשיר במקום')) && action.includes('ההורדה ממשיכה ברקע'), action);
      assert.ok(!/ספרי (ה)?דוגמה|מותקנים על המכשיר|כבר מותקנ/.test(action), 'no false claim of installed sample books');
      await tid('onboarding-download-core').waitFor({ timeout: 30000 });
      const CB2 = stages.core.pkg.totalZipBytes;
      const EB2 = stages.extended.pkg.totalZipBytes;
      const fmtOb = (n) => (n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
      const obCore = cleanOb(await tid('onboarding-size-core').innerText());
      const obFull = cleanOb(await tid('onboarding-size-full').innerText());
      assert.ok(obCore.startsWith(fmtOb(CB2)) && obCore.includes('506 ספרים'), `core size from the manifest (${obCore})`);
      assert.ok(obFull.startsWith(fmtOb(CB2 + EB2)) && obFull.includes('7,674 ספרים'), `full size from the manifest (${obFull})`);
      const coreBtn = cleanOb(await tid('onboarding-download-core').innerText());
      const fullBtn = cleanOb(await tid('onboarding-download-full').innerText());
      assert.ok(coreBtn.includes('הורד ספריית יסוד') && fullBtn.includes('הורד ספרייה מלאה'));
      assert.ok(action.includes('תנ"ך, משנה, בבלי, משנה תורה ושולחן ערוך עם המפרשים העיקריים. אפשר להרחיב בכל שלב.') && action.includes('כל מאגר אוצריא בהורדה אחת.') && action.includes('התחל ללמוד: אוריד ספרים לפי הצורך'));
      await shot('onboarding-3');
      step('onboarding screens 1-3: copy, RTL dots / דלג position, swipe + button, sizes and book counts from the cloud manifest');

      // ספריית יסוד: the real download flow, onboarding completed, back on Home with the job visible
      cloudRequests = [];
      await page.evaluate(() => { globalThis.__kodeshreadCloudInstalled = []; globalThis.__kodeshreadLibrarySettings.getState().setOnboardingSeen(false); });
      await tid('onboarding-download-core').click();
      await onHome();
      await tid('job-banner').waitFor({ timeout: 20000 }); // progress is visible on Home
      await jobDone(40000);
      assert.deepStrictEqual(cloudRequests, ['core_library.db.zip.part-01', 'core_library.db.zip.part-02'], 'onboarding core button = the manager core flow');
      assert.strictEqual(await seenFlag(), true, 'completion persisted');
      assert.strictEqual(await tid('onboarding-screen').count(), 0);
      await page.evaluate(() => globalThis.__kodeshreadJobs.getState().clearResult());
      step('onboarding "הורד ספריית יסוד": core download runs, onboarding marked complete, lands on Home');

      // ספרייה מלאה
      await reopenOnboarding();
      await pagerTo(0);
      await tid('onboarding-download-full').waitFor({ timeout: 30000 });
      cloudRequests = [];
      await page.evaluate(() => globalThis.__kodeshreadLibrarySettings.getState().setOnboardingSeen(false));
      await tid('onboarding-download-full').click();
      await onHome();
      await tid('job-banner').waitFor({ timeout: 20000 });
      await jobDone(60000);
      assert.deepStrictEqual(cloudRequests, ['core_library.db.zip.part-01', 'core_library.db.zip.part-02', 'extended_library.db.zip.part-01', 'extended_library.db.zip.part-02'], 'onboarding full button = the manager full flow');
      assert.strictEqual(await seenFlag(), true);
      await page.evaluate(() => globalThis.__kodeshreadJobs.getState().clearResult());
      step('onboarding "הורד ספרייה מלאה": core -> extended flow, onboarding complete, Home');

      // אוריד מאוחר יותר: no download
      await reopenOnboarding();
      await pagerTo(0);
      cloudRequests = [];
      await page.evaluate(() => globalThis.__kodeshreadLibrarySettings.getState().setOnboardingSeen(false));
      await tid('onboarding-later').click();
      await onHome();
      assert.strictEqual(await seenFlag(), true);
      await new Promise((r) => setTimeout(r, 500));
      assert.deepStrictEqual(cloudRequests, [], 'אוריד מאוחר יותר starts no download');
      assert.strictEqual(await tid('job-status').count(), 0);
      step('onboarding "אוריד מאוחר יותר": completes without downloading');

      // בחירת מאגרים להורדה (on-demand libraries): onboarding completed, the manager's corpus card on top of Home.
      await reopenOnboarding();
      await pagerTo(0);
      if (await tid('onboarding-pick-corpora').count()) {
        await page.evaluate(() => globalThis.__kodeshreadLibrarySettings.getState().setOnboardingSeen(false));
        cloudRequests = [];
        await tid('onboarding-pick-corpora').click();
        await tid('corpus-download-card').waitFor({ timeout: 20000 });
        assert.strictEqual(await seenFlag(), true);
        assert.deepStrictEqual(cloudRequests, [], 'choosing corpora starts no download by itself');
        await page.goBack();
        await onHome();
        step('onboarding "בחירת מאגרים להורדה": completes the onboarding and opens the corpus picker (Back = Home)');
      } else {
        await tid('onboarding-later').click();
        await onHome();
      }

      // דלג on screen 1
      await reopenOnboarding();
      await page.evaluate(() => globalThis.__kodeshreadLibrarySettings.getState().setOnboardingSeen(false));
      await tid('onboarding-skip').click();
      await onHome();
      assert.strictEqual(await seenFlag(), true);
      await page.evaluate(() => { globalThis.__KODESHREAD_SKIP_ONBOARDING__ = true; });
      step('onboarding "דלג": completes and goes Home; re-openable from About ("מדריך פתיחה")');
    }

    await tid('open-library-manager').last().click();
    await tid('library-manager').waitFor();
    step('the manager (import / cloud library) opens from Home');

    // The books read above left tabs / a search query behind; the catalog checks below start clean.
    await page.goBack();
    await page.evaluate(() => ['kodeshread.tabs', 'kodeshread.search'].forEach((k) => localStorage.removeItem(k)));
    await page.goto(BASE + '/', { timeout: 180000 });
    const secRows = page.locator('[data-testid^="tree-sec-"]');
    await secRows.first().waitFor({ timeout: 180000 });
    assert.strictEqual(await tid('onboarding-card').count(), 0);
    step('web preview restores the sample library on reload');
    assert.strictEqual(await tid('library-daily').count() >= 1, true, 'the daily bar is part of the full-library home screen too');

    // --- Canonical catalog, RTL cascading columns --------------------------------------------
    // (Runs after the manager flow: no saved column path yet.)
    const box = async (id) => tid(id).boundingBox();
    const sec = (name, scope = '') => page.locator(`${scope} [data-testid^="tree-sec-"]`, { hasText: name }).first();
    assert.strictEqual(await page.locator('[data-testid^="library-mode-"]').count(), 0, 'ONE library tree: no ספרי בסיס / מפרשים לפי ספר switch');
    assert.ok(!/ספרי בסיס|מפרשים לפי ספר/.test(await page.locator('body').innerText()), 'no view names on Home');
    assert.strictEqual(await tid('library-column-1').count(), 0, 'only the root column at first');
    const root0 = await box('library-column-0');
    assert.ok(root0.x + root0.width > 380, 'root column hugs the right edge');
    const rootNames = (await secRows.allInnerTexts()).map((t) => t.split('\n').find((x) => /[א-ת]/.test(x)));
    // מחשבה ומוסר: the sample's extra book (extraBooks/אוצריא/מחשבת ישראל/..., merged by build-db --extra-books).
    assert.deepStrictEqual(rootNames, ['תנ"ך', 'משנה', 'תלמוד בבלי', 'הלכה', 'מחשבה ומוסר'], 'canonical section order; empty sections hidden');
    await sec('תנ"ך').click();
    await tid('library-column-1').waitFor();
    assert.strictEqual(await sec('תנ"ך').getAttribute('aria-selected'), 'true', 'active section highlighted');
    const sub = page.locator('[data-testid="library-column-1"] [data-testid^="tree-sec-"]').first();
    const subName = (await sub.innerText()).split('\n')[0];
    assert.strictEqual(subName, 'תורה');
    await sub.click();
    await tid('library-column-2').waitFor();
    await page.waitForTimeout(500); // auto-scroll to the new column
    const books2 = await page.locator('[data-testid="library-column-2"] [data-testid^="tree-book-"]').allInnerTexts();
    assert.deepStrictEqual(books2.map((t) => t.split('\n')[0]), ['בראשית', 'במדבר'], 'Torah order (alphabetical would put במדבר first); base books only');
    // Book rows: icon + full title; the only extra is the `מפרשים (N)` pill of a book with commentaries (no ⇄ מקביל buttons).
    assert.strictEqual(await page.locator('[data-testid^="tree-parallel-"]').count(), 0, 'no parallel pills in the book rows');
    assert.deepStrictEqual(await page.locator('[data-testid="library-column-2"] [data-testid^="tree-comm-"]').evaluateAll((els) => els.map((e) => e.dataset.testid)), ['tree-comm-1'], 'only בראשית (with commentaries) has a מפרשים pill');
    assert.strictEqual((await tid('tree-book-1').innerText()).trim(), 'בראשית', 'title only, clearly visible');
    assert.ok(await tid('tree-book-1').isVisible());
    { const bw = (await box('tree-book-1')).width; assert.ok(bw > 120, `the title gets the full row width (${bw})`); }
    const [c0, c1, c2] = [await box('library-column-0'), await box('library-column-1'), await box('library-column-2')];
    assert.ok(c2.x < c1.x && c1.x < c0.x, `columns flow right-to-left (${c0.x}, ${c1.x}, ${c2.x})`);
    assert.ok(c2.x >= -1 && c1.x + c1.width <= 401, 'new column revealed with its parent beside it');
    assert.ok(c1.width >= 400 * 0.42 && c1.width <= 400 * 0.52, `phone: ~2 columns (${c1.width}px)`);
    const crumbs = await tid('library-breadcrumb').innerText();
    assert.ok(crumbs.includes('תנ"ך') && crumbs.includes(subName), `breadcrumb: ${crumbs}`);
    // Column titles and section / book names: flush right (text-align + rendered text position).
    const colText = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid^="library-column-"]')].flatMap((col) => {
        const cb = col.getBoundingClientRect();
        return [...col.querySelectorAll('div, span')]
          .filter((e) => !e.children.length && /[א-ת]{2}/.test(e.innerText || '') && e.getBoundingClientRect().height > 0 && e.getBoundingClientRect().width > 60)
          .map((e) => {
            const r = document.createRange();
            r.selectNodeContents(e);
            const t = r.getBoundingClientRect();
            return { text: e.innerText.trim(), align: getComputedStyle(e).textAlign, gapRight: cb.right - t.right, gapLeft: t.left - cb.left };
          });
      }),
    );
    assert.ok(colText.length >= 3, `column labels found (${colText.length})`);
    for (const t of colText) assert.ok(t.align === 'right' && t.gapRight < t.gapLeft, `"${t.text}" flush right (${t.align}, ${Math.round(t.gapRight)} / ${Math.round(t.gapLeft)})`);
    const filterAlign = await tid('library-filter').evaluate((el) => getComputedStyle(el).textAlign);
    assert.strictEqual(filterAlign, 'right', 'the live filter is right-aligned');
    await shot('columns');
    step(`columns open right-to-left in canonical order: תנ"ך ‹ ${subName} ‹ בראשית, במדבר (${Math.round(c1.width)}px each)`);

    // A sibling at the root is one tap away (no "back"); the deeper columns are replaced.
    await page.mouse.move(200, 400);
    await page.mouse.wheel(400, 0); // reveal the root column again (it scrolled off to the right)
    await sec('תלמוד בבלי', '[data-testid="library-column-0"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-column-2"]'));
    const shas = await page.locator('[data-testid="library-column-1"] [data-testid^="tree-book-"]').allInnerTexts();
    assert.deepStrictEqual(shas.map((t) => t.split('\n')[0]), ['שבת', 'ראש השנה', 'תענית'], 'Shas order (alphabetical would start with ראש השנה)');
    await tid('library-crumb-root').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-column-1"]'));
    step('Bavli in Shas order; switch siblings with one tap; breadcrumb jumps back');

    // --- Parallel works are standalone books in their own section ----------------------------------
    await sec('משנה', '[data-testid="library-column-0"]').click();
    await sec('סדר מועד', '[data-testid="library-column-1"]').click();
    await tid('library-column-2').waitFor();
    const mishna = await page.locator('[data-testid="library-column-2"] [data-testid^="tree-book-"]').allInnerTexts();
    assert.deepStrictEqual(mishna.map((t) => t.split('\n')[0]), ['משנה שבת']);
    assert.strictEqual(await page.locator('[data-testid^="tree-parallel-"]').count(), 0, 'no parallel pill; a standalone book row');
    await shot('parallel-standalone');
    await tid('library-crumb-root').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-column-1"]'));
    step('משנה שבת: a standalone parallel work under משנה ‹ סדר מועד, not a commentary of שבת');

    // --- Live filter -----------------------------------------------------------------------------
    await tid('library-filter').fill('שבת');
    await tid('library-results').waitFor();
    const hit = await page.locator('[data-testid="library-results"] [data-testid^="tree-book-"]').allInnerTexts();
    assert.deepStrictEqual(hit.slice(0, 2).map((t) => t.split('\n')[0]), ['משנה שבת', 'שבת'], 'canonical order: the Mishnah, then the Bavli');
    assert.ok(hit[1].includes('תלמוד בבלי'), 'result shows its section');
    // A section whose NAME contains the query keeps its subtree: מח*שבת* ישראל (the sample's extra book) follows, in section order.
    assert.deepStrictEqual(hit.slice(2).map((t) => t.split('\n')), [['אורות התשובה', 'מחשבה ומוסר › מחשבת ישראל › מחברי זמננו › כתבי הרב קוק']]);
    await tid('library-filter').fill('zzzz');
    await tid('library-filter-empty').waitFor();
    await tid('library-filter-clear').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-results"]'));
    step('live filter');

    // --- Extra books (Otzaria's extraBooks/אוצריא, merged into the same categories by build-db --extra-books) ---------
    await sec('מחשבה ומוסר', '[data-testid="library-column-0"]').click();
    await sec('מחשבת ישראל', '[data-testid="library-column-1"]').click();
    await sec('מחברי זמננו', '[data-testid="library-column-2"]').click();
    await sec('כתבי הרב קוק', '[data-testid="library-column-3"]').click();
    await tid('library-column-4').waitFor();
    const kook = await page.locator('[data-testid="library-column-4"] [data-testid^="tree-book-"]').allInnerTexts();
    assert.deepStrictEqual(kook.map((t) => t.split('\n')[0]), ['אורות התשובה'], 'the extra book sits in its Otzaria folder, no "extraBooks" level');
    assert.ok(!(await tid('library-breadcrumb').innerText()).includes('extra'), 'breadcrumb without extraBooks');
    await tid('library-crumb-root').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-column-1"]'));
    await tid('library-filter').fill('אורות');
    await tid('library-results').waitFor();
    const extraHits = await page.locator('[data-testid="library-results"] [data-testid^="tree-book-"]').allInnerTexts();
    assert.deepStrictEqual(extraHits.map((t) => t.split('\n')), [['אורות התשובה', 'מחשבה ומוסר › מחשבת ישראל › מחברי זמננו › כתבי הרב קוק']]);
    await page.locator('[data-testid="library-results"] [data-testid^="tree-book-"]').first().click();
    await page.waitForURL(/\/reader/);
    await tid('para-4').waitFor({ timeout: 30000 });
    assert.ok((await tid('para-4').innerText()).startsWith('התעוררת דרישת התשובה'), 'the extra book reads from the library database');
    await tid('toc-button').click();
    await tid('toc-col-0').waitFor();
    await page.waitForTimeout(450);
    const extraToc = await page.locator('[data-testid="toc-col-0"] [data-testid^="toc-node-"]').allInnerTexts();
    // The file's empty `<h2></h2>` above the chapters is no entry: its chapters are promoted to the first column.
    assert.deepStrictEqual(extraToc.map((t) => t.replace(/[\u200e\u200f‹›]/g, '').trim()), ['הקדמה', 'פתיחה', 'פרק א', 'פרק ב', 'פרק ג']);
    await shot('extra-book-toc');
    await page.locator('[data-testid="toc-col-0"] [data-testid^="toc-node-"]', { hasText: 'פרק ב' }).click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="toc-drawer"]') || document.querySelector('[data-testid="toc-drawer"]').getBoundingClientRect().right <= 1, null, { timeout: 5000 }).catch(() => undefined);
    await tid('para-24').waitFor({ timeout: 10000 });
    assert.ok((await tid('para-24').innerText()).includes('תשובה'), 'פרק ב opened');
    await page.goBack();
    await tid('library-filter').waitFor();
    await tid('library-filter-clear').click().catch(() => tid('library-filter').fill(''));
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-results"]'));
    if (await tid('library-crumb-root').last().count()) await tid('library-crumb-root').last().click();
    await sec('מחשבה ומוסר', '[data-testid="library-column-0"]').click();
    await sec('מחשבת ישראל', '[data-testid="library-column-1"]').click();
    await sec('מחברי זמננו', '[data-testid="library-column-2"]').click();
    await sec('כתבי הרב קוק', '[data-testid="library-column-3"]').click();
    await tid('library-column-4').waitFor();
    // Its empty `<h2></h2>` above the chapters is no TOC entry: the Library's level-1 TOC lists the chapters themselves.
    await tid('tree-toc-toggle-20').click();
    await tid('tree-toc-item-20-23').waitFor({ timeout: 10000 });
    const kookToc = await page.locator('[data-testid="library-column-5"] [data-testid^="tree-toc-item-20-"]').allInnerTexts();
    assert.deepStrictEqual(kookToc.map((t) => t.split('\n')[0].replace(/[\u200e\u200f]/g, '').trim()), ['הקדמה', 'פתיחה', 'פרק א', 'פרק ב', 'פרק ג'], 'promoted chapters at level 1, no blank row');
    assert.deepStrictEqual(
      await page.locator('[data-testid="library-column-5"] [data-testid^="tree-toc-item-20-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid'))),
      ['tree-toc-item-20-3', 'tree-toc-item-20-8', 'tree-toc-item-20-15', 'tree-toc-item-20-23', 'tree-toc-item-20-29'],
    );
    await tid('tree-toc-item-20-23').click();
    await page.waitForURL(/\/reader/);
    await tid('para-24').waitFor({ timeout: 30000 });
    assert.ok((await tid('para-24').innerText()).includes('תשובה'), 'level-1 TOC entry פרק ב opens the reader there');
    await page.goBack();
    await tid('library-filter').last().waitFor();
    step('extra books: אורות התשובה (extraBooks) in מחשבה ומוסר › ... › כתבי הרב קוק; level-1 TOC + reader TOC: empty heading removed, chapters promoted -> פרק ב');

    // --- ארבעה טורים: the one-book Tur as its four parts; level-1 TOC expand buttons ---------------------------------
    const tidL = (id) => tid(id).last(); // expo-router web can keep a hidden copy of a screen underneath
    if (await tidL('library-crumb-root').count()) await tidL('library-crumb-root').click();
    await sec('הלכה', '[data-testid="library-column-0"]').click();
    await sec('ארבעה טורים', '[data-testid="library-column-1"]').click();
    await tidL('library-column-2').waitFor();
    const partRows = page.locator('[data-testid="library-column-2"] [data-testid^="tree-part-18-"]');
    assert.deepStrictEqual((await partRows.allInnerTexts()).map((t) => t.split('\n')[0].trim()), ['טור אורח חיים', 'טור יורה דעה', 'טור אבן העזר', 'טור חושן משפט']);
    assert.strictEqual(await tidL('tree-book-18').count(), 0, 'no combined "טור" row');
    assert.strictEqual(await page.locator('[data-testid="library-column-2"] [data-testid^="tree-comm-18-p"]').count(), 4, 'each part: the Tur\'s commentaries');
    const ydToggle = tidL('tree-toc-toggle-18-p1');
    await ydToggle.waitFor({ timeout: 10000 });
    assert.deepStrictEqual([await ydToggle.getAttribute('aria-label'), await ydToggle.getAttribute('aria-expanded')], ['הרחב תוכן עניינים', 'false']);
    assert.ok(!(await tidL('tree-part-18-1').evaluate((title) => !!title.querySelector('[data-testid^="tree-toc-toggle-"]'))), 'the pill is not inside the title\'s press target');
    { // the same pill as `מפרשים (N)`, beside it on the line under the title
      const [comm, toc] = [await tidL('tree-comm-18-p1').boundingBox(), await ydToggle.boundingBox()];
      assert.ok(Math.abs(comm.y - toc.y) < 2 && Math.abs(comm.height - toc.height) < 2, `same line, same height (${comm.y}/${toc.y})`);
      assert.ok(toc.x + toc.width <= comm.x + 1, 'to the left of מפרשים (RTL: next to it)');
      assert.strictEqual((await ydToggle.innerText()).trim(), 'תוכן');
      const look = (id) => tidL(id).evaluate((el) => { const c = getComputedStyle(el); return [c.borderTopLeftRadius, c.borderTopWidth, c.borderTopColor].join(' '); });
      assert.strictEqual(await look('tree-toc-toggle-18-p1'), await look('tree-comm-18-p1'), 'same pill style');
    }
    await ydToggle.click();
    await tidL('library-column-3').waitFor();
    await tidL('tree-toc-item-18-p1-19').waitFor({ timeout: 10000 });
    const ydItems = page.locator('[data-testid="library-column-3"] [data-testid^="tree-toc-item-18-p1-"]');
    assert.deepStrictEqual((await ydItems.allInnerTexts()).map((t) => t.replace(/[\u200e‹]/g, '').trim()), ['סימן א', 'סימן ב', 'סימן ג'], 'טור יורה דעה: its simanim directly, in the next column');
    assert.deepStrictEqual([await ydToggle.getAttribute('aria-label'), await ydToggle.getAttribute('aria-expanded')], ['כווץ תוכן עניינים', 'true']);
    assert.ok((await tidL('library-column-3').innerText()).startsWith('תוכן עניינים: טור יורה דעה'), 'column title');
    assert.ok((await tidL('library-breadcrumb').innerText()).includes('טור יורה דעה'));
    await tidL('tree-open-base-18').waitFor(); // like the commentaries column: "פתח את טור יורה דעה" first
    { const [c2, c3] = [await tidL('library-column-2').boundingBox(), await tidL('library-column-3').boundingBox()]; assert.ok(c3.x < c2.x, 'the next column opens to the left'); }
    await shot('tur-parts-toc');
    // `מפרשים` replaces it (one deeper column at a time), the TOC pill brings it back; a second tap closes it.
    await tidL('tree-comm-18-p1').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid^="tree-toc-item-18-p1-"]'), null, { timeout: 5000 });
    assert.strictEqual(await ydToggle.getAttribute('aria-expanded'), 'false');
    await ydToggle.click();
    await tidL('tree-toc-item-18-p1-19').waitFor({ timeout: 10000 });
    await ydToggle.click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-column-3"]'), null, { timeout: 5000 });
    assert.strictEqual(await ydToggle.getAttribute('aria-label'), 'הרחב תוכן עניינים');
    step('ארבעה טורים: טור אורח חיים / יורה דעה / אבן העזר / חושן משפט; a `תוכן עניינים` pill beside `מפרשים (1)` opens טור יורה דעה\'s simanim in the next column, a second tap closes it');

    // A level-1 entry opens the reader at its line, in the part's own tab; the book row opens the part at its start.
    await ydToggle.click();
    await tidL('tree-toc-item-18-p1-21').waitFor({ timeout: 10000 });
    await tidL('tree-toc-item-18-p1-21').click();
    await page.waitForURL(/\/reader/);
    await tidL('para-21').waitFor({ timeout: 20000 });
    await page.waitForFunction(() => { const st = JSON.parse(localStorage.getItem('kodeshread.tabs')).state; const t = st.tabs.find((x) => x.tabId === st.activeTabId); return t && t.currentLineIndex === 21; }, null, { timeout: 10000 });
    const turTab = () => page.evaluate(() => { const st = JSON.parse(localStorage.getItem('kodeshread.tabs')).state; const t = st.tabs.find((x) => x.tabId === st.activeTabId); return [t.bookId, t.bookTitle, t.part, t.currentLineIndex]; });
    assert.deepStrictEqual(await turTab(), [18, 'טור', 'יורה דעה', 21]);
    assert.ok((await page.locator('[data-testid^="tab-"][aria-selected="true"]').last().innerText()).includes('טור יורה דעה'));
    assert.strictEqual(await page.locator('[data-testid="para-16"]').count(), 0, 'nothing of אורח חיים in the יורה דעה tab');
    await tidL('toc-button').click();
    await tidL('toc-col-0').waitFor();
    await page.waitForTimeout(400);
    assert.deepStrictEqual((await page.locator('[data-testid="toc-col-0"] [data-testid="toc-label"]').allInnerTexts()).map((t) => t.trim()), ['סימן א', 'סימן ב', 'סימן ג'], 'the reader TOC is the part\'s');
    await tidL('toc-close').click();
    await page.goBack();
    await tidL('tree-part-18-3').waitFor({ timeout: 20000 });
    await tidL('tree-part-18-3').click();
    await page.waitForURL(/\/reader/);
    await tidL('para-33').waitFor({ timeout: 20000 });
    await page.waitForFunction(() => { const st = JSON.parse(localStorage.getItem('kodeshread.tabs')).state; const t = st.tabs.find((x) => x.tabId === st.activeTabId); return t && t.part === 'חושן משפט'; }, null, { timeout: 10000 });
    assert.deepStrictEqual((await turTab()).slice(2), ['חושן משפט', 33], 'טור חושן משפט opens at its first line');
    assert.strictEqual(await page.locator('[data-testid="para-32"]').count(), 0, 'nothing of אבן העזר above it');
    await page.goBack();
    await tidL('library-column-2').waitFor({ timeout: 20000 });
    step('a level-1 entry opens טור יורה דעה at סימן ב (scoped window + TOC); the טור חושן משפט row opens at its start');

    // Shulchan Aruch: the `תוכן` column lists its halachot (topic data injected, like e2e:reader), each with its simanim.
    await page.evaluate(() => {
      const T = (t, from, to) => ({ t, from, to });
      globalThis.__KODESHREAD_HALACHA_TOPICS__ = {
        pending: false,
        sa: { oc: [T('הלכות הנהגת אדם בבוקר', 1, 7), T('הלכות ציצית', 8, 24), T('הלכות תפילין', 25, 30)], yd: [T('הלכות שחיטה', 1, 9)], eh: [T('הלכות אישות', 1, 9)], cm: [T('הלכות דיינים', 1, 9)] },
        tur: { oc: [T('הלכות ציצית', 8, 24)], yd: [T('הלכות שחיטה', 1, 9)], eh: [T('הלכות אישות', 1, 9)], cm: [T('הלכות דיינים', 1, 9)] },
        turFallback: [],
      };
    });
    await tidL('library-crumb-root').click();
    await sec('הלכה', '[data-testid="library-column-0"]').click();
    await sec('שולחן ערוך', '[data-testid="library-column-1"]').click();
    await tidL('tree-toc-toggle-17').waitFor({ timeout: 10000 });
    await tidL('tree-toc-toggle-17').click();
    await page.locator('[data-testid="library-column-3"] [data-testid^="tree-toc-item-17-"]').first().waitFor({ timeout: 10000 });
    const saItems = page.locator('[data-testid="library-column-3"] [data-testid^="tree-toc-item-17-"]');
    assert.deepStrictEqual((await saItems.allInnerTexts()).map((t) => t.split('\n')[0].replace(/[\u200e‹]/g, '').trim()), ['הלכות הנהגת אדם בבוקר', 'הלכות ציצית', 'הלכות תפילין'], 'שולחן ערוך: halachot, not simanim');
    const saIds = await saItems.evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
    const tzitzitId = saIds[1];
    assert.strictEqual((await tidL(tzitzitId.replace('tree-toc-item-', 'tree-toc-range-')).innerText()).trim(), 'סימן ח – סימן כד', 'the simanim of the halacha');
    await tidL(tzitzitId).click();
    await page.waitForURL(/\/reader/);
    const tzLine = Number(tzitzitId.split('-').pop());
    await page.waitForFunction((line) => { const st = JSON.parse(localStorage.getItem('kodeshread.tabs')).state; const t = st.tabs.find((x) => x.tabId === st.activeTabId); return t && t.bookId === 17 && t.currentLineIndex === line; }, tzLine, { timeout: 10000 });
    await tidL(`para-${tzLine}`).waitFor({ timeout: 20000 });
    await page.goBack();
    await tidL('library-column-2').waitFor({ timeout: 20000 });
    await page.evaluate(() => { delete globalThis.__KODESHREAD_HALACHA_TOPICS__; });
    step('שולחן ערוך: `תוכן` lists הלכות הנהגת אדם בבוקר / ציצית / תפילין (with סימן ח – סימן כד), a halacha opens at its first siman');

    // Other books: ▾ next to a book with a TOC (a tractate: its dapim), none for a book without one / with a single heading.
    await tidL('library-crumb-root').click();
    await sec('תנ"ך', '[data-testid="library-column-0"]').click();
    await sec('תורה', '[data-testid="library-column-1"]').click();
    await tidL('tree-toc-toggle-1').waitFor({ timeout: 10000 });
    await tidL('tree-toc-toggle-1').click();
    await page.locator('[data-testid="library-column-3"] [data-testid^="tree-toc-item-1-"]').first().waitFor({ timeout: 10000 });
    const gen = (await page.locator('[data-testid^="tree-toc-item-1-"]').allInnerTexts()).map((t) => t.replace(/[\u200e‹]/g, '').trim());
    assert.deepStrictEqual(gen.slice(0, 2), ['פרק א', 'פרק ב'], `בראשית: ${gen.slice(0, 3)}`);
    assert.ok(gen.length >= 20, `virtualized rows of the 50 chapters (${gen.length})`);
    await tidL('tree-comm-1').click();
    await tidL('tree-commentary-4').waitFor();
    await tidL('tree-toc-toggle-4').waitFor({ timeout: 10000 }); // רש"י על בראשית: several chapters
    assert.strictEqual(await tidL('tree-toc-toggle-5').count(), 0, 'גור אריה (one TOC heading): no pill');
    await tidL('tree-toc-toggle-4').click(); // a commentary's TOC opens next to the commentaries column
    await tidL('library-column-4').waitFor();
    await page.locator('[data-testid="library-column-4"] [data-testid^="tree-toc-item-4-"]').first().waitFor({ timeout: 10000 });
    await tidL('library-crumb-root').click();
    await sec('תלמוד בבלי', '[data-testid="library-column-0"]').click();
    await tidL('tree-toc-toggle-13').waitFor({ timeout: 10000 });
    await tidL('tree-toc-toggle-13').click();
    await page.locator('[data-testid="library-column-2"] [data-testid^="tree-toc-item-13-"]').first().waitFor({ timeout: 10000 });
    assert.ok(/^דף ב/.test((await page.locator('[data-testid^="tree-toc-item-13-"]').first().innerText()).trim()), 'ראש השנה: its dapim');
    await page.locator('[data-testid^="tree-toc-item-13-"]').nth(1).click();
    await page.waitForURL(/\/reader/);
    await page.waitForFunction(() => { const st = JSON.parse(localStorage.getItem('kodeshread.tabs')).state; const t = st.tabs.find((x) => x.tabId === st.activeTabId); return t && t.bookId === 13 && t.currentLineIndex > 1; }, null, { timeout: 10000 });
    await page.goBack();
    await tidL('library-crumb-root').waitFor({ timeout: 20000 });
    await tidL('library-crumb-root').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-column-1"]'));
    // From a filter result: the tree at that book with its TOC column open.
    await tidL('library-filter').fill('ראש השנה');
    await tidL('library-results').waitFor();
    await tidL('tree-toc-toggle-13').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-results"]'));
    await page.locator('[data-testid^="library-column-"] [data-testid^="tree-toc-item-13-"]').first().waitFor({ timeout: 10000 });
    await tidL('library-crumb-root').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="library-column-1"]'));
    step('`תוכן עניינים` on every book with a TOC: בראשית פרקים, a commentary\'s own TOC, ראש השנה דפים (tap -> reader at the daf), from a filter result; no pill without a TOC');

    // --- One tree: a base book's commentaries open from its `מפרשים (N)` pill ------------------------------------
    if (await tid('library-crumb-root').count()) await tid('library-crumb-root').click();
    await sec('תנ"ך').click();
    await sec('תורה', '[data-testid="library-column-1"]').click();
    await tid('tree-book-1').waitFor();
    await tid('tree-book-2').waitFor(); // every base book is in the one tree, with or without commentaries
    assert.strictEqual(await tid('tree-comm-2').count(), 0, 'במדבר has no commentaries: no pill');
    assert.ok(cleanCorpus(await tid('tree-comm-1').innerText()).startsWith('מפרשים (8)'), await tid('tree-comm-1').innerText());
    await tid('tree-comm-1').click();
    await tid('tree-open-base-1').waitFor();
    assert.strictEqual(await tid('tree-comm-1').getAttribute('aria-expanded'), 'true');
    const comms = (await page.locator('[data-testid^="tree-commentary-"]').allInnerTexts()).map((t) => t.split('\n')[0]);
    assert.strictEqual(comms.length, 8, `all commentaries together: ${comms}`);
    const at = (n) => comms.findIndex((c) => c.includes(n));
    assert.ok(at('אונקלוס') === 0, `אונקלוס (תרגום) first: ${comms}`);
    assert.ok(at('רש"י') < at('רמב"ן') && at('רמב"ן') < at('אבן עזרא') && at('אבן עזרא') < at('ספורנו') && at('ספורנו') < at('דעת זקנים') && at('דעת זקנים') < at('גור אריה'), `canonical rank order: ${comms}`);
    await shot('commentaries-by-book');
    await tid('tree-commentary-4').click(); // רש"י על בראשית opens in the reader
    await page.waitForURL(/\/reader/);
    await page.goBack();
    await tid('tree-open-base-1').last().waitFor(); // the path (with the open commentaries) persists
    // Tapping the book itself opens it (one tap, the pill is separate).
    await tid('tree-book-1').last().click();
    await page.waitForURL(/\/reader/);
    await page.goBack();
    await tid('library-filter').last().waitFor();
    // Bavli: Rashi first, Tosafot second.
    await tid('library-crumb-root').last().click();
    await sec('תלמוד בבלי').last().click();
    await tid('tree-comm-12').last().click();
    await tid('tree-open-base-12').last().waitFor();
    const shabbat = (await page.locator('[data-testid^="tree-commentary-"]').allInnerTexts()).map((t) => t.split('\n')[0]);
    assert.ok(shabbat[0].includes('רש"י') && shabbat[1].includes('תוספות'), `Rashi #1 on the Bavli, then Tosafot: ${shabbat}`);
    assert.ok((await page.locator('[data-testid^="tree-commentary-"]').first().innerText()).includes('עיקריים'), 'tier badge');
    step('one tree: a base book opens on tap; its `מפרשים (N)` pill lists all its commentaries in rank order (Bavli: רש"י #1, תוספות #2)');

    // The filter covers books AND commentaries: a commentator name finds its commentaries, each under its base book.
    await tid('library-crumb-root').last().click();
    await tid('library-filter').last().fill('רש"י');
    await tid('library-results').last().waitFor();
    const byRashi = (await page.locator('[data-testid="library-results"] [data-testid^="tree-commentary-"]').allInnerTexts()).map(cleanCorpus);
    assert.ok(byRashi.some((t) => t.includes('רש"י על בראשית') && t.includes('בראשית')) && byRashi.some((t) => t.includes('שבת')), `every רש"י, with its base book: ${byRashi.join(' | ')}`);
    // A book result's pill jumps to its commentaries in the tree.
    await tid('library-filter').last().fill('בראשית');
    await tid('tree-comm-1').last().click();
    await tid('tree-open-base-1').last().waitFor();
    assert.strictEqual(await tid('library-results').count(), 0, 'the pill left the filter for the tree');
    step('filter: books, then commentaries (רש"י -> רש"י על בראשית / שבת); a result pill opens the book\'s commentaries in the tree');

    // Themes: the open commentary pill follows the palette (accent fill), RTL stays.
    const accentOf = () => tid('tree-comm-1').last().evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.strictEqual(await accentOf(), 'rgb(138, 90, 18)', 'בהיר');
    for (const [theme, rgb] of [['sepia', 'rgb(139, 74, 28)'], ['dark', 'rgb(210, 174, 109)']]) {
      await page.evaluate((t) => {
        const k = 'kodeshread.appearance';
        const v = JSON.parse(localStorage.getItem(k) || '{"state":{},"version":1}');
        v.state.theme = t;
        localStorage.setItem(k, JSON.stringify(v));
      }, theme);
      await page.reload();
      await tid('tree-comm-1').last().waitFor({ timeout: 60000 });
      await page.waitForFunction((c) => getComputedStyle([...document.querySelectorAll('[data-testid="tree-comm-1"]')].pop()).backgroundColor === c, rgb, { timeout: 20000 });
      assert.strictEqual(await tid('library-filter').last().evaluate((el) => getComputedStyle(el).textAlign), 'right');
      await shot(`library-${theme}`);
    }
    await page.evaluate(() => {
      const k = 'kodeshread.appearance';
      const v = JSON.parse(localStorage.getItem(k));
      v.state.theme = 'light';
      localStorage.setItem(k, JSON.stringify(v));
    });
    await page.reload();
    await tid('library-crumb-root').last().waitFor({ timeout: 60000 });
    await tid('library-crumb-root').last().click();
    step('בהיר / ספיה / כהה themes, RTL filter');

    // Persisted path + open a book from a column.
    await sec('תנ"ך').last().click();
    await page.locator('[data-testid="library-column-1"] [data-testid^="tree-sec-"]').last().first().click();
    await page.reload();
    // After a reload expo-router (web) may keep a hidden copy of the screen under the visible
    // one: always act on the top-most (last) instance.
    await tid('library-column-2').last().waitFor({ timeout: 180000 });
    await page.locator('[data-testid="library-column-2"] [data-testid^="tree-book-"]', { hasText: 'בראשית' }).last().click();
    await page.waitForURL(/\/reader/);
    step('column path persists; a book opens from its column');

    // --- טעמים / ניקוד toggles ---------------------------------------------------------------
    // Verse א (its number sits in the margin column, the text no longer starts with "(א)").
    const para = page.locator('[data-testid^="para-"]', { has: page.locator('[data-testid^="verse-num-"]', { hasText: /^א$/ }) }).last();
    await para.waitFor({ timeout: 20000 });
    const text = () => para.innerText();
    const TROPE = /[\u0591-\u05AF]/;
    const NIKKUD = /[\u05B0-\u05BC\u05C1\u05C2]/;
    assert.ok(TROPE.test(await text()) && NIKKUD.test(await text()), 'both shown by default');
    // The reader tools bar (טעמים / ניקוד / Aa ...) is always visible.
    const openReaderTools = async () => {
      await tid('toggle-cantillation').last().waitFor();
    };
    await openReaderTools();
    await tid('toggle-cantillation').last().click();
    await page.waitForTimeout(300);
    assert.ok(!TROPE.test(await text()) && NIKKUD.test(await text()), 'טעמים off: clean vocalized text');
    assert.strictEqual(await tid('toggle-cantillation').last().getAttribute('aria-checked'), 'false');
    await shot('no-trope');
    await tid('toggle-cantillation').last().click();
    await tid('toggle-nikkud').last().click();
    await page.waitForTimeout(300);
    assert.ok(!TROPE.test(await text()) && !NIKKUD.test(await text()), 'ניקוד off hides both');
    assert.strictEqual(await tid('toggle-cantillation').last().getAttribute('aria-checked'), 'false', 'טעמים shown off with ניקוד');
    assert.strictEqual(await tid('toggle-nikkud').last().getAttribute('aria-checked'), 'false');
    await page.reload();
    await para.waitFor({ timeout: 60000 });
    await page.waitForTimeout(500);
    assert.ok(!NIKKUD.test(await text()), 'persisted across sessions');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('kodeshread.appearance')).state);
    assert.ok(saved.showNikkud === false && saved.showCantillation === true, JSON.stringify(saved));
    await openReaderTools();
    await tid('toggle-cantillation').last().click(); // brings both back
    await page.waitForTimeout(300);
    assert.ok(TROPE.test(await text()) && NIKKUD.test(await text()));
    step('טעמים / ניקוד toggles: independent, linked, persisted');

    // --- Cloud card: storage warning + themes (reloads: after the remove-core flow, see the web-preview quirk above) ---
    await page.goto(BASE + '/', { timeout: 180000 });
    await tid('open-library-manager').last().waitFor({ timeout: 180000 });
    await tid('open-library-manager').last().click();
    await tid('cloud-info').last().waitFor({ timeout: 60000 });
    // Low free storage: warn clearly (zip + extracted DB + 500 MB), still allow "continue anyway".
    const need = cloudManifest.totalZipBytes + cloudManifest.uncompressedDbBytes + cloudManifest.extended.totalZipBytes + cloudManifest.extended.uncompressedDbBytes + 500 * 1024 * 1024;
    await page.evaluate((v) => sessionStorage.setItem('e2e.freeBytes', String(v)), need - 1024);
    await page.goto(BASE + '/', { timeout: 180000 });
    await tid('open-library-manager').last().click();
    await tid('cloud-storage-warning-full').waitFor();
    const warn = await tid('cloud-storage-warning-full').innerText();
    assert.ok(/אין מספיק מקום פנוי/.test(warn) && /500 MB/.test(warn.replace(/[\u2066-\u2069]/g, '')), warn);
    await shot('cloud-warning');
    step('cloud card warns when free space < zip + DB + 500 MB');
    await page.evaluate(() => sessionStorage.removeItem('e2e.freeBytes'));
    await page.goto(BASE + '/', { timeout: 180000 });
    await tid('open-library-manager').last().click();
    await tid('cloud-info').waitFor();
    assert.strictEqual(await tid('cloud-storage-warning-full').count(), 0);

    // Themes: the card follows the palette.
    const cardBg = () => tid('cloud-edition').last().evaluate((el) => getComputedStyle(el).backgroundColor);
    const lightBg = await cardBg();
    await page.evaluate(() => {
      const k = 'kodeshread.appearance';
      const v = JSON.parse(localStorage.getItem(k) || '{"state":{},"version":1}');
      v.state.theme = 'dark';
      localStorage.setItem(k, JSON.stringify(v));
    });
    await page.reload();
    await tid('cloud-info').last().waitFor({ timeout: 60000 });
    const darkBg = await cardBg();
    assert.notStrictEqual(darkBg, lightBg, `card background follows the theme (${lightBg} / ${darkBg})`);
    await shot('cloud-dark');
    await page.evaluate(() => {
      const k = 'kodeshread.appearance';
      const v = JSON.parse(localStorage.getItem(k));
      v.state.theme = 'sepia';
      localStorage.setItem(k, JSON.stringify(v));
    });
    await page.reload();
    await tid('cloud-info').last().waitFor({ timeout: 60000 });
    assert.notStrictEqual(await cardBg(), lightBg, 'sepia differs from light');
    await page.evaluate(() => {
      const k = 'kodeshread.appearance';
      const v = JSON.parse(localStorage.getItem(k));
      v.state.theme = 'light';
      localStorage.setItem(k, JSON.stringify(v));
    });
    await page.reload();
    await tid('cloud-info').last().waitFor({ timeout: 60000 });
    step('cloud card in בהיר / ספיה / כהה');

    // --- "לימוד יומי" bar ------------------------------------------------------------------------
    const last = (id) => tid(id).last();
    // (Last: a reload before "remove core" trips a web-preview-only expo-sqlite quirk.)
    await page.goto(BASE + '/', { timeout: 180000 });
    await last('library-daily-toggle').waitFor();
    assert.strictEqual(await last('library-daily-toggle').getAttribute('aria-expanded'), 'false', 'folded by default');
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="library-daily-toggle"]')].pop().innerText.includes('בהעלותך · שני'));
    assert.ok((await last('library-daily-toggle').innerText()).includes('ט׳ בסיון תשפ״ו'.replace(/׳/g, "'").replace(/״/g, '"')), 'folded summary: Hebrew date + parsha');
    await last('library-daily-toggle').click();
    await last('daily-item-parasha').waitFor();
    await page.waitForTimeout(300);
    assert.strictEqual((await last('daily-hebrew-date').innerText()).trim(), 'ט\' בסיון תשפ"ו');
    // No ארץ ישראל / חו"ל switch any more: the device time zone decides (this run: Asia/Jerusalem -> ארץ ישראל).
    assert.strictEqual(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), 'Asia/Jerusalem');
    for (const id of ['daily-loc-il', 'daily-loc-diaspora']) assert.strictEqual(await tid(id).count(), 0, `${id} is gone`);
    assert.ok(!(await last('library-daily').innerText()).includes('חו"ל') && !(await last('library-daily').innerText()).includes('ארץ ישראל'), 'no location chips in the bar');
    assert.strictEqual((await last('daily-title-parasha').innerText()).trim(), 'בהעלותך · שני');
    // One compact single-line row per study cycle (muted label + gold reference); header = "לימוד יומי · <date>" on one line.
    const rowBoxes = await page.evaluate(() =>
      ['parasha', 'dafYomi', 'mishna', 'rambam1', 'rambam3'].map((k) => {
        const row = [...document.querySelectorAll(`[data-testid="daily-item-${k}"]`)].pop();
        const t = [...document.querySelectorAll(`[data-testid="daily-title-${k}"]`)].pop();
        const lh = parseFloat(getComputedStyle(t).lineHeight) || parseFloat(getComputedStyle(t).fontSize) * 1.3;
        return { k, rowH: row.getBoundingClientRect().height, titleLines: Math.round(t.getBoundingClientRect().height / lh) };
      }),
    );
    assert.ok(rowBoxes.every((r) => r.rowH <= 56 && r.titleLines <= 1), `single-line rows: ${JSON.stringify(rowBoxes)}`);
    const headText = (await last('library-daily-toggle').innerText()).replace(/\s+/g, ' ');
    assert.ok(/לימוד יומי · ט' בסיון תשפ"ו/.test(headText), `header on one line: ${headText}`);
    assert.ok(!(await last('daily-item-parasha').innerText()).includes('במדבר ח\' ט"ו'), 'no redundant reference line');
    const labels = await page.evaluate(() => ['rambam1', 'rambam3'].map((k) => [...document.querySelectorAll(`[data-testid="daily-item-${k}"]`)].pop().innerText));
    assert.ok(labels[0].includes('רמב"ם · פרק') && labels[1].includes('רמב"ם · 3 פרקים'), `short Rambam labels: ${labels.join(' | ')}`);
    for (const key of ['dafYomi', 'mishna', 'rambam1', 'rambam3']) {
      assert.ok((await last(`daily-item-${key}`).innerText()).includes('לא נמצא בספרייה'), `${key} greyed (not in the sample)`);
    }
    const align = await page.evaluate(() =>
      ['daily-hebrew-date'].map((id) => {
        const el = [...document.querySelectorAll(`[data-testid="${id}"]`)].pop();
        const r = document.createRange();
        r.selectNodeContents(el);
        return { id, align: getComputedStyle(el).textAlign, gap: el.getBoundingClientRect().right - r.getBoundingClientRect().right };
      }),
    );
    assert.ok(align.every((a) => a.gap <= 2), `date text box tight: ${JSON.stringify(align)}`);
    await shot('daily-library');
    // A device outside Israel is the Diaspora (it read Shavuot on Shabbat, so this week is still נשא); an unknown zone falls back to Israel.
    const withZone = async (tz) => {
      await page.evaluate((z) => (z ? sessionStorage.setItem('e2e.tz', z) : sessionStorage.removeItem('e2e.tz')), tz);
      await page.reload();
      await last('daily-item-parasha').waitFor({ timeout: 60000 });
    };
    await withZone('America/New_York');
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="daily-title-parasha"]')].pop()?.innerText.trim() === 'נשא · שני');
    assert.ok(!(await last('daily-item-parasha').innerText()).includes('במדבר ד\' ל"ח'), 'no reference line on the card');
    assert.strictEqual(await page.evaluate(() => 'il' in (JSON.parse(localStorage.getItem('kodeshread.learning'))?.state ?? {})), false, 'no stored location preference');
    await withZone('Asia/Jerusalem');
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="daily-title-parasha"]')].pop()?.innerText.trim() === 'בהעלותך · שני');
    // (An unreadable zone falls back to Israel: covered in `npm test`.) The tap below runs on the Diaspora parsha.
    await withZone('America/New_York');
    await last('daily-item-parasha').click();
    await page.waitForFunction(() => /^במדבר/.test(document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText || '') && document.querySelector('[data-testid^="tab-"][aria-selected="true"]').innerText.includes('פרק ד'), null, { timeout: 20000 });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid^="aliyah-divider-"]')].some((e) => e.innerText.trim() === 'שני' && e.getBoundingClientRect().height > 0));
    await shot('daily-opened');
    await readerHome();
    await page.evaluate(() => sessionStorage.removeItem('e2e.tz'));
    await last('library-daily-toggle').click();
    step('לימוד יומי bar: no location switch; the device time zone picks the parsha (Asia/Jerusalem בהעלותך, elsewhere נשא; unknown -> Israel), missing books greyed, tap opens the aliyah');

    {
      // Cold start: while the databases open (held back by __KODESHREAD_BOOT_DELAY_MS__) the themed app shell is on screen
      // (header, Quick Jump field, daily bar, tree placeholders), not a blank page / centred spinner; then Home replaces it.
      // The shell is logged before the library (`boot-shell` precedes `library-open` in __KODESHREAD_PERF__).
      const bctx = await browser.newContext({ viewport: { width: 400, height: 820 }, timezoneId: 'Asia/Jerusalem' });
      const bp = await bctx.newPage();
      const berr = [];
      bp.on('pageerror', (e) => berr.push(String(e)));
      await bp.addInitScript(() => {
        globalThis.__KODESHREAD_SKIP_ONBOARDING__ = true;
        globalThis.__KODESHREAD_TODAY__ = '2026-05-25';
        globalThis.__KODESHREAD_BOOT_DELAY_MS__ = 2500;
      });
      await bp.goto(BASE + '/', { timeout: 180000 });
      const shell = bp.locator('[data-testid="boot-shell"]');
      await shell.waitFor({ timeout: 180000 });
      assert.strictEqual(await bp.locator('[data-testid="quick-jump-input"]').count(), 0, 'the shell holds no data');
      assert.ok((await shell.innerText()).includes('ספרייה'), 'the shell looks like Home');
      const bg = await shell.evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.ok(bg && bg !== 'rgba(0, 0, 0, 0)', `themed background (${bg})`);
      await bp.locator('[data-testid="quick-jump-input"]').waitFor({ timeout: 60000 });
      assert.strictEqual(await shell.count(), 0, 'Home replaced the shell');
      const tags = await bp.evaluate(() => (globalThis.__KODESHREAD_PERF__ || []).map((e) => e.tag));
      assert.ok(tags.includes('boot-shell') && tags.includes('library-open'), tags.join(','));
      assert.ok(tags.indexOf('boot-shell') < tags.indexOf('library-open'), 'the shell paints before the library is open');
      assert.deepStrictEqual(berr, [], 'boot: no page errors');
      await bctx.close();
      step('cold start: the themed app shell paints at once (before the library opens), then Home replaces it');
    }

    assert.deepStrictEqual(errors, [], 'no page errors');
    console.log('\ne2e library manager: all passed');
  } catch (e) {
    console.error('✗', e.message);
    await shot('failure');
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
