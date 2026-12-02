/**
 * App side of the library session (shared/finalizeSession.js; native: modules/streaming-download LibrarySession +
 * StreamingDownloadService): ONE Android foreground service (dataSync, WakeLock, ongoing notification) held from the
 * download tap to the installed library, so the post-download finalization (SHA-256, unzip, quick_check) and the
 * install / swap keep running with the app in the background or the screen off.
 *
 *   withLibrarySession(kind, fn, outcomeOf)  begins the session (asks for POST_NOTIFICATIONS first on Android 13+;
 *                                            a refusal only hides the notification), runs the flow, ends the session
 *                                            in `finally` with its outcome: "הספרייה הותקנה ומוכנה לשימוש" /
 *                                            "התקנת הספרייה נכשלה" / nothing (cancelled, paused)
 *   setSessionStage(stage, fraction, detail) the ongoing notification for a JS-driven stage ("מתקין את הספרייה…");
 *                                            native jobs update it themselves while they run
 *   sessionHoldsProcess()                    the session's service really holds the foreground right now
 *   waitForInstallWindow()                   resolves when the swap may run (session active or app in the
 *                                            foreground); otherwise shows "הספרייה מוכנה להתקנה" and waits for
 *                                            AppState 'active' (shared/finalizeSession.js installDecision)
 *
 * Every call is a safe no-op where the native module does not exist (web preview, iOS, Expo Go): the flow then runs
 * exactly as before (the job service of jobService.ts covers the JS steps while the app is in the foreground).
 */
import { AppState, PermissionsAndroid, Platform, type AppStateStatus } from 'react-native';

import { initialSession, installDecision, ongoingNotification, outcomeNotification, sessionReducer, STAGES, type SessionState, type Stage } from '../../shared/finalizeSession';
import { streamingNative } from './streamingDownload';

let state: SessionState = initialSession();
let nativeGen = 0;
let nextId = 0;
let lastPush = 0;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
/** Android rate-limits notification updates; native jobs update at most once a second too. */
const PUSH_MS = 1000;

/** The current session (tests / diagnostics). */
export const currentSession = (): SessionState => state;

/** True when this build can hold a library session (Android with modules/streaming-download). */
export function hasLibrarySessions(): boolean {
  const n = streamingNative();
  return !!n && typeof n.beginSession === 'function';
}

/** The session's foreground service holds the process now (false: none, refused from the background, timed out). */
export function sessionHoldsProcess(): boolean {
  const n = streamingNative();
  if (!n || !n.isSessionActive || !state.id || state.stage === STAGES.IDLE) return false;
  try {
    return !!n.isSessionActive();
  } catch {
    return false;
  }
}

let askedNotifications = false;
/** Android 13+: POST_NOTIFICATIONS, asked once per app run before a library flow. Never throws, never required. */
export async function ensureNotificationPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  if (Number(Platform.Version) < 33) return true;
  try {
    const perm = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
    if (await PermissionsAndroid.check(perm)) return true;
    if (askedNotifications) return false;
    askedNotifications = true;
    return (await PermissionsAndroid.request(perm)) === PermissionsAndroid.RESULTS.GRANTED;
  } catch (e) {
    console.warn('notification permission request failed (the library flow runs without a notification)', e);
    return false;
  }
}

function push(force = false) {
  const n = streamingNative();
  if (!n?.updateSession || !nativeGen) return;
  const wait = PUSH_MS - (Date.now() - lastPush);
  if (!force && wait > 0) {
    if (!pushTimer) pushTimer = setTimeout(() => ((pushTimer = null), push(true)), wait);
    return;
  }
  const note = ongoingNotification(state);
  if (!note) return;
  lastPush = Date.now();
  n.updateSession(note.title, note.text, note.percent, note.cancellable).catch((e: unknown) => console.warn('session notification update failed', e));
}

