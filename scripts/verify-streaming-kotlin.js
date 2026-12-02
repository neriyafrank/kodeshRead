#!/usr/bin/env node
/**
 * Compiles and runs the Kotlin streaming downloader (modules/streaming-download) on the JVM against a local HTTP
 * server, through the same scenarios the JS reference (shared/streamingDownload.js streamToFile) passes in
 * `npm test`. A developer / CI check for changes to the Kotlin code; no Android SDK or device needed.
 *
 *   node scripts/verify-streaming-kotlin.js --kotlinc=/path/to/kotlinc/bin/kotlinc --json-jar=/path/to/json.jar
 *
 * (KOTLINC / JSON_JAR environment variables work too; the Kotlin compiler zip is on JetBrains' GitHub releases, the
 * org.json jar on Maven Central: org.json:json.)
 *
 * Two compilations:
 *   1. the core classes (StreamSpec, StreamErrors, SourceInputStream, ZipEntryInputStream, StreamingDownloader) +
 *      jvm-test/Harness.kt -> run every scenario, compare the output files byte for byte
 *   2. StreamingDownloadModule.kt against minimal stubs of the Expo Modules DSL / android.* APIs it uses: a syntax and
 *      type check of the bridge (the real API is checked by `expo prebuild` + Gradle in build-android-apk.yml)
 */
/* global Buffer, __dirname */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { zipSync, Zip, ZipDeflate } = require('fflate');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'modules/streaming-download/android/src/main/java/expo/modules/streamingdownload');
const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=');
const KOTLINC = arg('kotlinc') || process.env.KOTLINC || 'kotlinc';
const JSON_JAR = arg('json-jar') || process.env.JSON_JAR;

if (!JSON_JAR || !fs.existsSync(JSON_JAR)) {
  console.error('verify-streaming-kotlin: pass --json-jar=<org.json jar> (Maven Central org.json:json) and --kotlinc=<kotlinc>');
  process.exit(2);
}

