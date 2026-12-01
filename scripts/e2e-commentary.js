#!/usr/bin/env node
/**
 * End-to-end check of the commentary drawer in the web preview (Playwright).
 *
 *   npm run web                                 # terminal 1 (Metro on :8081, sample DB)
 *   npm run e2e:commentary [-- --shots=DIR]     # terminal 2
 *
 * Opens שבת ב. via Quick Jump, checks the link-count badges, opens the drawer from a
 * paragraph, verifies grouping (רש"י / תוספות), the theme, resizing, prev/next sync,
 * and opening a commentary at its line in a tab.
 *
 * (Talmud Bavli: רש"י is card #1, ahead of תוספות; no עיקריים / נוספים labels, uniform cards.)
 *
 * Then בראשית א (8 commentators in the sample: core, ראשונים, אחרונים): priority order and
 * tier badges, smart default expansion (top 3), expanding / collapsing cards, open-all /
 * collapse-all, the commentator pill strip (1-tap jump), the name filter with abbreviations
 * (אב"ע / מלבים / רש / תוס), view chips, and pinning a favorite (persisted across reloads).
 * The tools header (filter / chips / open-all / pills) starts folded: it is opened with the
 * "סינון" toggle in the drawer's title bar, which shows a dot while a filter is active.
 *
 * Parallel works (shared/parallelWorks.js): on שבת ב. the sample's משנה שבת is a standalone
 * parallel work, never a commentator: its own "⇄ מקבילים · שבת פרק א'" section after רש"י /
 * תוספות, a dashed ⇄ chip, מפרשים / מקבילים kind pills; tapping the chip shows the opening of the
 * Mishnah perek with a filled "פתח בספר ↗", which opens it; from the Mishnah the drawer shows the
 * Bavli's perek (cut at "הדרן עלך") and opens it back.
 */
'use strict';

