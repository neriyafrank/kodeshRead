/**
 * The library session: ONE foreground-service lifetime (Android, modules/streaming-download LibrarySession) around a
 * whole cloud library flow — download, the post-download finalization (parts -> SHA-256 -> unzip -> PRAGMA
 * quick_check) and the install / swap — plus its notification texts and the background -> foreground install handoff.
 * Pure JS, no React Native imports: self-tested in scripts/selftest.js (`finalize session:` checks); the app wrapper is
 * src/services/librarySession.ts.
 *
 * Why: Android 12+ refuses to START a foreground service from the background, and the stream's own service used to stop
 * with its last byte. Everything after it (the database check, the install, the extended package's stream) then ran
 * with no foreground service: the process became cached, the app freezer suspended the JS thread and finalization
 * stalled until the user reopened the app. The session is begun while the user is in the app and held to the end.
 *
 * Stages (in order; any stage may go straight to a terminal one):
 *   downloading -> assembling -> verifying -> extracting -> validating -> installing -> completed
 *                                                          (waiting_for_app: staged + validated, the install waits for
 *                                                           the app to be in the foreground: no session service)
 *   terminal: completed | failed | cancelled | paused
 */
'use strict';

const STAGES = Object.freeze({
  IDLE: 'idle',
  DOWNLOADING: 'downloading',
  ASSEMBLING: 'assembling',
  VERIFYING: 'verifying',
  EXTRACTING: 'extracting',
  VALIDATING: 'validating',
  INSTALLING: 'installing',
  WAITING: 'waiting_for_app',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  PAUSED: 'paused',
});

const TERMINAL = new Set([STAGES.COMPLETED, STAGES.FAILED, STAGES.CANCELLED, STAGES.PAUSED]);
const ORDER = [STAGES.IDLE, STAGES.DOWNLOADING, STAGES.ASSEMBLING, STAGES.VERIFYING, STAGES.EXTRACTING, STAGES.VALIDATING, STAGES.WAITING, STAGES.INSTALLING];

/** Hebrew titles of the ongoing notification + the job card (the Kotlin side uses the same words: StreamingNotificationText). */
const LABELS = Object.freeze({
  idle: 'מכינה את הספרייה…',
  downloading: 'מוריד ספרייה…',
  assembling: 'מחברת את חלקי הספרייה…',
  verifying: 'מאמתת את תקינות הקובץ…',
  extracting: 'פורסת את הספרייה…',
  validating: 'בודקת את תקינות מסד הנתונים…',
  installing: 'מתקינה את הספרייה…',
  waiting_for_app: 'הספרייה מוכנה להתקנה',
});

/** Texts of the outcome notification (posted after the ongoing one is gone; tap = open the app). */
const OUTCOME = Object.freeze({
  successTitle: 'הספרייה הותקנה ומוכנה לשימוש',
  failureTitle: 'התקנת הספרייה נכשלה',
  body: Object.freeze({
    core: 'ספריית היסוד מוכנה ללימוד גם בלי אינטרנט.',
    full: 'הספרייה המלאה מוכנה ללימוד גם בלי אינטרנט.',
    any: 'הספרייה מוכנה ללימוד גם בלי אינטרנט.',
  }),
  failureBody: 'הספרייה הקודמת נשמרה. אפשר לנסות שוב ממסך ניהול הספרייה.',
  waitingText: 'פתחו את האפליקציה כדי להשלים את ההתקנה (שניות ספורות)',
});

const isStage = (s) => Object.values(STAGES).includes(s);
const isTerminal = (s) => TERMINAL.has(s);

function initialSession() {
  return { id: 0, stage: STAGES.IDLE, fraction: null, detail: null, kind: null, outcome: null, message: null, tier: null };
}

/**
 * Pure reducer. Actions carry the session `id` (monotonic, from `begin`): actions of another (older) session, and any
 * stage update after a terminal stage, are ignored, so a late native progress tick never revives a finished session.
 *   { type: 'begin', id, kind?, tier? }
 *   { type: 'stage', id, stage, fraction?, detail?, kind? }
 *   { type: 'end', id, outcome: 'success' | 'failure' | 'cancelled' | 'paused', message? }
 */
function sessionReducer(state, action) {
  const s = state || initialSession();
  const a = action || {};
  if (a.type === 'begin') {
    if (!(a.id > s.id)) return s;
    return { ...initialSession(), id: a.id, stage: STAGES.DOWNLOADING, kind: a.kind || null, tier: a.tier || null };
  }
  if (a.id !== s.id || s.id === 0) return s;
  if (isTerminal(s.stage)) return s;
  if (a.type === 'stage') {
    if (!isStage(a.stage) || isTerminal(a.stage) || a.stage === STAGES.IDLE) return s;
    const f = a.fraction == null || !Number.isFinite(Number(a.fraction)) ? null : Math.max(0, Math.min(1, Number(a.fraction)));
    // Within one stage the bar never moves backwards; a new stage starts its own bar.
    const fraction = a.stage === s.stage && f != null && s.fraction != null ? Math.max(s.fraction, f) : f;
    return { ...s, stage: a.stage, fraction, detail: a.detail == null ? null : String(a.detail), kind: a.kind || s.kind };
  }
  if (a.type === 'end') {
    const stage = a.outcome === 'success' ? STAGES.COMPLETED : a.outcome === 'cancelled' ? STAGES.CANCELLED : a.outcome === 'paused' ? STAGES.PAUSED : STAGES.FAILED;
    return { ...s, stage, fraction: stage === STAGES.COMPLETED ? 1 : s.fraction, outcome: a.outcome || 'failure', message: a.message == null ? null : String(a.message) };
  }
  return s;
}