const STUBS = `
package android.content
abstract class Context { abstract fun getSystemService(name: String): Any?
  open fun checkSelfPermission(p: String): Int = 0
  open val applicationContext: Context get() = this
  open val packageName: String get() = "app"
  open val packageManager: android.content.pm.PackageManager get() = throw IllegalStateException()
  fun startForegroundService(i: Intent): Any? = null
  fun startService(i: Intent): Any? = null
  companion object { const val CONNECTIVITY_SERVICE = "connectivity"; const val NOTIFICATION_SERVICE = "notification"; const val POWER_SERVICE = "power" } }
class Intent(c: Context? = null, cls: Class<*>? = null) { var flags: Int = 0
  fun setAction(a: String): Intent = this; val action: String? = null
  fun putExtra(k: String, v: String): Intent = this; fun getStringExtra(k: String): String? = null
  companion object { const val FLAG_ACTIVITY_NEW_TASK = 1; const val FLAG_ACTIVITY_RESET_TASK_IF_NEEDED = 2 } }
---
package android.net
class Network
class NetworkCapabilities { fun hasCapability(c: Int): Boolean = true
  companion object { const val NET_CAPABILITY_INTERNET = 12 } }
abstract class ConnectivityManager { abstract val activeNetwork: Network?
  abstract fun getNetworkCapabilities(n: Network?): NetworkCapabilities? }
---
package android.util
object Log { @JvmStatic fun w(tag: String, msg: String, t: Throwable?): Int = 0; @JvmStatic fun w(tag: String, msg: String): Int = 0; @JvmStatic fun i(tag: String, msg: String): Int = 0 }
---
package android.os
interface IBinder
object Build { object VERSION { @JvmField val SDK_INT: Int = 34 }
  object VERSION_CODES { const val O = 26; const val Q = 29; const val S = 31; const val TIRAMISU = 33 } }
object SystemClock { @JvmStatic fun elapsedRealtime(): Long = 0L }
class Looper { companion object { @JvmStatic fun getMainLooper(): Looper = Looper() } }
class Handler(l: Looper) { fun post(r: Runnable): Boolean { r.run(); return true }
  fun postDelayed(r: Runnable, ms: Long): Boolean = true; fun removeCallbacks(r: Runnable) {} }
class PowerManager { companion object { const val PARTIAL_WAKE_LOCK = 1 }
  fun newWakeLock(level: Int, tag: String): WakeLock = WakeLock()
  class WakeLock { val isHeld: Boolean = false; fun setReferenceCounted(b: Boolean) {}; fun acquire(ms: Long) {}; fun release() {} } }
---
package android.content.pm
object ServiceInfo { const val FOREGROUND_SERVICE_TYPE_DATA_SYNC = 1 }
abstract class PackageManager { abstract fun getLaunchIntentForPackage(p: String): android.content.Intent?
  companion object { const val PERMISSION_GRANTED = 0 } }
---
package android.database
interface Cursor { fun moveToNext(): Boolean; fun getString(i: Int): String?; fun close() }
---
package android.database.sqlite
class SQLiteDatabase { companion object { const val OPEN_READONLY = 1; const val NO_LOCALIZED_COLLATORS = 16
  @JvmStatic fun openDatabase(path: String, f: Any?, flags: Int): SQLiteDatabase = SQLiteDatabase() }
  fun rawQuery(sql: String, args: Array<String>?): android.database.Cursor = throw IllegalStateException(); fun close() {} }
---
package android
object R { object drawable { const val stat_sys_download = 1; const val ic_menu_close_clear_cancel = 2; const val stat_sys_download_done = 3; const val stat_notify_error = 4 } }
object Manifest { object permission { const val POST_NOTIFICATIONS = "android.permission.POST_NOTIFICATIONS" } }
---
package android.app
import android.content.Context
import android.content.Intent
abstract class Service : Context() {
  abstract fun onBind(intent: Intent?): android.os.IBinder?
  open fun onCreate() {}
  open fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = 0
  open fun onTimeout(startId: Int, fgsType: Int) {}
  open fun onDestroy() {}
  fun startForeground(id: Int, n: Notification) {}
  fun startForeground(id: Int, n: Notification, type: Int) {}
  fun stopForeground(flags: Int) {}
  fun stopSelf() {}
  override fun getSystemService(name: String): Any? = null
  companion object { const val START_NOT_STICKY = 2; const val STOP_FOREGROUND_REMOVE = 1 } }
class Notification { companion object { const val PRIORITY_LOW = -1; const val PRIORITY_HIGH = 1; const val DEFAULT_ALL = -1; const val CATEGORY_PROGRESS = "progress"; const val CATEGORY_STATUS = "status"; const val FOREGROUND_SERVICE_IMMEDIATE = 1 }
  open class Style
  class BigTextStyle : Style() { fun bigText(s: CharSequence) = this }
  class Builder(c: Context, ch: String = "") {
    fun setDefaults(d: Int) = this; fun setStyle(s: Style) = this; fun setAutoCancel(b: Boolean) = this
    fun setPriority(p: Int) = this; fun setSmallIcon(i: Int) = this; fun setContentTitle(s: CharSequence) = this
    fun setContentText(s: CharSequence) = this; fun setOngoing(b: Boolean) = this; fun setOnlyAlertOnce(b: Boolean) = this
    fun setShowWhen(b: Boolean) = this; fun setCategory(c: String) = this; fun setProgress(m: Int, p: Int, i: Boolean) = this
    fun setForegroundServiceBehavior(b: Int) = this; fun setContentIntent(p: PendingIntent) = this
    fun addAction(icon: Int, title: CharSequence, p: PendingIntent) = this; fun build(): Notification = Notification() } }
class NotificationChannel(id: String, name: CharSequence, importance: Int) { var description: String? = null
  fun setShowBadge(b: Boolean) {}; fun enableVibration(b: Boolean) {}; fun setSound(u: Any?, a: Any?) {} }
abstract class NotificationManager { companion object { const val IMPORTANCE_LOW = 2; const val IMPORTANCE_HIGH = 4 }
  abstract fun cancel(id: Int)
  abstract fun getNotificationChannel(id: String): NotificationChannel?
  abstract fun createNotificationChannel(c: NotificationChannel)
  abstract fun notify(id: Int, n: Notification) }
class PendingIntent { companion object { const val FLAG_UPDATE_CURRENT = 1; const val FLAG_IMMUTABLE = 2
  @JvmStatic fun getActivity(c: Context, r: Int, i: Intent, f: Int): PendingIntent = PendingIntent()
  @JvmStatic fun getService(c: Context, r: Int, i: Intent, f: Int): PendingIntent = PendingIntent() } }
---
package expo.modules.kotlin
interface Promise { fun resolve(value: Any?); fun reject(code: String?, message: String?, cause: Throwable?) }
class ReactContextStub { val applicationContext: android.content.Context? = null }
class AppContext { val reactContext: ReactContextStub? = null }
---
package expo.modules.kotlin.modules
import expo.modules.kotlin.AppContext
class ModuleDefinitionData
abstract class Module { val appContext: AppContext = AppContext()
  abstract fun definition(): ModuleDefinitionData
  fun sendEvent(name: String, body: Map<String, Any?>) {} }
class ModuleDefinitionBuilder {
  fun Name(name: String) {}
  fun Events(vararg events: String) {}
  inline fun <reified R, reified P0> AsyncFunction(name: String, crossinline body: (p0: P0) -> R) {}
  inline fun <reified R, reified P0, reified P1> AsyncFunction(name: String, crossinline body: (p0: P0, p1: P1) -> R) {}
  inline fun <reified R, reified P0, reified P1, reified P2, reified P3> AsyncFunction(name: String, crossinline body: (p0: P0, p1: P1, p2: P2, p3: P3) -> R) {}
  @JvmName("FunctionWithoutArgs") inline fun Function(name: String, crossinline body: () -> Any?) {}
  inline fun <reified R, reified P0> Function(name: String, crossinline body: (p0: P0) -> R) {}
  inline fun OnDestroy(crossinline body: () -> Unit) {}
}
@Suppress("FunctionName")
inline fun Module.ModuleDefinition(block: ModuleDefinitionBuilder.() -> Unit): ModuleDefinitionData { ModuleDefinitionBuilder().block(); return ModuleDefinitionData() }
`;

