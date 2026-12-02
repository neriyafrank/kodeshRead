package expo.modules.streamingdownload

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * JS bridge of the streaming library download (src/services/streamingDownload.ts):
 *
 *   start(specJson) -> result JSON      resolves when the job ends: { ok: true, bytesDownloaded, bytesWritten } or
 *                                       { ok: false, code, message, source, httpStatus, bytes, expected, attempts, host }
 *                                       (code "cancelled" + cancelledBy "js" | "notification" | "shutdown").
 *                                       Never rejects for a download failure.
 *   cancel(id) -> boolean               aborts the HTTP stream; the job deletes `<dest>.tmp` and resolves "cancelled"
 *   activeDownloads() -> JSON           absolute paths owned by running streams (dest + `<dest>.tmp`): the startup
 *                                       cleanup of orphaned temp files never touches them
 *   notifyLibraryComplete(tier) -> boolean  heads-up completion notification (CompletionNotification.kt); JS calls it after the
 *                                       library was installed, never on cancel / failure (kept for older JS; sessions post it)
 *   beginSession(title, text) -> gen    holds the foreground service for a WHOLE library flow (LibrarySession): download,
 *                                       finalize, JS install, the next package. 0 = Android refused the service
 *   updateSession(title, text, percent, cancellable)  the ongoing notification for a JS step ("מתקין את הספרייה…")
 *   endSession(gen, outcome, title, body)  outcome "success" | "failure" posts that notification, then the service stops
 *   sleep(ms)                           a native-thread wait (background-safe replacement of setTimeout, see safeSleep.ts)
 *   isSessionActive() -> boolean        the session's service really holds the foreground (false: refused / timed out)
 *   isNetworkAvailable()
 *   event onStreamProgress              { id, phase, bytesDownloaded, totalBytes, bytesWritten, expectedBytes,
 *                                         sourceIndex, sourceCount, attempt, delayMs, reason }, every ~200 ms
 *
 * Each job runs on its own background thread (never the JS or UI thread) inside [StreamingDownloadService], a dataSync
 * foreground service with a WakeLock and an ongoing notification updated at most once a second; the service stops when
 * the last stream ends (completed, failed or cancelled) and no session holds it. A job's source can be HTTP (the
 * download) or `file://` (the finalize job: parts already downloaded -> SHA-256 -> unzip); `validateSqlite` adds the
 * native `PRAGMA quick_check` of the result ([SqliteValidator]).
 */
class StreamingDownloadModule : Module() {
  private val executor: ExecutorService = Executors.newCachedThreadPool { r -> Thread(r, "kodeshread-stream").apply { isDaemon = true } }

  private val context: Context?
    get() = appContext.reactContext?.applicationContext

  override fun definition() = ModuleDefinition {
    Name("StreamingDownload")

    Events(PROGRESS_EVENT)

    AsyncFunction("start") { specJson: String, promise: Promise ->
      val spec =
        try {
          StreamSpec.parse(specJson)
        } catch (e: Exception) {
          promise.reject("ERR_STREAM_SPEC", e.message ?: "invalid stream spec", e)
          return@AsyncFunction
        }
      val ctx = context
      val throttle = NotificationThrottle(NOTIFY_INTERVAL_MS)
      val job =
        StreamingDownloader(
          spec,
          onProgress = { p ->
            sendEvent(PROGRESS_EVENT, p.toMap())
            if (ctx != null && throttle.allow(p.phase)) {
              val c = StreamingNotificationText.of(spec, p)
              StreamingDownloadService.update(ctx, c.title, c.text, c.percent, c.cancellable)
            }
          },
          networkAvailable = { networkAvailable(context) },
          validator = { f -> SqliteValidator.validate(f) },
        )
      if (!StreamingJobs.add(spec, job)) {
        promise.reject("ERR_STREAM_BUSY", "a streaming download with id ${spec.id} is already running", null)
        return@AsyncFunction
      }
      if (ctx != null) StreamingDownloadService.begin(ctx, spec.notificationTitle)
      executor.execute {
        var validated = false
        try {
          val out = job.run()
          validated = out.optBoolean("validated", false) || !spec.validateSqlite
          promise.resolve(out.toString())
        } catch (e: Throwable) {
          Log.w(TAG, "streaming download crashed", e)
          promise.reject("ERR_STREAM_ENGINE", e.javaClass.simpleName + ": " + (e.message ?: ""), e)
        } finally {
          // Completed, failed or cancelled: the last stream out stops the foreground service.
          if (StreamingJobs.remove(spec.id, job)) StreamingDownloadService.finish(validated)
        }
      }
    }

    AsyncFunction("cancel") { id: String ->
      StreamingJobs.cancel(id, "js")
    }

    Function("activeDownloads") {
      JSONArray(StreamingJobs.activePaths()).toString()
    }

    // Success path only (after the DB swap): the heads-up "הורדת הספרייה הושלמה" notification. tier = "core" | "full" | "".
    Function("notifyLibraryComplete") { tier: String ->
      val ctx = context
      ctx != null && CompletionNotification.show(ctx, tier.ifEmpty { null })
    }

    AsyncFunction("beginSession") { title: String, text: String ->
      val ctx = context ?: return@AsyncFunction 0
      StreamingDownloadService.ackJs()
      StreamingDownloadService.beginSession(ctx, title.take(80), text.take(160))
    }

    AsyncFunction("updateSession") { title: String, text: String, percent: Int, cancellable: Boolean ->
      val ctx = context ?: return@AsyncFunction false
      // Any session call proves the JS runtime runs: the frozen-runtime watchdog is cancelled (also when no session is open).
      StreamingDownloadService.ackJs()
      if (!LibrarySession.open) return@AsyncFunction false
      StreamingDownloadService.update(ctx, title.take(80), text.take(160), percent.coerceIn(-1, 100), cancellable)
      true
    }

    // A wait that ends with the app in the background (RN's setTimeout is frozen there): see src/lib/safeSleep.ts.
    AsyncFunction("sleep") { ms: Int, promise: Promise ->
      executor.execute {
        try {
          Thread.sleep(ms.toLong().coerceIn(0L, 60_000L))
        } catch (e: InterruptedException) {
          // shutting down: resolve anyway
        }
        promise.resolve(true)
      }
    }

    AsyncFunction("endSession") { gen: Int, outcome: String, title: String, body: String ->
      StreamingDownloadService.ackJs()
      StreamingDownloadService.endSession(context, gen, outcome, title.take(80), body.take(240))
    }

    Function("isSessionActive") {
      StreamingDownloadService.sessionActive()
    }

    Function("isNetworkAvailable") {
      networkAvailable(context)
    }

    OnDestroy {
      // The JS runtime is going away (reload): stop every stream; each job removes its own temp file.
      StreamingJobs.cancelAll("shutdown")
      // ...and no session can outlive its JS runtime: stop quietly (a relaunch resumes the saved flow).
      StreamingDownloadService.endSession(null, 0, "", "", "")
      executor.shutdown()
    }
  }

  companion object {
    private const val TAG = "StreamingDownload"
    const val PROGRESS_EVENT = "onStreamProgress"
    private const val NOTIFY_INTERVAL_MS = 1_000L

    fun networkAvailable(ctx: Context?): Boolean {
      val cm = ctx?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return true
      return try {
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
      } catch (e: Exception) {
        true
      }
    }
  }
}
