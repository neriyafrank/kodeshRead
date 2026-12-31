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
 * collapse-all, the commentator dropdown in the title bar (`הכל ▾` / `רש"י ▾` / `רש"י +2 ▾`: a row's name = only that
 * commentator and the list closes, its checkbox at the right = add / remove and the list stays open, הכל resets;
 * Escape / backdrop / the trigger close it), the name filter with abbreviations (אב"ע / מלבים / רש / תוס), and pinning a
 * favorite (persisted across reloads). There is no chip strip and no סנכרון toggle (the drawer always follows the
 * reading line). The tools row (filter / open-all) starts folded: it is opened with the sliders toggle in the
 * drawer's title bar, which shows a dot while a filter is active.
 *
 * Parallel works (shared/parallelWorks.js): on שבת ב. the sample's משנה שבת is a standalone
 * parallel work, never a commentator: its own "⇄ מקבילים · שבת פרק א'" section after רש"י /
 * תוספות and, in the dropdown, a row AFTER the commentators under the header `ספרים מקושרים · לא מפרשים` tagged `⇄ מקביל`; picking it shows the opening of the
 * Mishnah perek with a filled "פתח בספר ↗", which opens it; from the Mishnah the drawer shows the
 * Bavli's perek (cut at "הדרן עלך") and opens it back.
 *
 * Cross-references (shared/linkCategories.js): the sample's untyped Otzaria rows תענית <-> בראשית א:יד / א:כ are books of
 * their own, not commentators: on בראשית א:יד a "תלמוד (1)" section after the commentaries holds a folded תענית card (no
 * ⭐, no dropdown row, `קישורים (1)` in the title) that opens on a tap; from תענית both verses are one בראשית card under "תנ"ך (1)", open (nothing else to show).
 *
 * Quoting commentary (פרשנות מצטטת, shared/quotingCommentary.js) on בראשית לט:ז: אונקלוס (פרק לט, inline (ז)) and רש"י on לט:ז
 * stay direct; רש"י on לז:ב (stored as plain `commentary`, like the published library) gets its own folded card under a
 * divider + "פרשנים מצטטים (1)" header after the direct cards (always shown, no switch), badged, with its own location; filtering to רש"י shows both apart; the
 * sliders row's persisted switch hides / shows the section.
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
  const tid = rawTid;
  // Commentator dropdown (title bar): הכל / a row's NAME = only that commentator (the list closes) / its CHECKBOX (right,
  // RTL start) = add / remove (the list stays open). Rows carry the commentator's display name as aria-label.
  const pickerOpen = () => rawTid('commentary-picker').count().then((n) => n === 1);
  const openPicker = async () => {
    if (!(await pickerOpen())) {
      await rawTid('commentary-picker-trigger').click();
      await rawTid('commentary-picker').waitFor();
    }
  };
  const closePicker = async () => {
    if (await pickerOpen()) {
      await page.keyboard.press('Escape'); // = Android Back (Modal onRequestClose)
      await rawTid('commentary-picker').waitFor({ state: 'detached' });
    }
  };
  const pickerRow = (name) => page.locator(`[data-testid="commentary-picker-row"][aria-label='${name}']`);
  const pickOnly = async (name) => {
    await openPicker();
    await pickerRow(name).locator('[data-testid="commentary-picker-name"]').click();
    await rawTid('commentary-picker').waitFor({ state: 'detached' });
  };
  const toggleCheck = async (name) => {
    await openPicker();
    await pickerRow(name).locator('[data-testid="commentary-picker-check"]').click();
  };
  const pickAll = async () => {
    await openPicker();
    await rawTid('commentary-picker-all').click();
    await rawTid('commentary-picker').waitFor({ state: 'detached' });
  };
  const isChecked = (name) => pickerRow(name).locator('[data-testid="commentary-picker-check"]').getAttribute('aria-checked').then((v) => v === 'true');
  /** Dropdown entries top to bottom (הכל first); leaves the list as it found it. */
  const pickerTexts = async () => {
    const was = await pickerOpen();
    await openPicker();
    assert.strictEqual(await rawTid('commentary-picker-all').count(), 1, 'הכל is in the list');
    const t = ['הכל', ...(await rawTid('commentary-picker-name').allInnerTexts()).map((x) => x.trim())];
    if (!was) await closePicker();
    return t;
  };
  // (The "+N" count is wrapped in an LTR isolate: bidi controls are not part of the label.)
  const triggerLabel = () => rawTid('commentary-picker-label').innerText().then((t) => t.replace(/[\u2066-\u2069]/g, '').trim());
  /** The trigger reads `${name} ▾` (`הכל ▾`, `רש"י ▾`, `רש"י +2 ▾`). */
  const labelIs = (name) => page.waitForFunction((w) => document.querySelector('[data-testid="commentary-picker-label"]')?.innerText.replace(/[\u2066-\u2069]/g, '').trim() === w, `${name} ▾`, { timeout: 5000 }).catch(async () => assert.strictEqual(await triggerLabel(), `${name} ▾`, 'trigger label'));
  const shot = (name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);
  const step = (name) => console.log(`✓ ${name}`);
  /** A long-press (the button held 750 ms > delayLongPress) on a commentary paragraph. */
  const longPress = async (loc) => {
    await loc.scrollIntoViewIfNeeded();
    const b = await loc.boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + Math.min(b.height / 2, 24));
    await page.mouse.down();
    await page.waitForTimeout(750);
    await page.mouse.up();
  };
  /** "פתח בספר" of one paragraph: no header button any more; a long-press on the paragraph, then the toolbar's action. */
  const openInBook = async (loc) => {
    await longPress(loc);
    await rawTid('copy-open-in-book').waitFor({ timeout: 5000 });
    await rawTid('copy-open-in-book').click();
  };
  /** Accessible name of a card's header (it still names a direct commentary's block, which the row no longer shows). */
  /**
   * Baselines of the texts in a card header (name, role, scope, place): a zero-size inline-block probe appended to each span
   * sits on that span's baseline. All equal = one line of text, not boxes centred on their own font metrics.
   */
  const headerBaselines = (row) =>
    row.evaluate((r) =>
      [...r.querySelectorAll('[data-testid$="group-name"], [data-testid$="-tier"], [data-testid="quoting-badge"], [data-testid="quoting-location"], [data-testid="commentary-scope"], [data-testid="parallel-block"], [data-testid="reference-block"]')].map((el) => {
        const probe = document.createElement('span');
        probe.style.cssText = 'display:inline-block;width:0;height:0';
        el.appendChild(probe);
        const y = probe.getBoundingClientRect().top;
        probe.remove();
        return [el.dataset.testid, Math.round(y * 10) / 10];
      }),
    );
  const assertOneBaseline = async (row, what) => {
    const b = await headerBaselines(row);
    assert.ok(b.length >= 1 && b.every(([, y]) => Math.abs(y - b[0][1]) <= 0.5), `${what}: every header text on one baseline ${JSON.stringify(b)}`);
    return b;
  };
  const headerA11y = (loc) => loc.locator('[data-testid="commentary-group-header"]').getAttribute('aria-label');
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
    assert.strictEqual(await tid('commentary-scope').count(), 0, 'no coarse block shown on this paragraph');
    // Text-first cards: the header row is chevron + name + ⭐ only. No "פתח בספר ↗" pill, no comment-count badge, and a
    // direct commentary does not repeat the segment being read ("דף ב. · שורה א"): only its accessible name says it.
    for (const id of ['commentary-open-block', 'commentary-open-group', 'parallel-open', 'quoting-open', 'reference-open', 'commentary-block']) assert.strictEqual(await tid(id).count(), 0, `${id} is gone`);
    assert.ok(!(await tid('commentary-list').innerText()).includes('פתח בספר'), 'no פתח בספר button on a card');
    const headerRows = page.locator('[data-testid="commentary-card-header"]');
    assert.strictEqual(await headerRows.count(), 2);
    for (let i = 0; i < 2; i++) {
      const row = headerRows.nth(i);
      const text = (await row.innerText()).replace(/\s+/g, ' ').trim();
      const name = (await row.locator('[data-testid="commentary-group-name"]').innerText()).trim();
      assert.strictEqual(text, `${name} ☆`, `header row = name + ☆ only (no count, no location, no button): "${text}"`);
      assert.ok(!/[0-9]/.test(text), 'no count badge');
      assert.strictEqual(await row.locator('[data-testid="commentary-chevron"]').count(), 1, 'a chevron');
      assert.strictEqual(await row.locator('[data-testid="commentary-pin"]').count(), 1, 'a ⭐');
      // RTL: chevron + name at the right (start), ⭐ at the left (end), on one line.
      const rb = await row.boundingBox();
      const cb = await row.locator('[data-testid="commentary-chevron"]').boundingBox();
      const nb = await row.locator('[data-testid="commentary-group-name"]').boundingBox();
      const pb = await row.locator('[data-testid="commentary-pin"]').boundingBox();
      assert.ok(cb.x > nb.x && nb.x > pb.x && pb.x - rb.x < 40 && rb.x + rb.width - (cb.x + cb.width) < 24, `chevron | name ... ⭐ (${JSON.stringify({ rb, cb, nb, pb })})`);
      assert.ok(Math.abs(pb.y + pb.height / 2 - (nb.y + nb.height / 2)) <= 2, `⭐ centred on the name's line (${pb.y + pb.height / 2} / ${nb.y + nb.height / 2})`);
      await assertOneBaseline(row, 'direct card');
      assert.ok(rb.height >= 38, `comfortable header height (${rb.height})`);
      const bg = await row.evaluate((e) => getComputedStyle(e).backgroundColor);
      assert.ok(bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent', `no shaded header bar (${bg})`);
      const boxed = await row.evaluate((e) => [...e.querySelectorAll('*')].filter((x) => parseFloat(getComputedStyle(x).borderTopWidth) > 0 || (x.getAttribute('role') === 'button' && x.dataset.testid !== 'commentary-pin' && x.dataset.testid !== 'commentary-group-header')).length);
      assert.strictEqual(boxed, 0, 'no boxed badge / button in the header');
    }
    // The block is still named for screen readers (the card's accessible name).
    assert.ok((await headerA11y(tid('commentary-group').first())).includes('דף ב. · שורה א'), await headerA11y(tid('commentary-group').first()));
    // Folded = the chevron turned a quarter (pointing along the RTL reading direction); open = ∨.
    const chevronTurn = (i) => headerRows.nth(i).locator('[data-testid="commentary-chevron"]').evaluate((e) => getComputedStyle(e).transform);
    const openTurn = await chevronTurn(0);
    await tid('commentary-group-header').first().click();
    await page.waitForFunction(() => document.querySelector('[data-testid="commentary-group-header"]')?.getAttribute('aria-expanded') === 'false');
    const foldedTurn = await chevronTurn(0);
    assert.ok(openTurn === 'none' && foldedTurn !== 'none', `chevron: ∨ open (${openTurn}), rotated folded (${foldedTurn})`);
    await tid('commentary-group-header').first().click();
    await page.waitForFunction(() => document.querySelector('[data-testid="commentary-group-header"]')?.getAttribute('aria-expanded') === 'true');
    // The "שורה א" sub-heading is the block's label, not a standalone row in the drawer body.
    assert.ok(!(await tid('commentary-group').first().innerText()).replace('שורה א', '').includes('שורה'), 'no שורה heading rows');
    // Two commentators: no filter row / sliders toggle (from 4 commentators); no chip strip, no סנכרון toggle: the
    // commentator dropdown sits in the title bar instead.
    assert.strictEqual(await tid('commentary-tools-toggle').count(), 0);
    assert.strictEqual(await tid('commentary-tools').count(), 0);
    for (const id of ['commentary-chipstrip', 'commentary-chipbar', 'commentary-chip', 'commentary-chip-all', 'commentary-help', 'commentary-follow']) assert.strictEqual(await tid(id).count(), 0, `${id} is gone`);
    assert.ok(!(await tid('commentary-pane').innerText()).includes('סנכרון'), 'no סנכרון button');
    assert.strictEqual(await triggerLabel(), 'הכל ▾');
    assert.strictEqual(await tid('commentary-picker-trigger').getAttribute('aria-expanded'), 'false');
    // The dropdown: הכל + the commentators, then the parallel משנה under the "not commentators" divider, tagged.
    assert.deepStrictEqual(await pickerTexts(), ['הכל', 'רש"י', 'תוספות', 'משנה · ⇄ מקביל']);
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
    await pickOnly('רש"י');
    await tid('commentary-focus-row').waitFor();
    await labelIs('רש"י');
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
    assert.strictEqual(await triggerLabel(), 'רש"י ▾', 'the selection is kept while everything is shown here');
    await tid('para-5').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="commentary-focus-row"]')?.getAttribute('aria-label') === 'רש"י');
    assert.strictEqual(await tid('commentary-override-note').count(), 0);
    await pickAll();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group-name"]').length === 2);
    step('same book: no note of the chosen commentator here -> "הצג את כל המפרשים לפסקה זו"; the filter applies again on the next paragraph');

    // Paragraph-specific Rashi on a Bavli amud: paragraph 3 (line 5) shows only רש"י שורה ג ("העני עומד
    // בחוץ" + "חייב"), paragraph 5 (line 7) only שורה ה ("שניהם פטורין"), paragraph 7 (line 9) only שורה ז.
    const rashiOnly = async (line, header, ...needles) => {
      await tid(`para-${line}`).click();
      // (The block is not repeated on the card - it IS this paragraph -: it is the header's accessible name.)
      await page.waitForFunction((h) => document.querySelector('[data-testid="commentary-group-header"]')?.getAttribute('aria-label')?.includes(h), header).catch(async (e) => {
        throw new Error(`line ${line}: no "${header}" block; drawer shows ${JSON.stringify(await tid('commentary-group-header').evaluateAll((els) => els.map((x) => x.getAttribute('aria-label'))))} / ${e.message}`);
      });
      assert.strictEqual(await tid('commentary-block').count(), 0, 'no repeated location on a direct card');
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

    // Auto-sync is always on (no סנכרון toggle): scrolling the text moves the drawer to the paragraph at the reading line.
    const firstEntry = async () => (await tid('commentary-entry').first().innerText()).slice(0, 60);
    const beforeFollow = await firstEntry();
    assert.strictEqual(await tid('commentary-follow').count(), 0, 'no סנכרון toggle');
    const list = await tid('reader-list').boundingBox();
    await page.mouse.move(list.x + 200, list.y + 150);
    await page.mouse.wheel(0, 900);
    await page.waitForFunction(
      (prev) => (document.querySelector('[data-testid="commentary-entry"]')?.innerText || '').slice(0, 60) !== prev,
      beforeFollow,
      { timeout: 5000 },
    );
    step(`auto-sync always on: scrolling re-syncs the drawer ("${(await firstEntry()).split('\n').pop().slice(0, 20)}…")`);
    // The drawer may now be on a paragraph covered only by תוספות' amud-level block (every covered line counts): step on
    // (← = next linked paragraph) to one that also has a רש"י note.
    const hasRashi = async () => (await tid('commentary-group-name').allInnerTexts()).includes('רש"י');
    for (let i = 0; i < 20 && !(await hasRashi()); i++) {
      if (await tid('commentary-next').isDisabled()) break;
      await tid('commentary-next').click();
      await page.waitForTimeout(250);
    }

    // Single-commentator focus (רש"י only) stays on while the drawer opens another book's paragraph.
    await pickOnly('רש"י');
    await tid('commentary-focus-row').waitFor();
    assert.strictEqual(await tid('commentary-focus-row').getAttribute('aria-label'), 'רש"י');
    // Focus mode: no card header / name repeated under the title bar; the favorite stays, no button, no repeated location.
    assert.strictEqual(await tid('commentary-group-header').count(), 0, 'no accordion header in focus mode');
    assert.strictEqual(await tid('commentary-group-name').count(), 0, 'commentator name not repeated');
    assert.strictEqual(await tid('commentary-pin').count(), 1, 'favorite toggle in the slim row');
    assert.strictEqual(await tid('commentary-open-block').count(), 0, 'no פתח בספר button in the slim row');
    assert.strictEqual(await tid('commentary-block').count(), 0, 'the segment being read is not repeated');
    assert.strictEqual((await tid('commentary-focus-row').innerText()).trim(), '☆', 'the slim row holds just the ⭐');
    const focusH = (await tid('commentary-focus-row').boundingBox()).height;
    assert.ok(focusH <= 30, `slim utility row (${focusH}px)`);
    // Compact chrome: one title row; the trigger names the active commentator (nothing else to collapse).
    const titleH = (await tid('commentary-title').evaluate((e) => e.parentElement.getBoundingClientRect().height));
    assert.ok(titleH <= 40, `single-line title bar (${titleH}px)`);
    assert.strictEqual(await triggerLabel(), 'רש"י ▾');
    assert.ok(!(await tid('commentary-title').innerText()).includes('רש"י'), 'the name is on the trigger, not repeated in the title');
    const trigBox = await tid('commentary-picker-trigger').boundingBox();
    assert.ok(trigBox.height <= 30 && trigBox.width <= 140, `compact trigger (${JSON.stringify(trigBox)})`);
    await shot('3z-focus');
    await pickAll();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 2);
    assert.strictEqual(await triggerLabel(), 'הכל ▾', 'הכל: the trigger says so');
    assert.ok(/^מפרשים/.test((await tid('commentary-title').innerText()).trim()));
    assert.ok((await tid('commentary-group-name').first().innerText()).trim().length > 0, 'each entry labelled with its commentator');
    await pickOnly('רש"י');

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
    assert.ok(!(await tid('commentary-list').innerText()).includes('↗'), 'no ↗ button at all: פתח בספר is a long-press action');
    assert.strictEqual(await tid('commentary-open-block').count(), 0, 'no card-level "פתח בספר ↗"');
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
    await pickAll();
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
    await pickOnly('רש"י'); // back to the רש"י focus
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
    const otherLabel = (await tid('commentary-picker-label').count()) ? await triggerLabel() : 'הכל ▾';
    assert.strictEqual(otherLabel, 'הכל ▾', 'no active commentator carried over');
    await shot('4b-other-book');
    step('another book: a commentator filter that does not exist there is dropped (base text shown, no empty state)');
    // (No header button: a long-press on the base paragraph -> "פתח בספר" opens that exact paragraph.)
    await openInBook(page.locator('[data-testid^="commentary-entry"]').first());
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
    step(`long-press "פתח בספר" opens the base paragraph and highlights it (${lit} rows)`);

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
      const h = await tid('commentary-title').evaluate((e) => e.parentElement.getBoundingClientRect()); // the title bar
      return h.y + h.height;
    };
    const firstCardGap = async () => (await tid('commentary-group').first().boundingBox()).y - (await headerBottom());
    const collapsedGap = await firstCardGap();
    assert.ok(collapsedGap < 24, `commentaries start right under the title bar (${collapsedGap}px)`);
    await setTools(true);
    assert.strictEqual(await toolsToggle.getAttribute('aria-expanded'), 'true');
    for (const id of ['commentary-filter', 'commentary-toggle-all']) assert.ok(await tid(id).isVisible(), `${id} shown`);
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

    // Close all / open all (in the tools header): the button reads the cards as shown. 4 of 8 are open -> "סגור הכל".
    await setTools(true);
    const toggleAllText = () => tid('commentary-toggle-all').innerText().then((t) => t.trim());
    const toggleAllIs = (want) => page.waitForFunction((w) => document.querySelector('[data-testid="commentary-toggle-all"]')?.innerText.trim() === w, want, { timeout: 5000 });
    const everyHeader = (want) => page.waitForFunction((w) => [...document.querySelectorAll('[data-testid="commentary-group-header"]')].every((e) => e.getAttribute('aria-expanded') === w), want);
    assert.strictEqual(await toggleAllText(), 'סגור הכל', 'some cards open -> סגור הכל');
    assert.strictEqual(await tid('commentary-toggle-all').getAttribute('aria-label'), 'סגור את כל המפרשים');
    await tid('commentary-toggle-all').click();
    await everyHeader('false');
    assert.strictEqual(await tid('commentary-entry').count(), 0);
    await toggleAllIs('פתח הכל');
    assert.strictEqual(await tid('commentary-toggle-all').getAttribute('aria-label'), 'פתח את כל המפרשים');
    await tid('commentary-toggle-all').click();
    await everyHeader('true');
    await toggleAllIs('סגור הכל');
    // One card opened by hand while all are folded -> סגור הכל again (the real state, not a stale flag).
    await tid('commentary-toggle-all').click();
    await everyHeader('false');
    await toggleAllIs('פתח הכל');
    await card('ספורנו').locator('[data-testid="commentary-group-header"]').click();
    await toggleAllIs('סגור הכל');
    await card('ספורנו').locator('[data-testid="commentary-group-header"]').click();
    await toggleAllIs('פתח הכל');
    assert.strictEqual(await tid('commentary-entry').count(), 0);
    step('סגור הכל (some open) -> all folded -> פתח הכל -> all open -> סגור הכל; a card toggled by hand updates the button');

    // --- commentator dropdown: הכל + the commentators in priority order; no category entries --------------------
    await setTools(false);
    const showing = async (names) => {
      try {
        await page.waitForFunction((n) => JSON.stringify([...document.querySelectorAll('[data-testid="commentary-group-name"], [data-testid="commentary-focus-row"]')].map((e) => (e.dataset.testid === 'commentary-focus-row' ? e.getAttribute('aria-label') : e.innerText))) === JSON.stringify(n), names, { timeout: 5000 });
      } catch {
        assert.deepStrictEqual(await groupNames(), names, 'commentators shown');
      }
    };
    const openCount = async () => (await tid('commentary-group-header').evaluateAll((els) => els.filter((e) => e.getAttribute('aria-expanded') === 'true').length)) + (await tid('commentary-focus-row').count());
    assert.strictEqual(await triggerLabel(), 'הכל ▾');
    await openPicker();
    assert.strictEqual(await tid('commentary-picker-trigger').getAttribute('aria-expanded'), 'true');
    assert.deepStrictEqual(await pickerTexts(), ['הכל', ...PRIORITY], 'dropdown: הכל first, then the commentators in priority order');
    assert.strictEqual(await page.locator('[data-testid^="commentary-kind-"]').count(), 0, 'no kind filter buttons');
    assert.ok(!(await tid('commentary-picker').innerText()).match(/מפרשים\s*\d|תרגומים\s*\d/), 'no "מפרשים 7" / "תרגומים 1" entries');
    assert.strictEqual(await tid('commentary-picker-row').count(), 8, '8 commentator / targum rows');
    assert.strictEqual(await tid('commentary-picker-all').getAttribute('aria-pressed'), 'true');
    assert.ok((await tid('commentary-picker-hint').innerText()).includes('✓'), 'one-line hint about the checkboxes');
    // Geometry: a popover in its own window, below the trigger, on screen, over the drawer (never clipped by it); every
    // row = a >= 40x40 checkbox at the RIGHT (RTL start) + the name to its left; the list scrolls when it is longer.
    const geo = await page.evaluate(() => {
      const r = (el) => el.getBoundingClientRect().toJSON();
      const q = (id) => document.querySelector(`[data-testid="${id}"]`);
      return {
        trigger: r(q('commentary-picker-trigger')),
        panel: r(q('commentary-picker')),
        pane: r(q('commentary-pane')),
        vw: innerWidth,
        vh: innerHeight,
        rows: [...document.querySelectorAll('[data-testid="commentary-picker-row"]')].map((row) => ({
          check: r(row.querySelector('[data-testid="commentary-picker-check"]')),
          name: r(row.querySelector('[data-testid="commentary-picker-name"]')),
        })),
        dir: getComputedStyle(q('commentary-picker-name').firstElementChild || q('commentary-picker-name')).direction,
        bg: getComputedStyle(q('commentary-picker')).backgroundColor,
      };
    });
    assert.ok(geo.panel.top >= geo.trigger.bottom - 1 && geo.panel.top <= geo.trigger.bottom + 12, `below the trigger (${geo.panel.top} / ${geo.trigger.bottom})`);
    assert.ok(geo.panel.left >= 0 && geo.panel.right <= geo.vw && geo.panel.bottom <= geo.vh, `on screen ${JSON.stringify(geo.panel)}`);
    assert.ok(geo.panel.left < geo.trigger.right && geo.panel.right > geo.trigger.left, 'under the trigger');
    assert.ok(geo.panel.height > 3 * 44, `room for several rows (${geo.panel.height}px)`);
    assert.strictEqual(geo.bg, 'rgb(42, 42, 42)', 'themed (Dark surface)');
    for (const row of geo.rows.filter((x) => x.check.height > 0)) {
      assert.ok(row.check.width >= 40 && row.check.height >= 40, `checkbox target >= 40x40 (${row.check.width}x${row.check.height})`);
      assert.ok(row.check.left >= row.name.right - 1, 'checkbox at the right (RTL start), name to its left');
    }
    assert.strictEqual(geo.dir, 'rtl');
    const scroll = await page.evaluate(() => {
      const list = document.querySelector('[data-testid="commentary-picker-list"]');
      const before = list.scrollHeight > list.clientHeight + 1;
      list.scrollTop = list.scrollHeight;
      const last = [...document.querySelectorAll('[data-testid="commentary-picker-row"]')].pop().getBoundingClientRect();
      const box = list.getBoundingClientRect();
      const visible = last.bottom <= box.bottom + 1 && last.top >= box.top - 1;
      list.scrollTop = 0;
      return { overflow: before, visible };
    });
    assert.ok(!scroll.overflow || scroll.visible, `a long list scrolls vertically to its last row (${JSON.stringify(scroll)})`);
    await shot('7-dropdown-open');
    step(`commentator dropdown: הכל + ${PRIORITY.length} commentators in priority order, below the trigger, themed, RTL checkboxes`);

    // A row's NAME: only that commentator, the list closes.
    await pickOnly('אונקלוס');
    await showing(['אונקלוס']);
    await labelIs('אונקלוס');
    assert.deepStrictEqual(await tid('commentary-tier').allInnerTexts().catch(() => []), [], 'focus mode: no card header badge row');
    assert.strictEqual(await tid('commentary-picker-trigger').getAttribute('aria-expanded'), 'false');
    // הכל resets and closes.
    await pickAll();
    await showing(PRIORITY);
    await labelIs('הכל');
    // Name taps replace any selection.
    await pickOnly('רש"י');
    await showing(['רש"י']);
    assert.strictEqual(await openCount(), 1);
    // Verse 2: the sample רש"י has one exact `links` row here, which wins over its chapter-level block.
    await page.waitForFunction(() => document.querySelectorAll('[data-testid^="commentary-entry"]').length === 1, null, { timeout: 5000 });
    await openPicker();
    assert.strictEqual(await tid('commentary-picker-all').getAttribute('aria-pressed'), 'false');
    assert.ok(await isChecked('רש"י'), 'the selected commentator is checked');
    await shot('7a-single');
    await pickerRow('אבן עזרא').locator('[data-testid="commentary-picker-name"]').click();
    await rawTid('commentary-picker').waitFor({ state: 'detached' });
    await showing(['אבן עזרא']);
    await labelIs('אבן עזרא');
    await pickOnly('אבן עזרא'); // the same name again: still only it
    await showing(['אבן עזרא']);
    await pickAll();
    await showing(PRIORITY);
    step('a commentator\'s name selects only it and closes the list; הכל resets and closes');

    // Checkboxes: additive multi-select, the list stays open; unchecking the last one is הכל again.
    await toggleCheck('רמב"ן'); // from הכל: starts the set with רמב"ן
    assert.ok(await pickerOpen(), 'a checkbox keeps the list open');
    await showing(['רמב"ן']);
    assert.ok(await isChecked('רמב"ן'));
    await labelIs('רמב"ן');
    await toggleCheck('רש"י');
    assert.ok(await pickerOpen());
    await showing(['רש"י', 'רמב"ן']); // canonical order, not tap order
    await labelIs('רש"י +1');
    await toggleCheck('גור אריה');
    await showing(['רש"י', 'רמב"ן', 'גור אריה']);
    await labelIs('רש"י +2');
    assert.ok((await isChecked('רש"י')) && (await isChecked('רמב"ן')) && (await isChecked('גור אריה')) && !(await isChecked('אבן עזרא')));
    assert.strictEqual(await tid('commentary-picker-all').getAttribute('aria-pressed'), 'false');
    await shot('7b-multi');
    await toggleCheck('רמב"ן');
    await showing(['רש"י', 'גור אריה']);
    await labelIs('רש"י +1');
    await toggleCheck('רש"י');
    await showing(['גור אריה']);
    await labelIs('גור אריה');
    await toggleCheck('גור אריה'); // the last one: back to הכל
    await showing(PRIORITY);
    await labelIs('הכל');
    assert.ok(await pickerOpen(), 'still open after unchecking the last one');
    assert.strictEqual(await tid('commentary-picker-all').getAttribute('aria-pressed'), 'true');
    step('checkboxes add / remove commentators without closing the list ("רש"י +1 ▾", "רש"י +2 ▾"); unchecking the last one = הכל');

    // Closing: Escape (= Android Back), the backdrop, the trigger again.
    await closePicker();
    assert.strictEqual(await tid('commentary-picker-trigger').getAttribute('aria-expanded'), 'false');
    await openPicker();
    await page.mouse.click(12, 20); // outside the panel: the backdrop
    await rawTid('commentary-picker').waitFor({ state: 'detached' });
    await openPicker();
    const tb = await tid('commentary-picker-trigger').boundingBox();
    await page.mouse.click(tb.x + tb.width / 2, tb.y + tb.height / 2); // the trigger again
    await rawTid('commentary-picker').waitFor({ state: 'detached' });
    await showing(PRIORITY);
    step('the list closes on Escape / Back, a tap outside it and a second tap on the trigger');

    // Several checked: stacked open, in canonical order.
    await toggleCheck('רמב"ן');
    await toggleCheck('רש"י');
    await closePicker();
    await showing(['רש"י', 'רמב"ן']);
    assert.strictEqual(await openCount(), 2);
    const gs = await tid('commentary-group').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().y));
    assert.ok(gs[0] < gs[1], 'sequential: רש"י above רמב"ן');

    // Sticky across verses; empty state when the verse lacks the chosen commentators.
    await toggleCheck('רמב"ן');
    await toggleCheck('גור אריה');
    await closePicker();
    await showing(['רש"י', 'גור אריה']);
    await tid('para-5').last().click();
    await page.waitForTimeout(500);
    const afterVerse = await groupNames();
    const emptyText = (await tid('commentary-empty').count()) ? (await tid('commentary-empty').innerText()).trim() : '';
    await shot('7c-next-verse');
    assert.strictEqual(await triggerLabel(), 'רש"י +1 ▾', 'the selection is kept on the next verse');
    if (afterVerse.length) {
      assert.ok(afterVerse.every((n) => ['רש"י', 'גור אריה'].includes(n)), `selection sticks on the next verse (${afterVerse})`);
    } else {
      assert.strictEqual(emptyText, 'אין פירוש של המפרשים שנבחרו לקטע זה');
      assert.strictEqual((await tid('commentary-filter-reset').innerText()).trim(), 'בטל את הסינון');
      await tid('commentary-filter-reset').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length > 0);
      await labelIs('הכל');
    }
    await pickAll();
    step('multi-selection stacked in canonical order and kept while moving between verses');

    // The sliders button only folds the name filter / open-all row: independent of the commentator dropdown.
    const filterShown = () => rawTid('commentary-filter').count().then((n) => n === 1);
    assert.ok(!(await filterShown()), 'the filter row starts folded');
    await toolsToggle.click();
    await tid('commentary-filter').waitFor();
    assert.strictEqual(await toolsToggle.getAttribute('aria-expanded'), 'true');
    await pickOnly('רש"י');
    await showing(['רש"י']);
    assert.ok(await filterShown(), 'picking a commentator leaves the filter row as it is');
    await toolsToggle.click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="commentary-tools"]'));
    await pickAll();
    await showing(PRIORITY);
    step('the sliders button folds only the name filter / open-all row');

    await setTools(true);
    // Name filter        await setTools(true);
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
    assert.deepStrictEqual(commentaryAligns.block, [], 'direct cards repeat no block breadcrumb (the verse being read)');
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
    assert.strictEqual((await pickerTexts())[1], '★ גור אריה', 'the favorite is the first commentator in the dropdown');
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

    // --- the dropdown follows the paragraph: ‹ › steps (8 -> 7 -> 8 commentators), card list back at the top -----------
    const groupCount = (n) => page.waitForFunction((k) => document.querySelectorAll('[data-testid="commentary-group"]').length === k, n, { timeout: 10000 });
    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    await openBereshit();
    await tid('para-7').last().click();
    await groupCount(8);
    assert.deepStrictEqual(await pickerTexts(), ['הכל', ...PRIORITY], 'פסוק ה: 8 commentators');
    const scrollCards = () => page.evaluate(() => (document.querySelector('[data-testid="commentary-list"]').scrollTop = 10000));
    await scrollCards();
    await tid('commentary-next').click();
    await groupCount(7);
    await page.waitForTimeout(150);
    assert.strictEqual((await pickerTexts()).length, 8, 'הכל + 7 commentators after the step');
    assert.strictEqual(await page.evaluate(() => document.querySelector('[data-testid="commentary-list"]').scrollTop), 0, 'the card list is back at y = 0 after the step');
    await scrollCards();
    await tid('commentary-prev').click();
    await groupCount(8);
    assert.deepStrictEqual(await pickerTexts(), ['הכל', ...PRIORITY], 'same entries, same order after the round trip');
    await shot('6b-dropdown-after-steps');
    step('dropdown entries follow the paragraph on every ‹ › step (8 -> 7 -> 8), card list back at the top');

    // --- auto-sync trigger (shared/readerSync.js): a paragraph's LAST line clipped at the top edge hands over ---------
    // בראשית א: verse ב = 2 lines, verse ג = 1 line (400px wide). The reader is scrolled by hand to exact offsets: the
    // drawer must move while the previous verse is still PARTLY on screen, and come back when its last line is whole.
    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    await openBereshit();
    await tid('para-4').last().click();
    await page.waitForTimeout(900); // past the tap's own settle window (its reveal scroll never moves the drawer)
    const readerScroller = `(() => { const l = [...document.querySelectorAll('[data-testid="reader-list"]')]; return l[l.length - 1]; })()`;
    const lineGeo = (n) =>
      page.evaluate(([sc, n]) => {
        const list = eval(sc);
        const tx = list.querySelector(`[data-testid="verse-text-${n}"]`);
        const row = list.querySelector(`[data-testid="para-${n}"]`);
        const lh = parseFloat(getComputedStyle(tx).lineHeight);
        const r = tx.getBoundingClientRect();
        return { viewTop: list.getBoundingClientRect().top, lh, lines: Math.round(r.height / lh), firstLineTop: r.top, lastLineTop: r.bottom - lh, lastLineBottom: r.bottom, rowBottom: row.getBoundingClientRect().bottom };
      }, [readerScroller, n]);
    /** Scrolls the reader so its top edge is at viewport y `y` (a real scroll event, like a finger drag). */
    const topEdgeTo = (y) => page.evaluate(([sc, y]) => { const list = eval(sc); list.scrollTop += y - list.getBoundingClientRect().top; }, [readerScroller, y]);
    const syncedRows = () => page.evaluate((sc) => [...eval(sc).querySelectorAll('[data-testid^="para-"][aria-selected="true"]')].map((e) => e.dataset.testid), readerScroller);
    const syncedIs = async (id, msg) => {
      await page.waitForFunction(([sc, id]) => { const s = [...eval(sc).querySelectorAll('[data-testid^="para-"][aria-selected="true"]')]; return s.length === 1 && s[0].dataset.testid === id; }, [readerScroller, id], { timeout: 4000 }).catch(() => undefined);
      assert.deepStrictEqual(await syncedRows(), [id], msg);
    };
    const stays = async (id, msg) => {
      await page.waitForTimeout(500);
      assert.deepStrictEqual(await syncedRows(), [id], msg);
    };
    await syncedIs('para-4', 'tapped verse ב');
    const v2 = await lineGeo(4);
    assert.ok(v2.lines >= 2, `verse ב wraps (${v2.lines} lines of ${v2.lh}px)`);
    // 1. Lines 1..N-1 of verse ב scrolled off, the edge exactly on top of its last line (still whole): verse ב stays.
    await topEdgeTo(v2.lastLineTop);
    const v2b = await lineGeo(4);
    assert.ok(v2b.firstLineTop + (v2.lines - 1) * v2.lh <= v2b.viewTop + 1, `line 1 is off screen (${v2b.firstLineTop} / ${v2b.viewTop})`);
    await stays('para-4', 'lines 1..N-1 clipped: still verse ב');
    // 2. The edge cuts the LAST line in half (verse ב still partly on screen): verse ג already.
    let gv = await lineGeo(4);
    await topEdgeTo(gv.lastLineTop + gv.lh / 2);
    gv = await lineGeo(4);
    assert.ok(gv.lastLineBottom > gv.viewTop + 5 && gv.rowBottom > gv.viewTop, `verse ב still partly visible (last line bottom ${gv.lastLineBottom} under the edge ${gv.viewTop})`);
    assert.ok(gv.lastLineTop < gv.viewTop - 3, 'and its last line is clipped');
    await syncedIs('para-5', 'last line of verse ב clipped -> the drawer is on verse ג');
    assert.strictEqual(await tid('commentary-pane').count(), 1, 'drawer open');
    await shot('14-sync-last-line-clipped');
    // 3. Back up until the last line is whole again (1px under the edge): verse ב again.
    gv = await lineGeo(4);
    await topEdgeTo(gv.lastLineTop - 1);
    await syncedIs('para-4', 'last line of verse ב whole again -> back to verse ב');
    // 4. Single-line verse ג: on the edge it stays; its line starting to be clipped -> verse ד.
    let v3 = await lineGeo(5);
    assert.strictEqual(v3.lines, 1, 'verse ג is one line');
    await topEdgeTo(v3.firstLineTop);
    await syncedIs('para-5', 'verse ג line exactly at the top edge: verse ג');
    await stays('para-5', 'and it stays there');
    v3 = await lineGeo(5);
    await topEdgeTo(v3.firstLineTop + v3.lh / 2);
    v3 = await lineGeo(5);
    assert.ok(v3.lastLineBottom > v3.viewTop, 'verse ג still half visible');
    await syncedIs('para-6', 'verse ג line half clipped -> verse ד');
    step(`auto-sync switches as soon as the last line is clipped at the top edge (2-line verse ב -> ג while ב is still half visible, back up -> ב; 1-line ג -> ד; line ${v2.lh}px)`);

    // --- progressive first frame (shared/commentaryLoad.js): phase 2 held back 2.5 s by the e2e hook ----------------
    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    await page.goto(BASE + '/', { timeout: 180000 });
    await tid('quick-jump-input').last().waitFor({ timeout: 180000 });
    // The reader's background preload (shared/commentaryPreload.js) is off here: this step inspects a COLD first frame.
    await page.evaluate(() => ((globalThis.__KODESHREAD_COMMENTARY_DELAY_MS__ = 2500), (globalThis.__KODESHREAD_COMMENTARY_PRELOAD__ = false)));
    await tid('quick-jump-input').last().fill('בראשית א');
    await page.locator('[data-testid="quick-jump-result"]', { hasText: 'בראשית' }).last().click();
    await tid('para-3').last().waitFor({ timeout: 20000 });
    const t0 = Date.now();
    await tid('para-3').last().click();
    // First frame: every commentator is known (title count, dropdown, card headers), only the top open cards have text.
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 8, null, { timeout: 2000 });
    assert.ok((await tid('commentary-title').innerText()).includes('מפרשים (8)'), await tid('commentary-title').innerText());
    assert.deepStrictEqual(await pickerTexts(), ['הכל', ...PRIORITY], 'the whole commentator dropdown on the first frame');
    assert.deepStrictEqual(await expandedFlags(), [true, true, true, false, false, false, false, false], 'same default expansion as a full load');
    assert.ok((await card('אונקלוס').locator('[data-testid^="commentary-entry"]').count()) > 0, 'card 1 has its text');
    assert.strictEqual(await card('רש"י').locator('[data-testid^="commentary-entry"]').count(), 2, 'card 2 has its text');
    assert.strictEqual(await card('רמב"ן').locator('[data-testid="commentary-card-loading"]').count(), 1, 'card 3 (below the first two) loads after the first frame: a small spinner');
    assert.strictEqual(await tid('commentary-empty').count(), 0, 'never an empty state');
    assert.ok(!(await tid('commentary-pane').innerText()).includes('אין מפרשים'), 'never "אין מפרשים"');
    // A commentator that has not been read yet, picked from the dropdown: read at once (ahead of phase 2), no empty state.
    const tPick = Date.now();
    await pickOnly('גור אריה');
    await tid('commentary-focus-row').waitFor({ timeout: 2000 });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid^="commentary-entry"]').length > 0, null, { timeout: 2000 });
    const pickMs = Date.now() - tPick;
    assert.ok((await tid('commentary-list').innerText()).includes('לא היה צריך להתחיל את התורה'), 'גור אריה text shown');
    assert.ok(Date.now() - t0 < 2500, `picked commentator shown before phase 2 started (${Date.now() - t0} ms after the tap on the verse)`);
    assert.strictEqual(await tid('commentary-empty').count(), 0, 'no empty state for a not-yet-read commentator');
    await pickAll();
    // Phase 2: the rest arrives (card 3 gets its text), the result is the full one.
    await card('רמב"ן').locator('[data-testid^="commentary-entry"]').first().waitFor({ timeout: 6000 });
    assert.strictEqual(await tid('commentary-card-loading').count(), 0);
    assert.deepStrictEqual(await groupNames(), PRIORITY);
    await page.evaluate(() => ((globalThis.__KODESHREAD_COMMENTARY_DELAY_MS__ = 0), (globalThis.__KODESHREAD_COMMENTARY_PRELOAD__ = true)));
    step(`progressive drawer: first frame = 8 headers + dropdown + 2 open cards' text; a picked unread commentator in ${pickMs} ms; the rest after the frame`);

    // --- background preload (shared/commentaryPreload.js): the reading line's paragraph is read before the drawer opens ---
    // Phase 2 of a drawer-started load is held back 5 s: a drawer that opens complete at once was preloaded.
    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    await page.goto(BASE + '/', { timeout: 180000 });
    await tid('quick-jump-input').last().waitFor({ timeout: 180000 });
    await page.evaluate(() => delete globalThis.__KODESHREAD_COMMENTARY_PRELOAD_STATS__);
    await tid('quick-jump-input').last().fill('בראשית א');
    await page.locator('[data-testid="quick-jump-result"]', { hasText: 'בראשית' }).last().click();
    await tid('para-3').last().waitFor({ timeout: 20000 });
    await page.waitForFunction(() => (globalThis.__KODESHREAD_COMMENTARY_PRELOAD_STATS__?.completed ?? 0) >= 1, null, { timeout: 10000 });
    const preloadStats = await page.evaluate(() => globalThis.__KODESHREAD_COMMENTARY_PRELOAD_STATS__);
    await page.evaluate(() => (globalThis.__KODESHREAD_COMMENTARY_DELAY_MS__ = 5000));
    const tPre = Date.now();
    await tid('para-3').last().click();
    await card('רמב"ן').locator('[data-testid^="commentary-entry"]').first().waitFor({ timeout: 2000 });
    const preMs = Date.now() - tPre;
    assert.strictEqual(await tid('commentary-card-loading').count(), 0, 'a preloaded paragraph opens complete (no card still loading)');
    assert.deepStrictEqual(await groupNames(), PRIORITY);
    await page.evaluate(() => (globalThis.__KODESHREAD_COMMENTARY_DELAY_MS__ = 0));
    step(`background preload: ${preloadStats.completed} paragraph(s) complete + ${preloadStats.firstFrames} first frame(s) before any tap; the drawer opened complete in ${preMs} ms`);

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
    assert.strictEqual((await assertOneBaseline(page.locator('[data-testid="parallel-card-header"]'), 'parallel card')).length, 3, 'משנה, ⇄ מקביל, its unit');
    assert.strictEqual(await tid('parallel-group-header').getAttribute('aria-expanded'), 'false', 'parallels start folded');
    assert.strictEqual(await tid('parallel-entry').count(), 0);
    assert.ok((await tid('commentary-title').innerText()).includes('מקבילים (1)'), await tid('commentary-title').innerText());
    // Compact layout kept: 36px title bar; the parallel work is not in the commentator dropdown (commentators only).
    assert.ok(Math.abs((await tid('commentary-title').evaluate((e) => e.parentElement.getBoundingClientRect().height)) - 36) <= 1);
    assert.strictEqual(await page.locator('[data-testid^="commentary-kind-"]').count(), 0, 'no מפרשים / מקבילים buttons');
    assert.deepStrictEqual(await pickerTexts(), ['הכל', 'רש"י', 'תוספות', 'משנה · ⇄ מקביל'], 'the parallel is a tagged row after the commentators');
    await openPicker();
    assert.strictEqual(await rawTid('commentary-picker-others').count(), 1, 'one "לא מפרשים" divider');
    assert.ok((await rawTid('commentary-picker-others').innerText()).includes('לא מפרשים'));
    const dividerY = await rawTid('commentary-picker-others').evaluate((e) => e.getBoundingClientRect().top);
    const lastCommentatorY = await pickerRow('תוספות').evaluate((e) => e.getBoundingClientRect().top);
    const parallelY = await pickerRow('משנה').evaluate((e) => e.getBoundingClientRect().top);
    assert.ok(lastCommentatorY < dividerY && dividerY < parallelY, 'commentators, then the divider, then the non-commentator');
    await closePicker();
    await shot('11-parallel-section');
    step('parallel works: מקבילים section after רש"י / תוספות; a tagged row under the "לא מפרשים" divider in the dropdown (compact 36px title bar)');

    // Opening the parallel card shows the opening of משנה שבת פרק א; a long-press on a paragraph opens it in the book.
    await tid('parallel-group-header').click();
    assert.strictEqual(await tid('parallel-group-header').getAttribute('aria-expanded'), 'true');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="parallel-entry"]').length > 0);
    const plain = (t) => t.replace(/[\u0591-\u05C7]/g, '');
    assert.ok(plain(await tid('parallel-entry').first().innerText()).includes('יציאות השבת'), `the overview opens on Mishnah 1:1: ${await tid('parallel-entry').first().innerText()}`);
    // The book / unit is named once (card header + focus row): no heading path repeated above each paragraph.
    const entryTexts = await tid('parallel-entry').allInnerTexts();
    assert.ok(entryTexts.length >= 3, 'several paragraphs');
    for (const t of entryTexts) assert.ok(!/משנה שבת|פרק א/.test(plain(t).split('\n').slice(0, 1).join('')), `no repeated title above a paragraph: ${t.slice(0, 40)}`);
    assert.strictEqual(await tid('parallel-open').count(), 0, 'no header button on a parallel card either');
    assert.ok((await tid('parallel-block').innerText()).includes("שבת פרק א'"), 'a parallel keeps its unit (another place)');
    await shot('12-parallel-open');
    assert.strictEqual(await tid('commentary-group').count(), 2, 'opening a parallel never filters the commentators');
    await openInBook(tid('parallel-entry').first());
    await page.waitForFunction(() => document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText.includes('משנה שבת'), null, { timeout: 15000 });
    await tid('para-6').waitFor({ timeout: 15000 });
    step('parallel card -> overview of משנה שבת פרק א; long-press "פתח בספר" opens the Mishnah at that paragraph');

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
    await openInBook(tid('parallel-entry').first());
    await page.waitForFunction(() => /^\s*שבת/.test(document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText || ''), null, { timeout: 15000 });
    await tid('para-3').waitFor({ timeout: 15000 });
    step('reverse direction: משנה שבת פרק א -> בבלי שבת פרק א (perek cut at "הדרן עלך"), opened in the reader');

    // --- Cross-references (shared/linkCategories.js): the sample's untyped Otzaria rows תענית <-> בראשית א:יד / א:כ are books
    // of their own: grouped by category after the commentaries, never commentators -------------------------------------------
    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    await page.goto(BASE + '/', { timeout: 180000 });
    await tid('quick-jump-input').last().waitFor({ timeout: 180000 });
    await tid('quick-jump-input').last().fill('בראשית א יד');
    await page.locator('[data-testid="quick-jump-result"]', { hasText: 'בראשית' }).last().click();
    await tid('para-16').last().waitFor({ timeout: 20000 });
    await page.waitForTimeout(400);
    await tid('para-16').last().click();
    await tid('reference-group').waitFor({ timeout: 10000 });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 7, null, { timeout: 10000 });
    assert.deepStrictEqual(await tid('reference-group-name').allInnerTexts(), ['תענית']);
    assert.strictEqual((await tid('reference-section-title').innerText()).trim(), 'תלמוד (1)');
    const refOrder = await page.evaluate(() => [...document.querySelectorAll('[data-testid="commentary-group"], [data-testid="reference-section"], [data-testid="reference-group"]')].map((e) => e.getAttribute('data-testid')));
    assert.deepStrictEqual(refOrder, [...Array(7).fill('commentary-group'), 'reference-section', 'reference-group'], 'commentaries first, then the תלמוד section');
    const refTitle = (await tid('commentary-title').innerText()).trim();
    assert.ok(/^מפרשים \(7\)/.test(refTitle) && refTitle.includes('קישורים (1)'), refTitle);
    const refCard = tid('reference-group');
    assert.strictEqual(await tid('reference-group-header').getAttribute('aria-expanded'), 'false', 'a cross-reference starts folded');
    assert.strictEqual(await tid('reference-entry').count(), 0);
    assert.strictEqual(await refCard.locator('[data-testid="commentary-pin"]').count(), 0, 'no ⭐ on a cross-reference');
    assert.strictEqual(await refCard.locator('[data-testid="reference-open"]').count(), 0, 'no header button on a cross-reference');
    const refPicker = await pickerTexts();
    assert.strictEqual(refPicker.length, 9, 'הכל + the 7 commentators + the cross-reference');
    assert.strictEqual(refPicker[8], 'תענית · תלמוד', 'a cross-reference is a row AFTER the commentators, tagged with its category');
    await openPicker();
    assert.ok((await rawTid('commentary-picker-others').innerText()).includes('לא מפרשים'));
    await closePicker();
    await tid('reference-group-header').click();
    await tid('reference-entry').first().waitFor();
    assert.ok((await tid('reference-entry').first().innerText()).replace(/[\u0591-\u05C7]/g, '').includes('ויהי מארת'), 'the Mishnah of תענית that reads the verse');
    // Picking it shows just its card (opened); הכל brings the commentators back.
    await pickOnly('תענית');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 0 && document.querySelectorAll('[data-testid="reference-group"]').length === 1, null, { timeout: 5000 });
    await pickAll();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 7, null, { timeout: 5000 });
    await shot('14-reference-section');
    step('cross-references: בראשית א:יד = 7 commentators, then "תלמוד (1)" with a folded תענית card (no ⭐, no dropdown row; title קישורים (1))');

    // Long-press "פתח בספר" opens תענית at the linked line; from there the verses are one בראשית card under תנ"ך, open.
    await openInBook(refCard.locator('[data-testid="reference-entry"]').first());
    await page.waitForFunction(() => /^\s*תענית/.test(document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText || ''), null, { timeout: 15000 });
    await tid('para-791').last().waitFor({ timeout: 15000 });
    await page.waitForTimeout(400);
    await tid('para-791').last().click();
    await page.waitForFunction(() => document.querySelector('[data-testid="reference-group-name"]')?.innerText.trim() === 'בראשית', null, { timeout: 10000 });
    assert.strictEqual(await tid('commentary-group').count(), 0);
    assert.strictEqual((await tid('reference-section-title').innerText()).trim(), 'תנ"ך (1)');
    assert.strictEqual(await tid('reference-group-header').getAttribute('aria-expanded'), 'true', 'only cross-references: they open');
    assert.strictEqual(await tid('reference-entry').count(), 2, 'בראשית א:יד + א:כ');
    assert.ok(/^קישורים \(1\)/.test((await tid('commentary-title').innerText()).trim()), await tid('commentary-title').innerText());
    assert.strictEqual(await tid('commentary-picker-trigger').count(), 0, 'a single card: no dropdown');
    await shot('15-reference-reverse');
    step('reverse: תענית (Mishnah of the maamadot) -> "תנ"ך (1)" with בראשית א:יד + א:כ in one open card, no dropdown');

    // --- Quoting commentary (פרשנות מצטטת): בראשית לט:ז. The sample stores רש"י on לז:ב -> לט:ז as plain `commentary`, like
    // the published cloud library (shared/quotingCommentary.js detects it app-side) --------------------------------------
    await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
    const openVerse = async () => {
      await page.goto(BASE + '/', { timeout: 180000 });
      await tid('quick-jump-input').last().waitFor({ timeout: 180000 });
      await tid('quick-jump-input').last().fill('בראשית לט ז');
      await page.locator('[data-testid="quick-jump-result"]', { hasText: 'בראשית' }).last().click();
      await tid('para-1197').last().waitFor({ timeout: 20000 });
      await page.waitForTimeout(400);
      await tid('para-1197').last().click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 2, null, { timeout: 10000 });
    };
    await openVerse();
    await tid('quoting-group').waitFor({ timeout: 10000 });
    assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['אונקלוס', 'רש"י'], 'direct: אונקלוס (פרק לט, inline (ז)) + רש"י on לט:ז');
    assert.deepStrictEqual(await tid('quoting-group-name').allInnerTexts(), ['רש"י'], 'quoting: רש"י on לז:ב');
    assert.strictEqual((await tid('quoting-section-title').innerText()).trim(), 'פרשנים מצטטים (1)');
    // Shown at once (no reveal button) under a clear divider: a full-width rule between the last direct card and the header.
    assert.strictEqual(await tid('commentary-quoting-show').count(), 0, 'no reveal button');
    assert.strictEqual(await tid('quoting-divider').count(), 1, 'one divider rule');
    const lastDirect = await tid('commentary-group').last().boundingBox();
    const rule = await tid('quoting-divider').boundingBox();
    const sectionTitle = await tid('quoting-section-title').boundingBox();
    const quotingCard = await tid('quoting-group').boundingBox();
    assert.ok(lastDirect.y + lastDirect.height <= rule.y && rule.y + rule.height <= sectionTitle.y && sectionTitle.y < quotingCard.y, 'direct cards -> rule -> פרשנים מצטטים -> quoting card');
    assert.ok(rule.width > lastDirect.width * 0.8 && rule.height >= 1, `a visible full-width rule (${rule.width}x${rule.height})`);
    const ruleBg = await tid('quoting-divider').evaluate((e) => getComputedStyle(e).backgroundColor);
    assert.ok(ruleBg !== 'rgba(0, 0, 0, 0)' && ruleBg !== 'transparent', `themed rule colour (${ruleBg})`);
    assert.deepStrictEqual((await tid('quoting-badge').allInnerTexts()).map((t) => t.trim()), ['פרשנות מצטטת']);
    assert.strictEqual((await tid('quoting-location').innerText()).trim(), 'פרק לז · פסוק ב');
    // Name, "פרשנות מצטטת", "פרק לז · פסוק ב" (+ אונקלוס's "תרגומים"): the same height, one baseline per header.
    assert.strictEqual((await assertOneBaseline(page.locator('[data-testid="quoting-card-header"]'), 'quoting card')).length, 3);
    const onkelosRow = page.locator('[data-testid="commentary-card-header"]').first();
    assert.strictEqual((await assertOneBaseline(onkelosRow, 'אונקלוס + תרגומים')).length, 2);
    // The direct cards do not repeat לט:ז (the verse being read); the quoting card names WHERE it really is (above).
    assert.strictEqual(await tid('commentary-block').count(), 0, 'no repeated location on the direct cards');
    for (const t of await page.locator('[data-testid="commentary-card-header"]').allInnerTexts()) assert.ok(!/פרק|פסוק|[0-9]/.test(t), `direct header without location / count: "${t}"`);
    assert.strictEqual(await tid('quoting-open').count(), 0, 'no header button on a quoting card');
    assert.strictEqual(await tid('commentary-tier').count(), 1, 'only אונקלוס (תרגומים) carries a role badge among the direct cards');
    // Order: direct cards -> the פרשנות מצטטת header -> the quoting card.
    const order = await page.evaluate(() => [...document.querySelectorAll('[data-testid="commentary-group"], [data-testid="quoting-section"], [data-testid="quoting-group"], [data-testid="parallel-section"]')].map((e) => e.getAttribute('data-testid')));
    assert.deepStrictEqual(order, ['commentary-group', 'commentary-group', 'quoting-section', 'quoting-group']);
    const title = (await tid('commentary-title').innerText()).trim();
    assert.ok(/^מפרשים \(2\) · מצטטים \(1\)/.test(title), title);
    // The direct רש"י keeps its own note (rank #2, right after אונקלוס); the quoting one starts OPEN (its text shown at once),
    // folds / unfolds on a tap of its own header, and is never merged into the direct card.
    const directRashi = page.locator('[data-testid="commentary-group"]', { has: page.locator(`[data-testid="commentary-group-name"]:text-is('רש"י')`) });
    assert.ok((await directRashi.innerText()).includes('משנעשה מושל') && !(await directRashi.innerText()).includes('דבתם רעה'), 'direct רש"י = לט:ז only');
    assert.strictEqual(await tid('quoting-group-header').getAttribute('aria-expanded'), 'true', 'quoting starts open');
    await tid('quoting-entry').first().waitFor({ timeout: 5000 });
    assert.ok((await tid('quoting-entry').first().innerText()).includes('דבתם רעה'), 'the quoting card is רש"י on לז:ב, shown without a tap');
    await tid('quoting-group-header').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="quoting-entry"]'), null, { timeout: 5000 });
    assert.strictEqual(await tid('quoting-group-header').getAttribute('aria-expanded'), 'false', 'a tap folds it');
    assert.ok((await directRashi.innerText()).includes('משנעשה מושל'), 'the direct card is unchanged');
    assert.strictEqual(await directRashi.locator('[data-testid="commentary-group-header"]').getAttribute('aria-expanded'), 'true', 'folding the quoting card never toggles the direct one');
    await tid('quoting-group-header').click();
    await tid('quoting-entry').first().waitFor({ timeout: 5000 });
    assert.deepStrictEqual(await pickerTexts(), ['הכל', 'אונקלוס', 'רש"י'], 'one dropdown row per commentator');
    await shot('16-quoting-section');
    step('quoting commentary: אונקלוס + רש"י (לט:ז) direct, then a divider + "פרשנים מצטטים (1)" with רש"י · פרשנות מצטטת · פרק לז · פסוק ב (open by default, separate card); title מפרשים (2) · מצטטים (1)');

    // Filtering to רש"י: the direct card first, the quoting one below under its header, both labelled.
    await pickOnly('רש"י');
    await labelIs('רש"י');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]').length === 1 && document.querySelectorAll('[data-testid="quoting-group"]').length === 1, null, { timeout: 5000 });
    assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['רש"י']);
    assert.deepStrictEqual(await tid('quoting-group-name').allInnerTexts(), ['רש"י']);
    const filtered = await page.evaluate(() => [...document.querySelectorAll('[data-testid="commentary-group"], [data-testid="quoting-section"], [data-testid="quoting-group"]')].map((e) => e.getAttribute('data-testid')));
    assert.deepStrictEqual(filtered, ['commentary-group', 'quoting-section', 'quoting-group']);
    assert.ok((await tid('commentary-list').innerText()).includes('משנעשה מושל') && (await tid('quoting-entry').first().innerText()).includes('דבתם רעה'), 'both open while filtered');
    assert.strictEqual(await tid('commentary-focus-row').count(), 0, 'two cards: no single-card focus mode');
    await shot('17-quoting-filtered');
    await pickAll();
    step('filter to רש"י: direct רש"י first, then "פרשנות מצטטת" with the quoting רש"י (badged), no merge');

    // No show / hide switch any more: the sliders row holds only the name filter + סגור הכל / פתח הכל, and a stale stored
    // `showQuoting: false` (the retired preference) never hides the section.
    await tid('commentary-tools-toggle').click();
    await tid('commentary-toggle-all').waitFor();
    assert.strictEqual(await tid('commentary-quoting-toggle').count(), 0, 'no quoting switch');
    await tid('commentary-tools-toggle').click();
    await page.evaluate(() => localStorage.setItem('kodeshread.commentary', JSON.stringify({ state: { pinned: [], showQuoting: false }, version: 1 })));
    await openVerse();
    await tid('quoting-group').waitFor({ timeout: 5000 });
    assert.strictEqual((await tid('quoting-section-title').innerText()).trim(), 'פרשנים מצטטים (1)', 'shown at once, no reveal tap');
    assert.strictEqual(await tid('quoting-divider').count(), 1);
    assert.strictEqual(await tid('commentary-quoting-show').count(), 0);
    assert.ok(!('showQuoting' in (JSON.parse(await page.evaluate(() => localStorage.getItem('kodeshread.commentary')) || '{"state":{}}').state || {})), 'the old preference is dropped from storage');
    step('quoting commentary is always shown: no switch in the sliders row, a stored "hide" from the old version is ignored + dropped');

    // Bulk button on a fresh drawer where every card is open by default (אונקלוס + רש"י direct, the quoting רש"י too): it reads
    // "סגור הכל" at once, then folds / opens the direct AND the quoting cards together.
    await openVerse();
    await tid('quoting-group').waitFor({ timeout: 5000 });
    assert.deepStrictEqual(await tid('commentary-group-header').evaluateAll((els) => els.map((e) => e.getAttribute('aria-expanded'))), ['true', 'true'], 'every commentary open by default');
    assert.strictEqual(await tid('quoting-group-header').getAttribute('aria-expanded'), 'true', 'the quoting card too');
    await tid('commentary-tools-toggle').click();
    await tid('commentary-toggle-all').waitFor();
    const bulkText = () => tid('commentary-toggle-all').innerText().then((t) => t.trim());
    const bulkIs = (want) => page.waitForFunction((w) => document.querySelector('[data-testid="commentary-toggle-all"]')?.innerText.trim() === w, want, { timeout: 5000 });
    const cardsExpanded = (want) =>
      page.waitForFunction((w) => [...document.querySelectorAll('[data-testid="commentary-group-header"], [data-testid="quoting-group-header"]')].every((e) => e.getAttribute('aria-expanded') === w), want, { timeout: 5000 });
    assert.strictEqual(await bulkText(), 'סגור הכל', 'all commentaries open on arrival -> סגור הכל');
    assert.strictEqual(await tid('commentary-toggle-all').getAttribute('aria-label'), 'סגור את כל המפרשים');
    assert.strictEqual(await tid('commentary-toggle-all').getAttribute('aria-expanded'), 'true');
    await tid('commentary-toggle-all').click();
    await cardsExpanded('false');
    assert.strictEqual(await tid('commentary-entry').count(), 0, 'every card folded');
    await bulkIs('פתח הכל');
    assert.strictEqual(await tid('commentary-toggle-all').getAttribute('aria-label'), 'פתח את כל המפרשים');
    assert.strictEqual(await tid('commentary-toggle-all').getAttribute('aria-expanded'), 'false');
    await tid('commentary-toggle-all').click();
    await cardsExpanded('true');
    await tid('quoting-entry').first().waitFor({ timeout: 5000 });
    await bulkIs('סגור הכל');
    await tid('commentary-tools-toggle').click();
    step('bulk toggle: drawer opens with every commentary open -> "סגור הכל"; tap = all folded -> "פתח הכל"; tap = all open -> "סגור הכל"');

    // --- "פתח בספר" -> Back returns to the source tab (the "↩" pill = Android system Back: readerReturnStore) ------------
    {
      const active = () => page.evaluate(() => {
        const st = JSON.parse(localStorage.getItem('kodeshread.tabs')).state;
        const t = st.tabs.find((x) => x.tabId === st.activeTabId);
        return { tabId: t.tabId, title: t.bookTitle };
      });
      const source = await active();
      assert.strictEqual(source.title, 'בראשית');
      assert.strictEqual(await page.locator('[data-testid="reader-return"]').count(), 0, 'no return step before פתח בספר');
      const rashi = page.locator('[data-testid="commentary-group"]', { has: page.locator(`[data-testid="commentary-group-name"]:text-is('רש"י')`) });
      // A long-press on רש"י's paragraph -> "פתח בספר" (the toolbar's first action) opens exactly that paragraph.
      await longPress(rashi.locator('[data-testid^="commentary-entry"]').first());
      await rawTid('para-toolbar').waitFor();
      assert.strictEqual(await page.locator('[data-testid^="tab-"]').count() >= 1, true);
      assert.ok(/^\s*בראשית/.test(await page.locator('[data-testid^="tab-"][aria-selected="true"]').innerText()), 'a long-press alone never navigates');
      await rawTid('copy-open-in-book').click();
      await page.waitForFunction(() => /^\s*רש"י על בראשית/.test(document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText || ''), null, { timeout: 15000 });
      await tid('reader-return').waitFor({ timeout: 5000 });
      assert.ok((await tid('reader-return').innerText()).includes('בראשית'), await tid('reader-return').innerText());
      assert.notStrictEqual((await active()).tabId, source.tabId, 'פתח בספר switched to another tab');
      await shot('18-open-in-book-return');
      await tid('reader-return').click();
      await page.waitForFunction((id) => JSON.parse(localStorage.getItem('kodeshread.tabs')).state.activeTabId === id, source.tabId, { timeout: 10000 });
      await page.waitForFunction(() => /^\s*בראשית/.test(document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText || ''), null, { timeout: 10000 });
      await tid('para-1197').waitFor({ timeout: 15000 });
      const box = await tid('para-1197').boundingBox();
      const list = await tid('reader-list').boundingBox();
      assert.ok(box && box.y + box.height > list.y && box.y < list.y + list.height, 'back on בראשית לט:ז, on screen');
      await page.waitForFunction(() => !document.querySelector('[data-testid="reader-return"]'), null, { timeout: 5000 });
      assert.ok(/\/reader/.test(new URL(page.url()).pathname), 'still in the Reader (Back did not leave it)');
      step('long-press "פתח בספר" (רש"י) -> another tab + "↩ בראשית"; Back returns to the בראשית tab at לט:ז, then the return stack is empty');
    }

    // --- Several notes of ONE commentator on the segment (רש"י on שבת ב. paragraph 3 = שורה ג: "העני עומד בחוץ" + "חייב"):
    // the long-press "פתח בספר" opens the note that was pressed, not the first one --------------------------------------
    {
      await page.evaluate(() => localStorage.removeItem('kodeshread.commentary'));
      await page.goto(BASE + '/', { timeout: 180000 });
      await tid('quick-jump-input').last().waitFor({ timeout: 180000 });
      await tid('quick-jump-input').last().fill('שבת ב.');
      await tid('quick-jump-result').first().click();
      await tid('para-5').waitFor({ timeout: 20000 });
      await page.waitForTimeout(400);
      await tid('para-5').click();
      const rashi = page.locator('[data-testid="commentary-group"]', { has: page.locator(`[data-testid="commentary-group-name"]:text-is('רש"י')`) });
      await rashi.waitFor({ timeout: 10000 });
      const notes = rashi.locator('[data-testid^="commentary-entry"]');
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group"]')[0]?.querySelectorAll('[data-testid^="commentary-entry"]').length === 2, null, { timeout: 10000 });
      const plainText = (t) => t.replace(/[\u0591-\u05C7]/g, '').replace(/\s+/g, ' ').trim();
      const second = plainText(await notes.nth(1).innerText());
      assert.ok(second.includes('חייב') && !second.includes('העני עומד בחוץ'), second);
      assert.ok(!/[0-9]/.test(await rashi.locator('[data-testid="commentary-card-header"]').innerText()), 'two notes, still no count badge');
      // A tap on the note neither opens the toolbar nor navigates.
      await notes.nth(1).click();
      await page.waitForTimeout(400);
      assert.strictEqual(await rawTid('para-toolbar').count(), 0, 'a tap does not open the toolbar');
      await openInBook(notes.nth(1));
      await page.waitForFunction(() => /רש"י על שבת/.test(document.querySelector('[data-testid^="tab-"][aria-selected="true"]')?.innerText || ''), null, { timeout: 15000 });
      const target = await page.evaluate(() => {
        const st = JSON.parse(localStorage.getItem('kodeshread.tabs')).state;
        return st.tabs.find((x) => x.tabId === st.activeTabId).currentLineIndex;
      });
      await tid(`para-${target}`).waitFor({ timeout: 15000 });
      const landed = plainText(await tid(`para-${target}`).innerText());
      assert.ok(landed.includes('חייב') && !landed.includes('העני עומד בחוץ'), `opened the pressed note (line ${target}: ${landed.slice(0, 60)})`);
      await tid('reader-return').waitFor({ timeout: 5000 });
      step(`one commentator, two notes: long-press the 2nd -> "פתח בספר" opens exactly it (line ${target}); "↩" offered`);
    }

    // The Tur (real Otzaria excerpt): the drawer of a one-paragraph siman names the siman ("סימן א"), never the part
    // ("אורח חיים", the old "parent of the verse" rule) nor a "סעיף א"; בית יוסף's siman-level notes are there.
    {
      await page.goto(BASE + '/', { timeout: 180000 });
      await tid('quick-jump-input').last().waitFor({ timeout: 180000 });
      await tid('quick-jump-input').last().fill('טור או"ח א');
      await page.locator('[data-testid="quick-jump-result"]', { hasText: 'טור' }).first().click();
      await page.waitForURL(/\/reader/);
      await tid('para-8').waitFor({ timeout: 20000 });
      assert.strictEqual(await page.locator('[data-testid="para-8"] [data-testid="verse-num-8"]').count(), 0, 'no margin "א"');
      await tid('para-8').click();
      await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="commentary-group-name"]')].some((e) => e.innerText.includes('בית יוסף')), null, { timeout: 20000 });
      const title = (await tid('commentary-title').innerText()).trim();
      assert.ok(/·\s*סימן א$/.test(title) && !/אורח חיים|סעיף/.test(title), `drawer title: ${title}`);
      const card = await tid('commentary-group').first().innerText();
      assert.ok(card.includes('יהודה בן תימא') && !/סעיף א(?! )/.test(card.replace(/סעיף קטן/g, '')), `בית יוסף card: ${card.slice(0, 120)}`);
      step(`Tur: the drawer of או"ח סימן א is titled "${title}" (no part, no "סעיף א"), בית יוסף on the siman`);
    }

    {
      // Rapid taps across paragraphs (no waits in between): every tap is answered (the selection follows at once) and the
      // drawer settles on the LAST tapped paragraph - no stale load of an earlier tap overwrites it, no page error.
      const before = errors.length;
      await page.evaluate(() => localStorage.clear()); // no commentator selection / folded cards from earlier steps
      await page.goto(BASE + '/', { timeout: 180000 });
      await tid('quick-jump-input').waitFor({ timeout: 180000 });
      await tid('quick-jump-input').fill('שבת ב.');
      await tid('quick-jump-result').first().click();
      await tid('para-3').waitFor({ timeout: 20000 });
      const order = ['para-4', 'para-3', 'para-4', 'para-3', 'para-4', 'para-3'];
      for (const id of order) await tid(id).click({ delay: 0 });
      await page.waitForFunction(() => document.querySelector('[data-testid="para-3"]')?.getAttribute('aria-selected') === 'true', null, { timeout: 5000 });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="commentary-group-name"]').length === 2, null, { timeout: 10000 });
      assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['רש"י', 'תוספות'], 'the last tapped paragraph (1) is shown');
      await page.waitForTimeout(600);
      assert.deepStrictEqual(await tid('commentary-group-name').allInnerTexts(), ['רש"י', 'תוספות'], 'no late load of paragraph 2 replaced it');
      assert.strictEqual(await tid('commentary-loading').count(), 0, 'settled');
      assert.deepStrictEqual(errors.slice(before), [], 'rapid taps: no page error');
      step('rapid paragraph taps: selection follows every tap, the drawer settles on the last one, no stale overwrite');
    }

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