function kotlinc(args, label) {
  const r = spawnSync(KOTLINC, args, { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) {
    console.error(`kotlinc failed (${label}):\n${r.stdout}\n${r.stderr}`);
    process.exit(1);
  }
  const warnings = (r.stderr || '').split('\n').filter((l) => /warning:/.test(l));
  if (warnings.length) console.log(`  ${label}: ${warnings.length} warning(s)\n    ${warnings.join('\n    ')}`);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-stream-'));
  // No android.* imports: these run on the JVM.
  const core = ['StreamSpec.kt', 'StreamErrors.kt', 'SourceInputStream.kt', 'ZipEntryInputStream.kt', 'StreamingDownloader.kt', 'StreamingNotificationText.kt', 'StreamingJobs.kt', 'LibrarySession.kt', 'JsWatchdog.kt'].map((f) => path.join(SRC, f));
  const androidFiles = ['StreamingDownloadModule.kt', 'StreamingDownloadService.kt', 'StreamingNotification.kt', 'CompletionNotification.kt', 'SqliteValidator.kt'].map((f) => path.join(SRC, f));
  const listed = fs.readdirSync(SRC).filter((f) => f.endsWith('.kt')).sort();
  assert.deepStrictEqual(listed, [...core, ...androidFiles].map((f) => path.basename(f)).sort(), 'every Kotlin file of the module is compiled here');
  console.log('compiling the core classes + harness…');
  kotlinc([...core, path.join(ROOT, 'modules/streaming-download/jvm-test/Harness.kt'), '-cp', JSON_JAR, '-include-runtime', '-d', path.join(tmp, 'harness.jar')], 'core');

  console.log('type-checking the module, service and notification against Expo / android stubs…');
  const stubDir = path.join(tmp, 'stubs');
  fs.mkdirSync(stubDir);
  STUBS.split('---').forEach((src, i) => fs.writeFileSync(path.join(stubDir, `Stub${i}.kt`), src.trim() + '\n'));
  kotlinc([...core, ...androidFiles, ...fs.readdirSync(stubDir).map((f) => path.join(stubDir, f)), '-cp', JSON_JAR, '-d', path.join(tmp, 'module-check')], 'module');

  // --- unit checks of the foreground-service wiring (notification text, 1 s throttle, job registry) -----------
  let failed = 0;
  {
    const r = spawnSync('java', ['-cp', `${path.join(tmp, 'harness.jar')}${path.delimiter}${JSON_JAR}`, 'expo.modules.streamingdownload.HarnessKt', '--units'], { encoding: 'utf8' });
    const lines = (r.stdout || '').trim().split('\n').filter((l) => l.startsWith('{'));
    if (!lines.length) {
      console.error(`✗ units: no output\n${r.stdout}\n${r.stderr}`);
      failed++;
    }
    for (const l of lines) {
      const u = JSON.parse(l);
      if (u.ok) console.log(`✓ ${u.unit}`);
      else {
        failed++;
        console.error(`✗ ${u.unit}: ${u.detail}`);
      }
    }
  }

  // --- fixtures -----------------------------------------------------------------------------------------------
  const db = fs.readFileSync(path.join(ROOT, 'assets/db/library.db'));
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const gz = zlib.gzipSync(db);
  const zipBuf = Buffer.from(zipSync({ 'readme.txt': new TextEncoder().encode('hello'), 'core_library.db': new Uint8Array(db) }, { level: 6 }));
  const stored = Buffer.from(zipSync({ 'core_library.db': new Uint8Array(db) }, { level: 0 }));
  // A streamed zip (data descriptors after the entry: general-purpose flag bit 3).
  const streamed = await new Promise((resolve, reject) => {
    const chunks = [];
    const z = new Zip((err, data, final) => {
      if (err) return reject(err);
      chunks.push(data);
      if (final) resolve(Buffer.concat(chunks.map((c) => Buffer.from(c))));
    });
    const f = new ZipDeflate('library.db', { level: 6 });
    z.add(f);
    f.push(new Uint8Array(db), true);
    z.end();
  });
  assert.ok(streamed.readUInt16LE(6) & 8, 'the streamed fixture uses data descriptors');
  let infozip = null;
  const zf = path.join(tmp, 'info.zip');
  if (spawnSync('zip', ['-q', '-9', '-j', zf, path.join(ROOT, 'assets/db/library.db')]).status === 0) infozip = fs.readFileSync(zf);
  const split = (buf, n) => {
    const size = Math.ceil(buf.length / n);
    return Array.from({ length: n }, (_, i) => buf.subarray(i * size, (i + 1) * size));
  };
  const parts = split(zipBuf, 3);
  const files = new Map([
    ['lib.db.gz', gz],
    ['lib.db', db],
    ['stored.zip', stored],
    ['streamed.zip', streamed],
    ['garbage.db', Buffer.alloc(200000, 7)],
    ...parts.map((p, i) => [`p${i + 1}`, p]),
  ]);
  if (infozip) files.set('info.zip', infozip);

  const cut = new Map(); // name -> bytes to send before dropping (once)
  const ignoreRange = new Set();
  const slow = new Set();
  const seen = []; // { name, range }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/releases/')) return res.writeHead(302, { location: `/cdn/${u.pathname.split('/').pop()}?sig=1` }).end();
    const name = decodeURIComponent(u.pathname.split('/').pop());
    seen.push({ name, range: req.headers.range || null });
    let body = files.get(name);
    if (!body) return res.writeHead(404).end();
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m && !ignoreRange.has(name)) {
      const from = Number(m[1]);
      res.writeHead(206, { 'content-length': body.length - from, 'content-range': `bytes ${from}-${body.length - 1}/${body.length}` });
      body = body.subarray(from);
    } else res.writeHead(200, { 'content-length': body.length });
    if (cut.has(name)) {
      const at = cut.get(name);
      cut.delete(name);
      res.write(body.subarray(0, at));
      return setTimeout(() => res.destroy(), 20);
    }
    if (slow.has(name)) {
      let at = 0;
      const tick = () => {
        if (res.destroyed) return;
        res.write(body.subarray(at, at + 65536));
        at += 65536;
        if (at >= body.length) res.end();
        else setTimeout(tick, 15);
      };
      return tick();
    }
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const rel = (n) => `${base}/releases/download/library-latest/${n}`;
  const out = path.join(tmp, 'out');
  fs.mkdirSync(out);
  const dest = (n) => 'file://' + path.join(out, n);
  const src = (n, extra) => ({ url: rel(n), size: files.get(n).length, sha256: sha(files.get(n)), name: n, ...(extra || {}) });

  fs.writeFileSync(path.join(out, 'keep.db'), 'OLD');
  const jobs = [
    { spec: { id: 'gzip', dest: dest('gzip.db'), compression: 'gzip', sources: [src('lib.db.gz')], expectedBytes: db.length }, expect: 'ok' },
    { spec: { id: 'split-zip-drop', dest: dest('split.db'), compression: 'zip', sources: parts.map((_, i) => src(`p${i + 1}`)), sha256: sha(zipBuf), expectedBytes: db.length }, cut: ['p2', 7000], expect: 'ok' },
    { spec: { id: 'stored', dest: dest('stored.db'), compression: 'zip', sources: [src('stored.zip')], expectedBytes: db.length }, expect: 'ok' },
    { spec: { id: 'descriptor', dest: dest('descriptor.db'), compression: 'zip', sources: [src('streamed.zip')], expectedBytes: db.length }, expect: 'ok' },
    { spec: { id: 'raw-no-range', dest: dest('raw.db'), compression: 'none', sources: [{ url: rel('lib.db'), name: 'lib.db' }] }, cut: ['lib.db', 300000], ignoreRange: 'lib.db', expect: 'ok' },
    { spec: { id: 'offline', dest: dest('offline.db'), compression: 'gzip', sources: [src('lib.db.gz')], expectedBytes: db.length }, cut: ['lib.db.gz', 9000], offlineChecks: 3, expect: 'ok' },
    { spec: { id: 'bad-part-sha', dest: dest('keep.db'), compression: 'zip', sources: parts.map((_, i) => src(`p${i + 1}`, i === 1 ? { sha256: sha(Buffer.from('x')) } : null)), expectedBytes: db.length }, expect: 'checksum' },
    { spec: { id: 'bad-whole-sha', dest: dest('keep.db'), compression: 'zip', sources: parts.map((_, i) => src(`p${i + 1}`)), sha256: sha(Buffer.from('y')), expectedBytes: db.length }, expect: 'checksum' },
    { spec: { id: 'not-sqlite', dest: dest('keep.db'), compression: 'none', sources: [src('garbage.db')] }, expect: 'format' },
    { spec: { id: 'wrong-size', dest: dest('keep.db'), compression: 'gzip', sources: [src('lib.db.gz')], expectedBytes: db.length - 1 }, expect: 'size' },
    { spec: { id: 'not-gzip', dest: dest('keep.db'), compression: 'gzip', sources: [src('lib.db')] }, expect: 'format' },
    { spec: { id: '404', dest: dest('keep.db'), compression: 'gzip', sources: [{ url: rel('missing.gz'), name: 'missing.gz' }] }, expect: 'http' },
    { spec: { id: 'cancel', dest: dest('keep.db'), compression: 'none', sources: [src('lib.db')] }, slow: 'lib.db', cancelAtBytes: 1000000, expect: 'cancelled' },
  ];
  // The post-download finalize job: parts already on the device (file://) -> SHA-256 -> unzip -> rename -> quick_check.
  const partsDir = path.join(tmp, 'parts');
  fs.mkdirSync(partsDir);
  parts.forEach((p, i) => fs.writeFileSync(path.join(partsDir, `p${i + 1}`), p));
  const local = (i, extra) => ({ url: 'file://' + path.join(partsDir, `p${i + 1}`), size: parts[i].length, sha256: sha(parts[i]), name: `p${i + 1}`, ...(extra || {}) });
  const localSpec = (id, d, extra) => ({ id, dest: dest(d), compression: 'zip', sources: parts.map((_, i) => local(i)), sha256: sha(zipBuf), expectedBytes: db.length, validateSqlite: true, ...(extra || {}) });
  jobs.push(
    { spec: localSpec('local-finalize', 'local.db'), validator: 'ok', expect: 'ok', validated: true },
    { spec: localSpec('local-validate-bad', 'local-bad.db'), validator: 'bad', expect: 'ok', validated: false },
    { spec: localSpec('local-validate-throws', 'local-throw.db'), validator: 'throw', expect: 'ok', validated: false },
    { spec: localSpec('local-bad-sha', 'keep.db', { sources: parts.map((_, i) => local(i, i === 2 ? { sha256: sha(Buffer.from('z')) } : null)) }), validator: 'ok', expect: 'checksum' },
    { spec: localSpec('local-missing-part', 'keep.db', { sources: parts.map((_, i) => local(i, i === 1 ? { url: 'file://' + path.join(partsDir, 'gone') } : null)) }), expect: 'disk' },
    { spec: localSpec('local-wrong-size', 'keep.db', { sources: parts.map((_, i) => local(i, i === 0 ? { size: parts[0].length + 1 } : null)) }), expect: 'size' },
  );
  if (infozip) jobs.push({ spec: { id: 'info-zip', dest: dest('info.db'), compression: 'zip', sources: [src('info.zip')], expectedBytes: db.length }, expect: 'ok' });

  for (const job of jobs) {
    if (job.cut) cut.set(job.cut[0], job.cut[1]);
    ignoreRange.clear();
    slow.clear();
    if (job.ignoreRange) ignoreRange.add(job.ignoreRange);
    if (job.slow) slow.add(job.slow);
    seen.length = 0;
    const jf = path.join(tmp, `${job.spec.id}.json`);
    fs.writeFileSync(jf, JSON.stringify([{ spec: job.spec, cancelAtBytes: job.cancelAtBytes, offlineChecks: job.offlineChecks || 0, validator: job.validator || '' }]));
    // The harness runs in a child process while this one serves HTTP: spawn asynchronously.
    const line = await new Promise((resolve) => {
      const { spawn } = require('child_process');
      const p = spawn('java', ['-cp', `${path.join(tmp, 'harness.jar')}${path.delimiter}${JSON_JAR}`, 'expo.modules.streamingdownload.HarnessKt', jf]);
      let so = '';
      let se = '';
      p.stdout.on('data', (d) => (so += d));
      p.stderr.on('data', (d) => (se += d));
      p.on('close', () => resolve({ so, se }));
    });
    const outLine = line.so.trim().split('\n').pop();
    let res;
    try {
      res = JSON.parse(outLine);
    } catch {
      console.error(`✗ ${job.spec.id}: no result\n${line.so}\n${line.se}`);
      failed++;
      continue;
    }
    const r = res.result;
    const destFile = path.join(out, path.basename(job.spec.dest.replace('file://', '')));
    try {
      if (job.expect === 'ok') {
        assert.strictEqual(r.ok, true, JSON.stringify(r));
        assert.ok(fs.readFileSync(destFile).equals(db), 'byte-exact database');
      } else {
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, job.expect, JSON.stringify(r));
        assert.strictEqual(fs.readFileSync(path.join(out, 'keep.db'), 'utf8'), 'OLD', 'a failed / cancelled job never touches dest');
      }
      assert.ok(!fs.readdirSync(out).some((f) => f.endsWith('.tmp')), 'no <dest>.tmp left behind');
      if (job.id === 'split-zip-drop' || job.spec.id === 'split-zip-drop') {
        assert.ok(r.reconnects >= 1 && res.phases.includes('retrying'), 'the drop was continued');
        assert.ok(seen.some((s) => s.name === 'p2' && /^bytes=\d+-$/.test(s.range || '')), 'Range reached the CDN hop after the redirect');
      }
      if (job.validated !== undefined) {
        assert.strictEqual(r.validated, job.validated, `validated ${JSON.stringify(r)}`);
        assert.ok(res.phases.includes('validating'), res.phases.join(','));
        assert.strictEqual(r.bytesDownloaded, zipBuf.length, 'every local part byte was read');
      }
      if (String(job.spec.id).startsWith('local-')) assert.ok(!seen.length, 'a local finalize job makes no HTTP request');
      if (job.spec.id === 'offline') assert.ok(res.phases.includes('waiting_for_network'), res.phases.join(','));
      if (job.expect === 'ok') assert.ok(res.phases[res.phases.length - 1] === 'completed' && res.phases.includes('verifying'), res.phases.join(','));
      console.log(`✓ ${job.spec.id}${r.ok ? ` (${r.bytesDownloaded} -> ${r.bytesWritten} bytes, ${res.events} events, reconnects ${r.reconnects})` : ` -> ${r.code}: ${r.message}`}`);
    } catch (e) {
      failed++;
      console.error(`✗ ${job.spec.id}: ${e.message}\n   phases ${res.phases.join(',')}\n   ${line.se.trim().slice(0, 500)}`);
    }
  }
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `\n${failed} Kotlin check(s) failed` : `\nall Kotlin unit checks and ${jobs.length} scenarios passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