/** A JS-driven stage of the flow (also called with the native stage while a job runs, to keep the model in sync). */
export function setSessionStage(stage: Stage, fraction: number | null = null, detail: string | null = null, opts: { notify?: boolean; force?: boolean } = {}): void {
  const prev = state.stage;
  state = sessionReducer(state, { type: 'stage', id: state.id, stage, fraction, detail });
  // Native jobs post their own notification while they run (notify: false); a stage change is pushed at once.
  // `force`: always reaches the native service now (it is also the ack that cancels the frozen-JS watchdog after a native job).
  if (opts.notify !== false) push(opts.force === true || state.stage !== prev);
}

async function begin(kind: string, tier: string | null): Promise<void> {
  state = sessionReducer(state, { type: 'begin', id: ++nextId, kind, tier });
  const n = streamingNative();
  if (!n?.beginSession) return;
  await ensureNotificationPermission();
  const note = ongoingNotification(state);
  try {
    nativeGen = Number(await n.beginSession(note?.title ?? 'מוריד ספרייה…', note?.text ?? '')) || 0;
  } catch (e) {
    console.warn('library session unavailable (the flow continues without it)', e);
    nativeGen = 0;
  }
}

async function end(outcome: 'success' | 'failure' | 'cancelled' | 'paused', message: string | null, tier: string | null): Promise<void> {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = null;
  state = sessionReducer(state, { type: 'end', id: state.id, outcome, message });
  const n = streamingNative();
  const gen = nativeGen;
  nativeGen = 0;
  if (!n?.endSession) return;
  const note = outcomeNotification(outcome, { tier, message });
  try {
    // Always called (also with gen 0: a service that started anyway is stopped), so no notification is left behind.
    await n.endSession(gen, note?.outcome ?? '', note?.title ?? '', note?.body ?? '');
  } catch (e) {
    console.warn('library session end failed', e);
  }
}

/**
 * Runs a library flow inside a session. `outcomeOf(result)` / `errorOutcome(thrown)` decide the outcome notification;
 * the session ends in `finally` on success, failure, cancellation and pause alike (the native side then always stops
 * its foreground service: never a stuck notification).
 */
export async function withLibrarySession<T>(
  kind: 'cloud' | 'release',
  tier: 'core' | 'full' | null,
  fn: () => Promise<T>,
  outcomeOf: (r: T) => { outcome: 'success' | 'failure' | 'cancelled' | 'paused'; message?: string | null },
  errorOutcome: (e: unknown) => 'failure' | 'cancelled' | 'paused' = () => 'failure',
): Promise<T> {
  if (!hasLibrarySessions()) return fn();
  await begin(kind, tier);
  let outcome: 'success' | 'failure' | 'cancelled' | 'paused' = 'failure';
  let message: string | null = null;
  try {
    const r = await fn();
    const o = outcomeOf(r);
    outcome = o.outcome;
    message = o.message ?? null;
    return r;
  } catch (e) {
    outcome = errorOutcome(e);
    message = e instanceof Error ? e.message : String(e);
    throw e;
  } finally {
    await end(outcome, message, tier);
  }
}

/**
 * The install handoff: resolves when the staged database may be swapped in. While the session's service holds the
 * process (or the app is in the foreground) that is at once; otherwise the notification says "הספרייה מוכנה להתקנה"
 * and the flow waits for the app to become active (the staged + validated record in cloud-download.json lets the next
 * launch finish it if the process dies meanwhile). `isCancelled` ends the wait early.
 */
export function waitForInstallWindow(isCancelled: () => boolean = () => false): Promise<void> {
  const decide = () => installDecision({ sessionActive: sessionHoldsProcess(), appState: (AppState.currentState ?? 'active') as AppStateStatus });
  if (decide() === 'install') return Promise.resolve();
  setSessionStage(STAGES.WAITING);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const done = () => {
      sub.remove();
      if (timer) clearInterval(timer);
      resolve();
    };
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') done();
    });
    // A cancellation, or the service coming back, also ends the wait.
    timer = setInterval(() => {
      if (isCancelled() || decide() === 'install') done();
    }, 1000);
  });
}