const assert = require('assert');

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
  const ctx = await browser.newContext({ viewport: { width: 400, height: 820 }, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  const rawTid = (id) => page.locator(`[data-testid="${id}"]`);
  // Picking a commentator collapses the chip strip (reading space), so a flow that taps chips one after
  // another first brings the strip back with the toolbar toggle (a no-op while it is already open).
  const ensureStrip = async () => {
    if (!(await rawTid('commentary-chipbar').count())) {
      await rawTid('commentary-tools-toggle').click();
      await rawTid('commentary-chipbar').waitFor();
    }
  };
  const tid = (id) => {
    const loc = rawTid(id);
    if (!/^commentary-chip(-all|-parallel)?$/.test(id)) return loc;
    return new Proxy(loc, {
      get(target, prop) {
        const v = target[prop];
        if (['click', 'getAttribute', 'boundingBox', 'innerText'].includes(prop)) return async (...a) => (await ensureStrip(), v.apply(target, a));
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  };
  const shot = (name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);
  const step = (name) => console.log(`✓ ${name}`);
  // Chip bar texts, right to left (הכל is the right-most chip).
  const chipTexts = async () => (await ensureStrip(), true) &&
    (await page.locator('[data-testid="commentary-chip"], [data-testid="commentary-chip-all"]').evaluateAll((els) => els.map((e) => ({ t: e.innerText.trim(), x: e.getBoundingClientRect().x })))).sort((a, b) => b.x - a.x).map((p) => p.t);

  try {
    await page.goto(BASE + '/', { timeout: 180000 });
    await page.evaluate(() => localStorage.clear());
    await page.goto(BASE + '/', { timeout: 180000 });
    const jump = page.locator('[data-testid="quick-jump-input"]');
    await jump.waitFor({ timeout: 180000 });
    await jump.fill('שבת ב.');
    await tid('quick-jump-result').first().click();
    await tid('para-3').waitFor({ timeout: 20000 });

    // Badges: line 3 (paragraph 1, מתני' יציאות השבת) has 2x רש"י + תוספות line links + the רש"י
    // "שורה א" unit; line 4 has none; the amud heading (line 2) carries only תוספות' amud-level unit
    // (the sample רש"י is aligned per paragraph: "שורה N" = the N-th paragraph of the amud).
    // The count circles are gone from the margins; the paragraph still opens the drawer on a tap (checked right below).
    assert.strictEqual(await page.locator('[data-testid^="links-badge-"]').count(), 0, 'no per-paragraph commentary count badge');
    await shot('1-no-badges');
    step('link-count badges');

    // A paragraph without a link badge: the Bavli is a parallel work (משנה / ירושלמי / תוספתא ...), so the
    // drawer opens anyway - with תוספות' amud block (it covers the whole amud) and the parallel Mishnah perek.
    await tid('para-4').click();
    await tid('parallel-group').waitFor({ timeout: 10000 });
    assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['תוספות']);
    assert.deepStrictEqual(await tid('parallel-group-name').allInnerTexts(), ['משנה']);

    await tid('para-3').click();
    // (The drawer is already open on paragraph 2: wait for paragraph 1's two commentators.)
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group-name"]').length === 2, null, { timeout: 10000 });
    const names = await tid('commentary-group-name').allInnerTexts();
    assert.deepStrictEqual(names, ['רש"י', 'תוספות']);
    // Talmud Bavli: Rashi is #1 (ahead of Tosafot); regular commentators carry no tier badge at all.
    assert.strictEqual(await tid('commentary-tier').count(), 0, 'no עיקריים / נוספים badge on commentators');
    assert.ok((await tid('commentary-group').first().innerText()).includes('רש"י'), 'Rashi is the first card');
    // רש"י: only the entries of שורה א (2). תוספות has no שורה headings (a coarse amud block) but an exact link at
    // this paragraph: the exact dibbur wins over the block (1). The 3 explicitly linked dibburim are marked.
    const entries = page.locator('[data-testid^="commentary-entry"]');
    assert.strictEqual(await entries.count(), 3);
    // Direct marks are drawn inside a block (רש"י's 2); תוספות' exact dibbur is the whole card (no block to mark it in).
    assert.strictEqual(await tid('commentary-entry-direct').count(), 2);
    assert.strictEqual(await tid('commentary-open-block').count(), 1, 'רש"י opens its שורה block');
    assert.strictEqual(await tid('commentary-open-group').count(), 1, 'תוספות opens at its exact dibbur');
    assert.strictEqual(await tid('commentary-scope').count(), 0, 'no coarse block shown on this paragraph');
    // The block bar names the unit with the commentary's own heading ("דף ב."), not the normalized key.
    assert.ok((await tid('commentary-block').first().innerText()).includes('דף ב. · שורה א'), await tid('commentary-block').first().innerText());
    // The "שורה א" sub-heading is the block's label, not a standalone row in the drawer body.
    assert.ok(!(await tid('commentary-group').first().innerText()).replace('שורה א', '').includes('שורה'), 'no שורה heading rows');
    // Two commentators: no filter row (the toolbar toggle still shows / hides the chip strip).
    assert.strictEqual(await tid('commentary-tools-toggle').count(), 1);
    assert.strictEqual(await tid('commentary-tools').count(), 0);
    assert.strictEqual(await tid('commentary-chipstrip').count(), 1, 'nothing selected: the strip is there to pick from');
    // The chip bar is just הכל + the commentators (no mode buttons).
    assert.deepStrictEqual(await chipTexts(), ['הכל', 'רש"י', 'תוספות']);
    await shot('2-drawer');
    step('drawer shows each commentator\'s full block for the amud');

    // Switching paragraph while open re-syncs the drawer (line 4 = paragraph 2: no רש"י entry at all,
    // only תוספות' amud block, no direct links).
    await tid('para-4').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-entry-direct"]').length === 0);
    assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['תוספות']);
    assert.strictEqual(await page.locator('[data-testid^="commentary-entry"]').count(), 2);
    // A coarse (amud-level) link is labelled honestly.
    assert.deepStrictEqual(await tid('commentary-scope').allInnerTexts(), ['ברמת העמוד']);
    await tid('para-5').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group-name"]').length === 2);
    assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['רש"י', 'תוספות']);
    step('drawer follows the tapped paragraph');

    // Same book: the chosen commentator (רש"י) has nothing on paragraph 2 while תוספות does: the filter stays, with a
    // one-tap "הצג את כל המפרשים לפסקה זו"; the next paragraph is filtered again.
    await tid('commentary-chip').filter({ hasText: 'רש"י' }).click();
    await tid('commentary-focus-row').waitFor();
    await tid('para-4').click();
    await tid('commentary-empty').waitFor({ timeout: 10000 });
    assert.strictEqual((await tid('commentary-empty').innerText()).trim(), 'אין פירוש של המפרשים שנבחרו לקטע זה');
    assert.strictEqual(await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="commentary-empty"]')).direction), 'rtl');
    assert.strictEqual((await tid('commentary-show-all-here').innerText()).trim(), 'הצג את כל המפרשים לפסקה זו');
    assert.strictEqual((await tid('commentary-filter-reset').innerText()).trim(), 'בטל את הסינון');
    await shot('2-empty-same-book');
    await tid('commentary-show-all-here').click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="commentary-group-name"]')].map((e) => e.innerText).join() === 'תוספות');
    await tid('commentary-override-note').waitFor();
    await tid('para-5').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="commentary-focus-row"]')?.getAttribute('aria-label') === 'רש"י');
    assert.strictEqual(await tid('commentary-override-note').count(), 0);
    await tid('commentary-chip-all').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group-name"]').length === 2);
    step('same book: no note of the chosen commentator here -> "הצג את כל המפרשים לפסקה זו"; the filter applies again on the next paragraph');

    // Paragraph-specific Rashi on a Bavli amud: paragraph 3 (line 5) shows only רש"י שורה ג ("העני עומד
    // בחוץ" + "חייב"), paragraph 5 (line 7) only שורה ה ("שניהם פטורין"), paragraph 7 (line 9) only שורה ז.
    const rashiOnly = async (line, header, ...needles) => {
      await tid(`para-${line}`).click();
      await page.waitForFunction((h) => document.querySelector('[data-testid="commentary-block"]')?.innerText.includes(h), header).catch(async (e) => {
        throw new Error(`line ${line}: no "${header}" block; drawer shows ${JSON.stringify(await tid('commentary-block').allInnerTexts())} / ${e.message}`);
      });
      const g = tid('commentary-group').first();
      const text = await g.innerText();
      assert.ok(text.includes('רש"י'), 'Rashi is the first card');
      const rashiEntries = await g.locator('[data-testid^="commentary-entry"]').count();
      assert.strictEqual(rashiEntries, needles.length, `line ${line}: ${text}`);
      for (const n of needles) assert.ok(text.includes(n), `line ${line} shows "${n}"`);
      for (const other of ['יציאות השבת.', 'ידיעות הטומאה', 'תנן התם', 'העני עומד בחוץ', 'שניהם פטורין'].filter((o) => !needles.includes(o))) {
        assert.ok(!text.includes(other), `line ${line} does not show "${other}"`);
      }
    };
    await rashiOnly(7, 'שורה ה', 'שניהם פטורין');
    await rashiOnly(9, 'שורה ז', 'תנן התם');
    await rashiOnly(5, 'שורה ג', 'העני עומד בחוץ', 'חייב'); // (tapping the selected paragraph again would close the drawer)
    await shot('2a-paragraph-rashi');
    step('paragraph-specific רש"י on a Bavli amud (שורה N = N-th paragraph)');

    // Next paragraph with commentaries: line 6 (only תוספות' amud-level block: every line it covers counts), then
    // line 7 (one רש"י line link); the text scrolls with it.
    await tid('commentary-next').click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="commentary-group-name"]')].map((e) => e.innerText).join() === 'תוספות');
    assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['תוספות']);
    await tid('commentary-next').click();
    await page.waitForFunction(() => {
      const d = [...document.querySelectorAll('[data-testid="commentary-entry-direct"]')];
      return d.length === 1;
    });
    assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['רש"י', 'תוספות']);
    await page.waitForTimeout(300);
    await shot('2b-next');
    const row = await tid('para-7').boundingBox();
    const pane = await tid('commentary-pane').boundingBox();
    assert.ok(row && row.y > 60 && row.y < pane.y, `line 7 visible above the drawer (row ${row && row.y}, pane ${pane.y})`);
    step('next linked paragraph (text scrolls to it)');

    // Resize by dragging the grabber up with touch events (as on a phone).
    const before = (await tid('commentary-pane').boundingBox()).height;
    const g = await tid('commentary-grabber').boundingBox();
    const cdp = await ctx.newCDPSession(page);
    const gx = g.x + g.width / 2;
    const gy = g.y + g.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: gx, y: gy }] });
    for (let i = 1; i <= 8; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: gx, y: gy - 20 * i }] });
      await page.waitForTimeout(30);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(300);
    const after = (await tid('commentary-pane').boundingBox()).height;
    assert.ok(after > before + 100, `drawer ${before} -> ${after}`);
    const y7 = (await tid('para-7').boundingBox())?.y;
    assert.ok(y7 > 60 && y7 < (await tid('commentary-pane').boundingBox()).y, `resizing must not scroll the text (line 7 at ${y7})`);
    step(`resizable (${Math.round(before)} -> ${Math.round(after)} px)`);

    // Theme: switch to Dark (charcoal) in the Aa sheet (the reader tools bar is always visible); the drawer follows.
    await tid('aa-button').click();
    await tid('theme-dark').click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    if (await tid('appearance-sheet').count()) await page.mouse.click(200, 60);
    await page.waitForTimeout(400);
    const bg = await tid('commentary-pane').evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.strictEqual(bg, 'rgb(42, 42, 42)', `drawer background ${bg} (Dark surface #2A2A2A)`);
    await shot('3-dark');
    step('drawer uses the active theme');

    // Follow mode: scrolling the text moves the drawer to the paragraph at the reading line.
    const firstEntry = async () => (await tid('commentary-entry').first().innerText()).slice(0, 60);
    const beforeFollow = await firstEntry();
    await tid('commentary-follow').click();
    const list = await tid('reader-list').boundingBox();
    await page.mouse.move(list.x + 200, list.y + 150);
    await page.mouse.wheel(0, 900);
    await page.waitForFunction(
      (prev) => (document.querySelector('[data-testid="commentary-entry"]')?.innerText || '').slice(0, 60) !== prev,
      beforeFollow,
      { timeout: 5000 },
    );
    step(`follow mode re-syncs on scroll ("${(await firstEntry()).split('\n').pop().slice(0, 20)}…")`);
    await tid('commentary-follow').click();
    // Follow mode may stop on a paragraph covered only by תוספות' amud-level block (every covered line counts now):
    // step on (← = next linked paragraph) to one that also has a רש"י note.
    for (let i = 0; i < 20 && !(await tid('commentary-chip').filter({ hasText: 'רש"י' }).count()); i++) {
      if (await tid('commentary-next').isDisabled()) break;
      await tid('commentary-next').click();
      await page.waitForTimeout(250);
    }

    // Single-commentator focus (רש"י only) stays on while the drawer opens another book's paragraph.
    await tid('commentary-chip').filter({ hasText: 'רש"י' }).click();
    await tid('commentary-focus-row').waitFor();
    assert.strictEqual(await tid('commentary-focus-row').getAttribute('aria-label'), 'רש"י');
    // Focus mode: no card header / name repeated under the chip bar; favorite + open-in-book stay.
    assert.strictEqual(await tid('commentary-group-header').count(), 0, 'no accordion header in focus mode');
    assert.strictEqual(await tid('commentary-group-name').count(), 0, 'commentator name not repeated');
    assert.strictEqual(await tid('commentary-pin').count(), 1, 'favorite toggle in the slim row');
    assert.strictEqual(await tid('commentary-open-block').count(), 1, 'פתח בספר in the slim row');
    const focusH = (await tid('commentary-focus-row').boundingBox()).height;
    assert.ok(focusH <= 30, `slim utility row (${focusH}px)`);
    assert.ok(/דף ב.? · שורה/.test(await tid('commentary-block').innerText()), 'concise location label');
    assert.ok(!(await tid('commentary-block').innerText()).includes('רש"י'), 'book name not repeated in the label');
    // Compact chrome: drawer title row and chip strip.
    const titleH = (await tid('commentary-title').evaluate((e) => e.parentElement.getBoundingClientRect().height));
    assert.ok(titleH <= 40, `single-line title bar (${titleH}px)`);
    // Picking רש"י collapsed the chip strip (reading space); the toolbar toggle brings it back.
    assert.strictEqual(await tid('commentary-chipstrip').count(), 0, 'strip collapsed after the selection');
    assert.strictEqual(await tid('commentary-tools-toggle').getAttribute('aria-expanded'), 'false');
    // The active commentator's name is in the sticky header while the strip is collapsed ...
    await tid('commentary-active-name').waitFor();
    assert.ok((await tid('commentary-title').innerText()).includes('מפרשים · רש"י'), `header names the commentator (collapsed): ${await tid('commentary-title').innerText()}`);
    assert.ok(await tid('commentary-active-name').isVisible(), 'active name visible (collapsed)');
    await tid('commentary-tools-toggle').click();
    await tid('commentary-chipbar').waitFor();
    // ... and while it is expanded.
    assert.ok((await tid('commentary-title').innerText()).includes('מפרשים · רש"י'), 'header names the commentator (expanded)');
    assert.ok(await tid('commentary-active-name').isVisible(), 'active name visible (expanded)');
    const chipH = (await tid('commentary-chip').first().boundingBox()).height;
    assert.ok(chipH <= 30, `slim chips (${chipH}px)`);
    await shot('3z-focus');
    await tid('commentary-chip-all').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 2);
    assert.strictEqual(await tid('commentary-active-name').count(), 0, 'הכל: standard header, no active name');
    assert.ok(/^מפרשים/.test((await tid('commentary-title').innerText()).trim()));
    assert.ok((await tid('commentary-group-name').first().innerText()).trim().length > 0, 'each entry labelled with its commentator');
    await tid('commentary-chip').filter({ hasText: 'רש"י' }).click();

    // Open the commentary at its line in a tab.
    // --- long-press paragraph toolbar (the per-paragraph ↗ icons are gone) ---------------------------------
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE }).catch(() => undefined);
    const lp_hold = async (loc) => {
      const b = await loc.boundingBox();
      await page.mouse.move(b.x + b.width / 2, b.y + Math.min(b.height / 2, 24));
      await page.mouse.down();
      await page.waitForTimeout(750);
      await page.mouse.up();
    };
    const lp_clip = () => page.evaluate(() => navigator.clipboard.readText());
    const lp_toolbar = rawTid('para-toolbar');
    const paraEntries = page.locator('[data-testid^="commentary-entry"]');
    assert.strictEqual(await page.locator('[data-testid="commentary-open"]').count(), 0, 'no repeated per-paragraph ↗ buttons');
    assert.ok(!(await tid('commentary-list').innerText()).includes('↗') || (await tid('commentary-list').innerText()).split('↗').length - 1 <= 1, 'only the card-level פתח בספר ↗ remains');
    assert.strictEqual(await tid('commentary-open-block').count(), 1, 'the card-level "פתח בספר ↗" stays');
    await paraEntries.first().click(); // a normal tap never opens the toolbar
    await page.waitForTimeout(400);
    assert.strictEqual(await lp_toolbar.count(), 0, 'a tap does not open the toolbar');
    await lp_hold(paraEntries.first());
    await lp_toolbar.waitFor();
    for (const id of ['copy-open-in-book', 'copy-with-citation', 'copy-plain', 'copy-select']) assert.strictEqual(await rawTid(id).count(), 1, `${id} in the toolbar`);
    assert.deepStrictEqual(await rawTid('para-toolbar').locator('button, [role="button"]').allInnerTexts().then((t) => t.filter((x) => x !== '✕')), ['פתח בספר', 'העתק', 'העתק עם מקור', 'בחירת טקסט']);
    await shot('10a-para-toolbar');
    // copy with citation: «text» + — book, location
    await rawTid('copy-with-citation').click();
    await rawTid('copy-toast').waitFor();
    assert.strictEqual((await rawTid('copy-toast').innerText()).trim(), 'הועתק ללוח');
    assert.strictEqual(await lp_toolbar.count(), 0, 'the toolbar is dismissed after copying');
    const lp_cited = await lp_clip();
    assert.ok(/^«[^»]+»\n— רש"י על שבת/.test(lp_cited) && !/<[a-z/]+>/.test(lp_cited), lp_cited);
    // copy without citation: clean text only
    await lp_hold(paraEntries.first());
    await rawTid('copy-plain').click();
    const lp_plain = await lp_clip();
    assert.ok(lp_plain.length > 3 && !lp_plain.includes('«') && !lp_plain.includes('—') && !/<[a-z/]+>/.test(lp_plain), lp_plain);
    assert.ok(lp_cited.includes(lp_plain.split('\n')[0]), 'same text, without the quotes / citation');
    // selection mode: more paragraphs, copy together; סיום / ביטול leaves it (הכל: רש"י + תוספות cards)
    await tid('commentary-chip-all').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 2);
    await lp_hold(paraEntries.first());
    await rawTid('copy-select').click();
    await rawTid('para-toolbar-info').waitFor();
    assert.strictEqual((await rawTid('para-toolbar-info').innerText()).trim(), '1 נבחרו');
    assert.strictEqual(await rawTid('copy-open-in-book').count(), 0, 'no פתח בספר while selecting');
    await paraEntries.nth(1).click(); // a tap toggles a paragraph in
    await page.waitForFunction(() => document.querySelector('[data-testid="para-toolbar-info"]')?.innerText.trim() === '2 נבחרו');
    await rawTid('copy-with-citation').click();
    await rawTid('copy-toast').waitFor();
    const lp_multi = await lp_clip();
    assert.ok(lp_multi.startsWith('«') && lp_multi.includes('\n— ') && (lp_multi.match(/«/g) || []).length >= 1 && lp_multi.split('\n').length >= 4 && !/<[a-z/]+>/.test(lp_multi), lp_multi);
    await lp_hold(paraEntries.first());
    await rawTid('copy-select').click();
    await rawTid('para-toolbar-close').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="para-toolbar"]'));
    step('drawer: no per-paragraph ↗; a long-press (not a tap) opens פתח בספר / העתק / העתק עם מקור / בחירת טקסט; copy + toast; multi-paragraph selection');
    await lp_hold(paraEntries.first());
    await tid('commentary-chip').filter({ hasText: 'רש"י' }).click(); // back to the רש"י focus
    await page.waitForFunction(() => !!document.querySelector('[data-testid="commentary-focus-row"]'));
    await lp_hold(paraEntries.first());
    await rawTid('copy-open-in-book').click();
    await page.waitForFunction(() => document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText.includes('רש"י על שבת'));
    await tid('para-7').waitFor();
    assert.strictEqual(await page.locator('[data-testid^="links-badge-"]').count(), 0, 'no count badge here either');
    await shot('4-opened');
    const tabs = await page.evaluate(() => JSON.parse(localStorage.getItem('kodeshread.tabs')).state.tabs.map((t) => t.bookTitle));
    assert.deepStrictEqual(tabs, ['שבת', 'רש"י על שבת']);
    step('commentary opens at its line in a new tab');

    // Bidirectional: from a רש"י paragraph the drawer shows the base amud; "פתח בספר" opens the
    // base book at the unit and highlights the whole block.
    await tid('para-7').click();
    // The רש"י filter was picked in שבת; this is another book whose drawer has no רש"י at all (only the base text
    // שבת): the stale selection is dropped (הכל) and the base text shows at once - never a "no commentaries of the
    // selected commentator" empty state.
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="commentary-group-name"], [data-testid="commentary-focus-row"]')].some((e) => (e.dataset.testid === 'commentary-focus-row' ? e.getAttribute('aria-label') : e.innerText) === 'שבת'));
    assert.strictEqual(await tid('commentary-empty').count(), 0, 'no stale-filter empty state in another book');
    assert.strictEqual(await tid('commentary-active-name').count(), 0, 'no active commentator carried over');
    await shot('4b-other-book');
    step('another book: a commentator filter that does not exist there is dropped (base text shown, no empty state)');
    await tid('commentary-open-block').first().click();
    await page.waitForFunction(() => /^שבת/.test(document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText || ''));
    // Rows whose highlight glow (an absolutely positioned, coloured layer) is visible; the
    // existing שבת tab shows its breadcrumb before the jump lands, so poll.
    const litRows = () =>
      [...document.querySelectorAll('[data-testid^="para-"]')].filter((p) =>
        [...p.querySelectorAll('div')].some((ch) => {
          const cs = getComputedStyle(ch);
          return cs.position === 'absolute' && parseFloat(cs.opacity) > 0.5 && !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor) && ch.getBoundingClientRect().height > 20;
        }),
      ).length;
    await page.waitForFunction(`(${litRows.toString()})() >= 1`, null, { timeout: 5000 }).catch(() => undefined);
    const lit = await page.evaluate(`(${litRows.toString()})()`);
    // The Rashi paragraph is under שורה N: its base block is that one Gemara paragraph (not the whole amud).
    assert.strictEqual(lit, 1, `the linked Gemara paragraph is highlighted (${lit} rows)`);
    await shot('5-block-open');
    step(`"פתח בספר" opens the base unit and highlights the block (${lit} rows)`);

    // --- many commentators: priority, accordion, pills, filter, favorites (בראשית א) ----------
    const openBereshit = async () => {
      await page.goto(BASE + '/', { timeout: 180000 });
      await tid('quick-jump-input').last().waitFor({ timeout: 180000 });
      await tid('quick-jump-input').last().fill('בראשית א');
      await page.locator('[data-testid="quick-jump-result"]', { hasText: 'בראשית' }).last().click();
      await tid('para-3').last().waitFor({ timeout: 20000 });
      await tid('para-3').last().click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length >= 8, null, { timeout: 10000 });
    };
    // Stacked cards expose their name; a focused (single-commentator) view has no card header,
    // its slim row carries the commentator as aria-label.
    const groupNames = () =>
      page.evaluate(() => [...document.querySelectorAll('[data-testid="commentary-group-name"], [data-testid="commentary-focus-row"]')].map((e) => (e.dataset.testid === 'commentary-focus-row' ? e.getAttribute('aria-label') : e.innerText)));
    const expandedFlags = () => tid('commentary-group-header').evaluateAll((els) => els.map((e) => e.getAttribute('aria-expanded') === 'true'));
    const card = (name) => page.locator('[data-testid="commentary-group"]', { has: page.locator(`[data-testid="commentary-group-name"]:text-is('${name}')`) });
    const PRIORITY = ['אונקלוס', 'רש"י', 'רמב"ן', 'אבן עזרא', 'ספורנו', 'מלבי"ם', 'דעת זקנים', 'גור אריה'];
    const toolsToggle = tid('commentary-tools-toggle');
    const setTools = async (open) => {
      if ((await toolsToggle.getAttribute('aria-expanded')) !== String(open)) await toolsToggle.click();
      if (open) await tid('commentary-filter').waitFor();
      else await page.waitForFunction(() => !document.querySelector('[data-testid="commentary-tools"]'));
    };

    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    await openBereshit();
    assert.deepStrictEqual(await groupNames(), PRIORITY, 'Tanach core list first, then ראשונים before אחרונים');
    // אונקלוס keeps its place at the top of the Tanach list, but is badged as a translation (תרגום).
    // Only the translation is badged; the 7 commentators (primary first, then the rest) look identical.
    assert.deepStrictEqual(await tid('commentary-tier').allInnerTexts(), ['תרגומים']);
    const styleOf = (loc) => loc.evaluate((el) => { const cs = getComputedStyle(el); return [cs.color, cs.fontWeight, cs.backgroundColor, cs.fontSize].join('|'); });
    const nameLocs = tid('commentary-group-name');
    const nameStyles = new Set();
    for (let i = 0; i < (await nameLocs.count()); i++) nameStyles.add(await styleOf(nameLocs.nth(i)));
    assert.strictEqual(nameStyles.size, 1, `all commentator names share one style (${[...nameStyles].join(' ; ')})`);
    const pageText = await page.locator('body').innerText();
    assert.ok(!/עיקריים|נוספים|אחרים/.test(pageText), 'no עיקריים / נוספים / אחרים anywhere in the drawer');
    // Otzaria titles without gershayim are shown in their canonical spelling ("מלבים" -> מלבי"ם).
    step('priority order kept; uniform cards, only the translation is badged (8 commentators)');

    // The tools header starts folded: the first card sits right under the title bar.
    assert.strictEqual(await toolsToggle.getAttribute('aria-expanded'), 'false', 'commentary tools start collapsed');
    for (const id of ['commentary-tools', 'commentary-filter', 'commentary-toggle-all']) assert.strictEqual(await tid(id).count(), 0, `${id} hidden`);
    assert.strictEqual(await tid('commentary-tools-badge').count(), 0, 'no filter badge without a filter');
    const headerBottom = async () => {
      const h = await tid('commentary-chipbar').boundingBox(); // the chip bar sits right under the title bar
      return h.y + h.height;
    };
    const firstCardGap = async () => (await tid('commentary-group').first().boundingBox()).y - (await headerBottom());
    const collapsedGap = await firstCardGap();
    assert.ok(collapsedGap < 24, `commentaries start right under the title bar (${collapsedGap}px)`);
    await setTools(true);
    assert.strictEqual(await toolsToggle.getAttribute('aria-expanded'), 'true');
    for (const id of ['commentary-filter', 'commentary-toggle-all', 'commentary-chipbar']) assert.ok(await tid(id).isVisible(), `${id} shown`);
    await page.waitForTimeout(250);
    const openGap = await firstCardGap();
    assert.ok(openGap > collapsedGap + 30, `the tools take room only when open (${collapsedGap} -> ${openGap}px)`);
    await shot('6a-tools-open');
    await setTools(false);
    assert.strictEqual(await tid('commentary-filter').count(), 0);
    step(`commentary tools header: collapsed by default, toggles open / closed (${Math.round(openGap - collapsedGap)}px saved)`);

    // Smart default: only the top 3 open; the rest are one-line headers without text.
    assert.deepStrictEqual(await expandedFlags(), [true, true, true, false, false, false, false, false]);
    assert.strictEqual(await card('גור אריה').locator('[data-testid^="commentary-entry"]').count(), 0);
    // The sample רש"י is chapter-level (ref_links) but has exact `links` rows for this verse: its 2 exact dibburim win.
    assert.strictEqual(await card('רש"י').locator('[data-testid^="commentary-entry"]').count(), 2);
    assert.strictEqual(await card('רש"י').locator('[data-testid="commentary-scope"]').count(), 0, 'exact links: no coarse badge');
    const collapsedH = (await card('גור אריה').boundingBox()).height;
    assert.ok(collapsedH < 60, `collapsed card is a single line (${collapsedH}px)`);
    await shot('6-many-collapsed');
    step('smart default expansion: top 3 open, others collapsed to one line');

    // Expand / collapse a card.
    await card('גור אריה').locator('[data-testid="commentary-group-header"]').click();
    await card('גור אריה').locator('[data-testid="commentary-entry"]').first().waitFor();
    assert.ok((await card('גור אריה').innerText()).includes('לא היה צריך להתחיל את התורה'));
    await card('גור אריה').locator('[data-testid="commentary-group-header"]').click();
    await page.waitForFunction(() => {
      const c = [...document.querySelectorAll('[data-testid="commentary-group"]')].find((e) => e.innerText.includes('גור אריה'));
      return c && !c.querySelector('[data-testid^="commentary-entry"]');
    });
    // The choice sticks when the drawer moves to another verse of the chapter.
    await card('ספורנו').locator('[data-testid="commentary-group-header"]').click();
    await tid('para-4').last().click();
    await page.waitForTimeout(400);
    assert.deepStrictEqual(await expandedFlags(), [true, true, true, false, true, false, false, false], 'user-opened ספורנו stays open on the next verse');
    step('cards expand / collapse; user choices persist across verses');

    // Open all / collapse all (in the tools header).
    await setTools(true);
    assert.strictEqual((await tid('commentary-toggle-all').innerText()).trim(), 'פתח הכל');
    await tid('commentary-toggle-all').click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="commentary-group-header"]')].every((e) => e.getAttribute('aria-expanded') === 'true'));
    assert.strictEqual((await tid('commentary-toggle-all').innerText()).trim(), 'כווץ הכל');
    await tid('commentary-toggle-all').click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="commentary-group-header"]')].every((e) => e.getAttribute('aria-expanded') === 'false'));
    assert.strictEqual(await tid('commentary-entry').count(), 0);
    step('פתח הכל / כווץ הכל');

    // Chip bar: הכל at the right edge, then the commentators in priority order; no extra buttons.
    await setTools(false);
    assert.deepStrictEqual(await chipTexts(), ['הכל', ...PRIORITY], 'chip bar: הכל + commentators right-to-left in priority order');
    // No category buttons (פרשנים / תרגומים / מקבילים) in the strip: אונקלוס is just another chip, directly selectable.
    assert.strictEqual(await page.locator('[data-testid^="commentary-kind-"]').count(), 0, 'no kind filter buttons');
    assert.ok(!(await tid('commentary-chipbar').innerText()).match(/מפרשים\s*\d|תרגומים\s*\d/), 'no "מפרשים 7" / "תרגומים 1" pills');
    assert.strictEqual(await tid('commentary-chipbar').locator('[data-testid^="commentary-"]').count(), 9, 'הכל + 8 commentators / targum chips, no mode or category buttons');
    await tid('commentary-chip').filter({ hasText: 'אונקלוס' }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="commentary-group-name"], [data-testid="commentary-focus-row"]')].map((e) => (e.dataset.testid === 'commentary-focus-row' ? e.getAttribute('aria-label') : e.innerText)).join() === 'אונקלוס');
    assert.deepStrictEqual(await tid('commentary-tier').allInnerTexts().catch(() => []), [], 'focus mode: no card header badge row');
    await tid('commentary-chip-all').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 8);
    const allBox = await tid('commentary-chip-all').boundingBox();
    assert.ok(allBox.x + allBox.width <= 401 && allBox.x > 200, `הכל visible at the right edge (${allBox.x})`);
    const chip = (name) => {
      const loc = page.locator('[data-testid="commentary-chip"]', { hasText: name });
      return new Proxy(loc, {
        get(target, prop) {
          const v = target[prop];
          if (['click', 'getAttribute', 'boundingBox', 'scrollIntoViewIfNeeded'].includes(prop)) return async (...a) => (await ensureStrip(), v.apply(target, a));
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    };
    const longPress = async (name) => {
      await ensureStrip();
      await chip(name).scrollIntoViewIfNeeded();
      const b = await chip(name).boundingBox();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(800);
      await page.mouse.up();
      await page.waitForTimeout(150);
    };
    const showing = async (names) => {
      try {
        await page.waitForFunction((n) => JSON.stringify([...document.querySelectorAll('[data-testid="commentary-group-name"], [data-testid="commentary-focus-row"]')].map((e) => (e.dataset.testid === 'commentary-focus-row' ? e.getAttribute('aria-label') : e.innerText))) === JSON.stringify(n), names, { timeout: 5000 });
      } catch {
        assert.deepStrictEqual(await groupNames(), names, 'commentators shown');
      }
    };
    const openCount = async () => (await tid('commentary-group-header').evaluateAll((els) => els.filter((e) => e.getAttribute('aria-expanded') === 'true').length)) + (await tid('commentary-focus-row').count());
    assert.strictEqual(await tid('commentary-chip-all').getAttribute('aria-pressed'), 'true');

    // 1-tap focus: only רש"י, expanded immediately.
    await chip('רש"י').click();
    await showing(['רש"י']);
    assert.strictEqual(await openCount(), 1);
    // Verse 2: the sample רש"י has one exact `links` row here, which wins over its chapter-level block.
    await page.waitForFunction(() => document.querySelectorAll('[data-testid^="commentary-entry"]').length === 1, null, { timeout: 5000 });
    assert.strictEqual(await tid('commentary-chip-all').getAttribute('aria-pressed'), 'false');
    assert.strictEqual(await chip('רש"י').getAttribute('aria-pressed'), 'true');
    await shot('7a-single');
    // Tap it again -> הכל.
    await chip('רש"י').click();
    await showing(PRIORITY);
    assert.strictEqual(await tid('commentary-chip-all').getAttribute('aria-pressed'), 'true');
    // Tap another then הכל.
    await chip('אבן עזרא').click();
    await showing(['אבן עזרא']);
    await tid('commentary-chip-all').click();
    await showing(PRIORITY);
    step('1-tap on a commentator isolates it (expanded); tap again or הכל returns to הכל');

    // Long-press: רש"י, then long-press רמב"ן -> both, stacked in canonical order.
    await chip('רמב"ן').click();
    await longPress('רש"י');
    await showing(['רש"י', 'רמב"ן']);
    assert.strictEqual(await openCount(), 2);
    const gs = await tid('commentary-group').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().y));
    assert.ok(gs[0] < gs[1], 'sequential: רש"י above רמב"ן');
    assert.strictEqual(await tid('commentary-chip-all').getAttribute('aria-pressed'), 'false');
    await shot('7b-multi');
    // With 2+ selected, a plain tap toggles a third in; a long-press toggles one out.
    await chip('גור אריה').click();
    await showing(['רש"י', 'רמב"ן', 'גור אריה']);
    await longPress('רמב"ן');
    await showing(['רש"י', 'גור אריה']);
    await chip('גור אריה').click();
    await showing(['רש"י']);
    step('long-press builds a multi-selection (canonical order, tap / long-press toggle) with no mode button');

    // Sticky across verses; empty state when the verse lacks the chosen commentators.
    await chip('גור אריה').click(); // רש"י + גור אריה? (one selected -> tap switches focus)
    await showing(['גור אריה']);
    await longPress('רש"י');
    await showing(['רש"י', 'גור אריה']);
    await tid('para-5').last().click();
    await page.waitForTimeout(500);
    const afterVerse = await groupNames();
    const emptyText = (await tid('commentary-empty').count()) ? (await tid('commentary-empty').innerText()).trim() : '';
    await shot('7c-next-verse');
    if (afterVerse.length) {
      assert.ok(afterVerse.every((n) => ['רש"י', 'גור אריה'].includes(n)), `selection sticks on the next verse (${afterVerse})`);
    } else {
      assert.strictEqual(emptyText, 'אין פירוש של המפרשים שנבחרו לקטע זה');
      assert.strictEqual((await tid('commentary-filter-reset').innerText()).trim(), 'בטל את הסינון');
      await tid('commentary-filter-reset').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length > 0);
      assert.strictEqual(await tid('commentary-chip-all').getAttribute('aria-pressed'), 'true');
    }
    await tid('commentary-chip-all').click();
    step('selection stays while moving between verses');

    // --- the toolbar toggle controls the chip strip + the filter row together ---------------------------
    const stripShown = () => rawTid('commentary-chipbar').count().then((n) => n === 1);
    const filterShown = () => rawTid('commentary-filter').count().then((n) => n === 1);
    const settle = () => page.waitForTimeout(300); // the filter row animates away
    await tid('commentary-chip-all').click(); // הכל: back to the default state
    await settle();
    assert.ok(await stripShown(), 'הכל: the strip is there to pick from');
    assert.ok(!(await filterShown()), 'the filter row starts folded');
    await toolsToggle.click(); // open both
    await tid('commentary-filter').waitFor();
    assert.ok((await stripShown()) && (await filterShown()), 'toggle opens the strip and the filter row');
    assert.strictEqual(await toolsToggle.getAttribute('aria-expanded'), 'true', 'toolbar button is active while the panel is open');
    // 1. selecting a commentator collapses BOTH the chip strip and the filter row
    await rawTid('commentary-chip').filter({ hasText: 'רש"י' }).click();
    await rawTid('commentary-chipbar').waitFor({ state: 'detached' });
    await settle();
    assert.ok(!(await stripShown()) && !(await filterShown()), 'picking one commentator collapses the strip and the search bar');
    assert.strictEqual(await toolsToggle.getAttribute('aria-expanded'), 'false', 'toolbar button shows the collapsed state');
    assert.strictEqual(await rawTid('commentary-focus-row').count(), 1, 'the reading area stays (focused commentator row)');
    await shot('7d-collapsed');
    // 2. the toolbar button expands both again, and collapses both
    await toolsToggle.click();
    await tid('commentary-filter').waitFor();
    assert.ok((await stripShown()) && (await filterShown()), 'toolbar button expands the chip strip and the search bar');
    assert.strictEqual(await toolsToggle.getAttribute('aria-expanded'), 'true');
    await toolsToggle.click();
    await rawTid('commentary-chipbar').waitFor({ state: 'detached' });
    await settle();
    assert.ok(!(await stripShown()) && !(await filterShown()), 'and collapses both');
    // 3. the "?" hint explains the long-press multi-select
    await toolsToggle.click();
    await rawTid('commentary-chipbar').waitFor();
    assert.strictEqual(await rawTid('commentary-help-hint').count(), 0, 'hint hidden by default');
    await rawTid('commentary-help').click();
    await rawTid('commentary-help-hint').waitFor();
    assert.strictEqual((await rawTid('commentary-help-hint').innerText()).trim(), 'לחיצה ארוכה על פרשן מאפשרת לבחור אותו בנוסף לפרשנים אחרים');
    const hintStyle = await rawTid('commentary-help-hint').evaluate((e) => ({ dir: getComputedStyle(e.firstElementChild || e).direction, align: getComputedStyle(e.firstElementChild || e).textAlign, h: e.getBoundingClientRect().height }));
    assert.ok(hintStyle.h <= 44 && (hintStyle.align === 'right' || hintStyle.align === 'start'), JSON.stringify(hintStyle));
    await shot('7e-help-hint');
    await rawTid('commentary-help-hint').click(); // dismiss on tap
    await rawTid('commentary-help-hint').waitFor({ state: 'detached' });
    await rawTid('commentary-help').click();
    await rawTid('commentary-help-hint').waitFor();
    await rawTid('commentary-help').click();
    await rawTid('commentary-help-hint').waitFor({ state: 'detached' });
    // 4. a long-press multi-select keeps the strip open until the toolbar button closes it
    await longPress('רמב"ן');
    await showing(['רש"י', 'רמב"ן']);
    assert.ok(await stripShown(), 'long-press multi-select keeps the strip open');
    await chip('אבן עזרא').click(); // 2+ selected: a tap toggles a third in, still open
    await showing(['רש"י', 'רמב"ן', 'אבן עזרא']);
    assert.ok(await stripShown(), 'strip open while building a multi-selection');
    await toolsToggle.click();
    await rawTid('commentary-chipbar').waitFor({ state: 'detached' });
    await showing(['רש"י', 'רמב"ן', 'אבן עזרא']);
    await tid('commentary-chip-all').click();
    await showing(PRIORITY);
    assert.ok(await stripShown(), 'הכל keeps the strip accessible');
    step('selecting collapses strip + search bar; the toolbar button expands / collapses both; "?" shows the long-press hint; multi-select keeps the strip open');

        await setTools(true);
    // Name filter: Hebrew + Torah abbreviations.
    const filterTo = async (q, expected) => {
      await tid('commentary-filter').fill(q);
      await page.waitForFunction(
        (n) => document.querySelectorAll('[data-testid="commentary-group"]').length === n || (n === 0 && !!document.querySelector('[data-testid="commentary-filter-reset"]')),
        expected.length,
      );
      assert.deepStrictEqual(await groupNames(), expected, `filter "${q}"`);
    };
    const commentaryAligns = await page.evaluate(() => ({
      filter: getComputedStyle(document.querySelector('[data-testid="commentary-filter"]')).textAlign,
      block: [...document.querySelectorAll('[data-testid="commentary-block"]')].map((e) => getComputedStyle(e).textAlign),
    }));
    assert.strictEqual(commentaryAligns.filter, 'right', 'commentator filter input right-aligned');
    assert.ok(commentaryAligns.block.length && commentaryAligns.block.every((a) => a === 'right'), `block breadcrumbs right-aligned (${commentaryAligns.block})`);
    await filterTo('אב"ע', ['אבן עזרא']);
    // A narrow filter opens what it found.
    await card('אבן עזרא').locator('[data-testid="commentary-entry"]').first().waitFor();
    await shot('8-filter');
    await filterTo('מלבים', ['מלבי"ם']);
    await filterTo('רש', ['רש"י']);
    // Folding the tools keeps the filter, and the toggle shows a dot while it is active.
    await setTools(false);
    await tid('commentary-tools-badge').waitFor();
    assert.deepStrictEqual(await groupNames(), ['רש"י'], 'filter stays applied while the tools are folded');
    assert.ok((await toolsToggle.getAttribute('aria-label')).includes('סינון פעיל'));
    await shot('8b-filter-badge');
    await setTools(true);
    assert.strictEqual(await tid('commentary-tools-badge').count(), 0, 'no dot while the tools are open');
    assert.strictEqual(await tid('commentary-filter').inputValue(), 'רש');
    await filterTo('רמ', ['רמב"ן']);
    await filterTo('תוס', []);
    await tid('commentary-filter-reset').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 8);
    assert.strictEqual(await tid('commentary-filter').inputValue(), '');
    await setTools(false);
    assert.strictEqual(await tid('commentary-tools-badge').count(), 0, 'no dot once the filter is cleared');
    await setTools(true);
    step('filter by name / abbreviation (אב"ע, מלבים, רש, רמ; none for תוס); active-filter dot on the folded toggle');

    // Pin a favorite: it jumps to the very top (over the core list).
    await card('גור אריה').locator('[data-testid="commentary-pin"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="commentary-group-name"]')?.innerText === 'גור אריה');
    assert.deepStrictEqual(await groupNames(), ['גור אריה', ...PRIORITY.slice(0, 7)]);
    assert.strictEqual(await card('גור אריה').locator('[data-testid="commentary-pin"]').getAttribute('aria-pressed'), 'true');
    assert.strictEqual((await chipTexts())[1], '★ גור אריה', 'the favorite is the first commentator chip');
    assert.deepStrictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('kodeshread.commentary')).state.pinned), ['גור אריה']);
    await shot('9-pinned');

    // Persisted: after a reload the favorite is still first, and open by default with the top 3.
    await openBereshit();
    assert.strictEqual(await toolsToggle.getAttribute('aria-expanded'), 'false', 'tools folded again after a reload');
    assert.deepStrictEqual(await groupNames(), ['גור אריה', ...PRIORITY.slice(0, 7)]);
    assert.deepStrictEqual(await expandedFlags(), [true, true, true, true, false, false, false, false], 'favorite + top 3 open by default');
    // Unpin: back to its era place.
    await card('גור אריה').locator('[data-testid="commentary-pin"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="commentary-group-name"]')?.innerText === 'אונקלוס');
    assert.deepStrictEqual(await groupNames(), PRIORITY);
    step('pin ⭐ a favorite: pinned to the top, persisted across reloads, unpin restores');

    // Scope picker shortcuts for the open book: "הספר הפתוח כעת" / "הספר הפתוח + מפרשיו".
    await page.goto(BASE + '/search');
    await tid('search-input').waitFor({ timeout: 60000 });
    await tid('search-input').fill('ויאמר');
    await tid('scope-button').click();
    await tid('scope-sheet').waitFor();
    await tid('scope-open-book').waitFor();
    await tid('scope-open-book-comm').waitFor();
    assert.ok((await tid('scope-sheet').innerText()).includes('הספר הפתוח + מפרשיו'));
    assert.strictEqual((await tid('scope-summary').innerText()).trim(), 'כל הספרייה');
    await tid('scope-open-book').click();
    assert.strictEqual((await tid('scope-summary').innerText()).trim(), 'נבחרו 1 ספרים');
    await tid('scope-open-book-comm').click();
    assert.strictEqual((await tid('scope-summary').innerText()).trim(), 'נבחרו 9 ספרים', 'בראשית + its 8 commentaries');
    await tid('scope-tab-comm').click();
    await tid('scope-filter').fill('בראשית');
    await tid('scope-book-1').waitFor();
    if (!(await tid('scope-allcomm-1').count())) await tid('scope-expand-1').click();
    await tid('scope-allcomm-1').waitFor();
    assert.strictEqual(await tid('scope-allcomm-1').getAttribute('aria-checked'), 'true', '"כל הפרשנים על בראשית" is fully checked');
    await shot('10-scope-open-book');
    await tid('scope-apply').click();
    await tid('scope-badge').waitFor();
    assert.strictEqual((await tid('scope-badge').innerText()).trim(), 'נבחרו 9 ספרים', 'more than four picks collapse into a badge');
    await page.waitForFunction(
      () => {
        const els = [...document.querySelectorAll('[data-testid="search-result"]')];
        return els.length > 0 && els.every((el) => /^(בראשית|.+ על בראשית)( |$)/.test(el.innerText.split('\n')[0].split('‹')[0].trim()));
      },
      null,
      { timeout: 30000 },
    );
    await tid('scope-chips-clear').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="scope-button"]').innerText.includes('כל הספרייה'));
    step('scope picker: הספר הפתוח + מפרשיו (9 books) -> badge "נבחרו 9 ספרים" + נקה');

    // --- chip bar alignment across paragraphs (RTL start edge, no blank gap right of הכל) --------------------------
    // Geometry of the strip: הכל must be the right-most chip, flush with the strip's right padding (8px), on open and
    // after every step, whatever the number of chips (8 -> 7 -> 8 here) and wherever the user had swiped the strip.
    const chipAlign = () =>
      page.evaluate(() => {
        const bar = document.querySelector('[data-testid="commentary-chipbar"]');
        const all = document.querySelector('[data-testid="commentary-chip-all"]');
        const br = bar.getBoundingClientRect();
        const ar = all.getBoundingClientRect();
        const chips = [...bar.querySelectorAll('[data-testid^="commentary-chip"]')].map((e) => e.getBoundingClientRect());
        return {
          n: chips.length,
          gap: br.right - ar.right,
          rightMost: Math.max(...chips.map((r) => r.right)),
          allRight: ar.right,
          scrollLeft: bar.scrollLeft,
          overflow: bar.scrollWidth > bar.clientWidth + 1,
        };
      });
    const assertFlush = async (label) => {
      const a = await chipAlign();
      assert.ok(Math.abs(a.rightMost - a.allRight) < 0.5, `${label}: הכל is the right-most chip (${JSON.stringify(a)})`);
      assert.ok(a.gap >= 0 && a.gap <= 9, `${label}: הכל flush with the right edge, no blank gap (${a.gap}px)`);
      assert.ok(Math.abs(a.scrollLeft) < 1, `${label}: strip at its start (scrollLeft ${a.scrollLeft})`);
      return a;
    };
    const chipCount = (n) => page.waitForFunction((k) => document.querySelectorAll('[data-testid="commentary-chipbar"] [data-testid^="commentary-chip"]').length === k, n, { timeout: 10000 });
    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    await openBereshit();
    await tid('para-7').last().click();
    await chipCount(9); // הכל + 8 commentators
    const at7 = await assertFlush('open on פסוק ה (8 commentators)');
    assert.ok(at7.overflow, 'the 9 chips overflow the 400px strip (the case that used to drift)');
    // Swipe the strip to its far (left) end and scroll the cards down, then step to a verse with ONE commentator less.
    const swipe = () =>
      page.evaluate(() => {
        const bar = document.querySelector('[data-testid="commentary-chipbar"]');
        bar.scrollLeft = -bar.scrollWidth;
        const list = document.querySelector('[data-testid="commentary-list"]');
        list.scrollTop = 10000;
        return { chips: bar.scrollLeft, list: list.scrollTop };
      });
    const swiped = await swipe();
    assert.ok(swiped.chips < -20, `the strip was swiped away from its start (${swiped.chips})`);
    await tid('commentary-next').click();
    await chipCount(8); // הכל + 7
    await page.waitForTimeout(150);
    await assertFlush('stepped › to 7 commentators');
    assert.strictEqual(await page.evaluate(() => document.querySelector('[data-testid="commentary-list"]').scrollTop), 0, 'the card list is back at y = 0 after the step');
    await swipe();
    await tid('commentary-prev').click();
    await chipCount(9);
    await page.waitForTimeout(150);
    await assertFlush('stepped ‹ back to 8 commentators');
    assert.deepStrictEqual(await chipTexts(), ['הכל', ...PRIORITY], 'same chips, same order after the round trip');
    await shot('6b-chipbar-after-steps');
    step('chip bar: הכל stays flush at the right (RTL start) edge on every ‹ › step (9 -> 8 -> 9 chips, swiped strip reset), card list back at the top');

    // --- progressive first frame (shared/commentaryLoad.js): phase 2 held back 2.5 s by the e2e hook ----------------
    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    await page.goto(BASE + '/', { timeout: 180000 });
    await tid('quick-jump-input').last().waitFor({ timeout: 180000 });
    await page.evaluate(() => (globalThis.__KODESHREAD_COMMENTARY_DELAY_MS__ = 2500));
    await tid('quick-jump-input').last().fill('בראשית א');
    await page.locator('[data-testid="quick-jump-result"]', { hasText: 'בראשית' }).last().click();
    await tid('para-3').last().waitFor({ timeout: 20000 });
    const t0 = Date.now();
    await tid('para-3').last().click();
    // First frame: every commentator is known (title count, chips, card headers), only the top open cards have text.
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 8, null, { timeout: 2000 });
    assert.ok((await tid('commentary-title').innerText()).includes('מפרשים (8)'), await tid('commentary-title').innerText());
    assert.deepStrictEqual(await chipTexts(), ['הכל', ...PRIORITY], 'the whole chip bar on the first frame');
    assert.deepStrictEqual(await expandedFlags(), [true, true, true, false, false, false, false, false], 'same default expansion as a full load');
    assert.ok((await card('אונקלוס').locator('[data-testid^="commentary-entry"]').count()) > 0, 'card 1 has its text');
    assert.strictEqual(await card('רש"י').locator('[data-testid^="commentary-entry"]').count(), 2, 'card 2 has its text');
    assert.strictEqual(await card('רמב"ן').locator('[data-testid="commentary-card-loading"]').count(), 1, 'card 3 (below the first two) loads after the first frame: a small spinner');
    assert.strictEqual(await tid('commentary-empty').count(), 0, 'never an empty state');
    assert.ok(!(await tid('commentary-pane').innerText()).includes('אין מפרשים'), 'never "אין מפרשים"');
    // A commentator that has not been read yet, picked from the chip bar: read at once (ahead of phase 2), no empty state.
    const tPick = Date.now();
    await tid('commentary-chip').filter({ hasText: 'גור אריה' }).click();
    await tid('commentary-focus-row').waitFor({ timeout: 2000 });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid^="commentary-entry"]').length > 0, null, { timeout: 2000 });
    const pickMs = Date.now() - tPick;
    assert.ok((await tid('commentary-list').innerText()).includes('לא היה צריך להתחיל את התורה'), 'גור אריה text shown');
    assert.ok(Date.now() - t0 < 2500, `picked commentator shown before phase 2 started (${Date.now() - t0} ms after the tap on the verse)`);
    assert.strictEqual(await tid('commentary-empty').count(), 0, 'no empty state for a not-yet-read commentator');
    await tid('commentary-chip-all').click();
    // Phase 2: the rest arrives (card 3 gets its text), the result is the full one.
    await card('רמב"ן').locator('[data-testid^="commentary-entry"]').first().waitFor({ timeout: 6000 });
    assert.strictEqual(await tid('commentary-card-loading').count(), 0);
    assert.deepStrictEqual(await groupNames(), PRIORITY);
    await page.evaluate(() => (globalThis.__KODESHREAD_COMMENTARY_DELAY_MS__ = 0));
    step(`progressive drawer: first frame = 8 headers + chips + 2 open cards' text; a picked unread commentator in ${pickMs} ms; the rest after the frame`);

    // --- Parallel works (מקבילים): Bavli שבת פרק א <-> משנה שבת פרק א, both directions ------------
    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    await page.goto(BASE + '/', { timeout: 180000 });
    await jump.waitFor({ timeout: 180000 });
    await jump.fill('שבת ב.');
    await tid('quick-jump-result').first().click();
    await tid('para-3').waitFor({ timeout: 20000 });
    await tid('para-3').click();
    await tid('parallel-group').waitFor({ timeout: 10000 });
    // Commentaries first; the parallel work in its own labelled section, folded, with its unit.
    assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['רש"י', 'תוספות']);
    assert.deepStrictEqual(await tid('parallel-group-name').allInnerTexts(), ['משנה']);
    assert.deepStrictEqual(await tid('parallel-tier').allInnerTexts(), ['⇄ מקביל']);
    assert.ok((await tid('parallel-section').innerText()).includes("מקבילים · שבת פרק א'"), await tid('parallel-section').innerText());
    assert.ok((await tid('parallel-block').innerText()).includes("שבת פרק א'"));
    assert.strictEqual(await tid('parallel-group-header').getAttribute('aria-expanded'), 'false', 'parallels start folded');
    assert.strictEqual(await tid('parallel-entry').count(), 0);
    assert.ok((await tid('commentary-title').innerText()).includes('מקבילים (1)'), await tid('commentary-title').innerText());
    // Compact layout kept: 36px title bar, 28px chips (the parallel chip too).
    assert.ok(Math.abs((await tid('commentary-title').evaluate((e) => e.parentElement.getBoundingClientRect().height)) - 36) <= 1);
    assert.strictEqual(Math.round((await tid('commentary-chip-parallel').boundingBox()).height), 28);
    assert.strictEqual((await tid('commentary-chip-parallel').innerText()).trim(), '⇄ משנה');
    // No category pills: the parallel work is one more chip (⇄), the commentators are chips too.
    assert.strictEqual(await page.locator('[data-testid^="commentary-kind-"]').count(), 0, 'no מפרשים / מקבילים buttons');
    assert.ok(!/מפרשים\s*\d|מקבילים\s*\d/.test(await tid('commentary-chipbar').innerText()));
    assert.strictEqual(await tid('commentary-chipbar').locator('[data-testid^="commentary-"]').count(), 4, 'הכל + רש"י + תוספות + ⇄ משנה');
    await shot('11-parallel-section');
    step('parallel works: מקבילים section + ⇄ chip (no category pills) next to רש"י / תוספות (compact 36px / 28px layout)');

    // Tapping the parallel chip shows the opening of משנה שבת פרק א with a prominent "פתח בספר ↗".
    await tid('commentary-chip-parallel').click();
    await tid('parallel-focus-row').waitFor();
    assert.ok((await tid('parallel-focus-row').innerText()).includes("⇄ משנה · שבת פרק א'"), await tid('parallel-focus-row').innerText());
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="parallel-entry"]').length > 0);
    const plain = (t) => t.replace(/[\u0591-\u05C7]/g, '');
    assert.ok(plain(await tid('parallel-entry').first().innerText()).includes('יציאות השבת'), `the overview opens on Mishnah 1:1: ${await tid('parallel-entry').first().innerText()}`);
    // The book / unit is named once (card header + focus row): no heading path repeated above each paragraph.
    const entryTexts = await tid('parallel-entry').allInnerTexts();
    assert.ok(entryTexts.length >= 3, 'several paragraphs');
    for (const t of entryTexts) assert.ok(!/משנה שבת|פרק א/.test(plain(t).split('\n').slice(0, 1).join('')), `no repeated title above a paragraph: ${t.slice(0, 40)}`);
    const openBg = await tid('parallel-open').evaluate((e) => getComputedStyle(e).backgroundColor);
    assert.ok(openBg !== 'rgba(0, 0, 0, 0)' && openBg !== 'transparent', 'prominent filled action');
    await shot('12-parallel-focus');
    await tid('commentary-chip-all').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 2);
    await tid('parallel-open').click();
    await page.waitForFunction(() => document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText.includes('משנה שבת'), null, { timeout: 15000 });
    await tid('para-6').waitFor({ timeout: 15000 });
    step('parallel chip -> overview of משנה שבת פרק א; "פתח בספר ↗" opens the Mishnah at the perek');

    // From the Mishnah (no commentaries at all in the sample) the drawer shows the Bavli's perek.
    await page.waitForTimeout(400);
    await tid('para-6').click();
    await tid('parallel-group').waitFor({ timeout: 10000 });
    assert.strictEqual(await tid('commentary-group').count(), 0);
    assert.deepStrictEqual(await tid('parallel-group-name').allInnerTexts(), ['בבלי']);
    assert.strictEqual(await tid('parallel-group-header').getAttribute('aria-expanded'), 'true', 'only parallels: they open');
    assert.ok(/^מקבילים \(1\)/.test((await tid('commentary-title').innerText()).trim()), await tid('commentary-title').innerText());
    assert.ok(plain(await tid('parallel-entry').first().innerText()).includes('יציאות השבת'), `the Bavli perek opens on its Mishnah: ${await tid('parallel-entry').first().innerText()}`);
    for (const t of await tid('parallel-entry').allInnerTexts()) assert.ok(!/דף ב\./.test(t), `no repeated daf title above a paragraph: ${t.slice(0, 40)}`);
    await shot('13-mishna-to-bavli');
    await tid('parallel-open').click();
    await page.waitForFunction(() => /^\s*שבת/.test(document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText || ''), null, { timeout: 15000 });
    await tid('para-3').waitFor({ timeout: 15000 });
    step('reverse direction: משנה שבת פרק א -> בבלי שבת פרק א (perek cut at "הדרן עלך"), opened in the reader');

    const real = errors.filter((e) => !/favicon|DevTools|Download the React DevTools/.test(e));
    assert.deepStrictEqual(real, [], 'console errors');
    console.log('\nall commentary e2e checks passed');
  } catch (e) {
    await shot('failure');
    console.error('✗', e.message); if (process.env.E2E_STACK) console.error(e.stack);
    if (errors.length) console.error('console errors:', errors.slice(0, 5));
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