/** Ordinal of a stage in the pipeline (tests: a flow only moves forward). -1 for terminal / unknown stages. */
const stageRank = (stage) => ORDER.indexOf(stage);

/**
 * The ongoing notification of a non-terminal session: { title, text, percent (-1 = indeterminate), cancellable }.
 * null for a terminal one (the service stops; the outcome notification replaces it).
 */
function ongoingNotification(state) {
  const s = state || initialSession();
  if (isTerminal(s.stage)) return null;
  const pct = s.fraction == null ? -1 : Math.floor(s.fraction * 100);
  const label = LABELS[s.stage] || LABELS.idle;
  const withPct = pct >= 0 && (s.stage === STAGES.DOWNLOADING || s.stage === STAGES.ASSEMBLING || s.stage === STAGES.EXTRACTING) ? `${label.replace(/…$/, '')}… ${pct}%` : label;
  const text = s.stage === STAGES.WAITING ? OUTCOME.waitingText : s.detail || '';
  // The JS steps cannot be stopped from the notification (the install is atomic; a stream offers its own ביטול).
  return { title: withPct, text: String(text).slice(0, 160), percent: s.stage === STAGES.VALIDATING || s.stage === STAGES.INSTALLING || s.stage === STAGES.WAITING ? -1 : pct, cancellable: false };
}

/** The outcome notification of a finished session ({ title, body }), or null (cancelled / paused: the user did it). */
function outcomeNotification(outcome, o) {
  const opts = o || {};
  if (outcome === 'success') return { outcome: 'success', title: OUTCOME.successTitle, body: OUTCOME.body[opts.tier] || OUTCOME.body.any };
  if (outcome === 'failure') {
    const why = opts.message ? String(opts.message).trim() : '';
    return { outcome: 'failure', title: OUTCOME.failureTitle, body: (why ? `${why} · ${OUTCOME.failureBody}` : OUTCOME.failureBody).slice(0, 240) };
  }
  return null;
}

/** How a job result ends the session: success / paused / cancelled / failure. */
function outcomeOfResult(r) {
  if (!r) return 'failure';
  if (r.paused) return 'paused';
  if (r.ok) return 'success';
  return r.cancelled ? 'cancelled' : 'failure';
}

/**
 * May the staged database be swapped in NOW? Yes while the session's foreground service holds the process (the JS
 * thread keeps running with the screen off) or the app is in the foreground. Otherwise ('wait') the flow holds at the
 * staged + validated state (recorded in cloud-download.json, see stagedRecord) and installs the moment the app is
 * active again — or on the next launch if the process dies meanwhile — instead of running a swap that the app freezer
 * could suspend half-way.
 */
function installDecision(o) {
  const c = o || {};
  if (c.sessionActive) return 'install';
  if (c.appState === 'active' || c.appState == null) return 'install';
  return 'wait';
}

/** Kotlin progress phase -> stage. A local (finalize) job unpacks; an HTTP stream downloads and unpacks on the fly. */
function stageOfNativePhase(phase, local) {
  switch (phase) {
    case 'verifying':
      return STAGES.VERIFYING;
    case 'validating':
      return STAGES.VALIDATING;
    case 'completed':
      return local ? STAGES.VALIDATING : STAGES.VERIFYING;
    default:
      return local ? STAGES.EXTRACTING : STAGES.DOWNLOADING;
  }
}

/**
 * The persisted "staged + validated" record of a package (cloud-download.json `staged[kind]`): the database is in its
 * staging file and passed every check; only the install is left. Matched by release (whole-zip SHA-256), version and
 * the exact database size, so a different release or a truncated file is never installed.
 */
function stagedRecord(pkg, version, sizeBytes, nativeValidated) {
  return { release: pkg.fullZipSha256, version: String(version), bytes: Number(sizeBytes) || 0, validated: true, native: !!nativeValidated, at: new Date().toISOString() };
}

function isStagedReady(rec, pkg, version, sizeOnDisk) {
  if (!rec || typeof rec !== 'object' || rec.validated !== true) return false;
  if (rec.release !== pkg.fullZipSha256 || rec.version !== String(version)) return false;
  const want = Number(pkg.uncompressedDbBytes) || 0;
  const size = Number(sizeOnDisk);
  if (!Number.isFinite(size) || size <= 0 || size !== Number(rec.bytes)) return false;
  return !want || size === want;
}

/** A saved flow with a staged package resumes on launch whatever its transfer state says (only the install is left). */
function hasStagedPackage(saved) {
  const st = saved && saved.staged;
  return !!st && typeof st === 'object' && Object.values(st).some((r) => r && r.validated === true);
}

module.exports = {
  STAGES,
  LABELS,
  OUTCOME,
  initialSession,
  sessionReducer,
  stageRank,
  isTerminal,
  ongoingNotification,
  outcomeNotification,
  outcomeOfResult,
  installDecision,
  stageOfNativePhase,
  stagedRecord,
  isStagedReady,
  hasStagedPackage,
};
