package expo.modules.streamingdownload

import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log

/**
 * The foreground service (foregroundServiceType="dataSync") of the cloud library: it gives the process the priority
 * that keeps Android from freezing or killing the work when the user switches apps or turns the screen off, holds a
 * partial WakeLock (CPU on, screen may sleep) and shows the low-priority ongoing notification ("מוריד ספרייה… 42%",
 * "פורס את הספרייה… 45%", "מאמת את תקינות הקובץ…", "מתקין את הספרייה…"). The streams / finalize jobs run on the
 * module's background threads; the JS install runs on the JS thread, which this service keeps alive.
 * Declared in the app manifest by plugins/withStreamingDownload.js.
 *
 * Frozen-JS watchdog ([JsWatchdog]): 20 s after the last native job of a session ended (10 min when JS must still run the
 * full quick_check) without any JS answer, the service posts "הספרייה ירדה ומוכנה — פתחו את האפליקציה להשלמה", releases the
 * WakeLock and stops, instead of leaving the notification on its last in-progress stage; the staged database is untouched.
 *
 * Lifetime: while a stream / finalize job runs OR a [LibrarySession] is open (JS beginSession .. endSession: the
 * whole download -> finalize -> install flow, see LibrarySession for why). endSession posts the outcome notification
 * ("הספרייה הותקנה ומוכנה לשימוש" / "התקנת הספרייה נכשלה", [CompletionNotification], its own id + channel) BEFORE the
 * ongoing one is removed, so the user is never left without either.
 *
 * Crash safety (Android kills the whole app for these, so every path is guarded; same rules as
 * modules/import-foreground-service):
 *  - after startForegroundService() the service MUST reach startForeground() in onStartCommand, even when the work
 *    already ended: a stop that arrives first is remembered ([stopRequested]) and honoured right AFTER
 *    startForeground(). Context.stopService() is never called on a service that may not have reached the foreground;
 *  - startForeground() can throw (ForegroundServiceStartNotAllowedException from the background on Android 12+, the
 *    dataSync budget exhausted on Android 15+, a missing permission): the service stops quietly, the work keeps
 *    running without it and JS sees [sessionActive] == false (it then holds the install for the foreground);
 *  - Android 13+ without POST_NOTIFICATIONS: startForeground() still works, the notification is just not shown;
 *  - Android 15+ dataSync time limit ([onTimeout]): stopForeground + stopSelf at once (never
 *    ForegroundServiceDidNotStopInTimeException), a "פתחו את האפליקציה כדי להשלים" notification, session marked timed out;
 *  - every stop path goes through [shutdown] (idempotent: WakeLock released, foreground removed, stopSelf) and the
 *    WakeLock has a hard 10 h timeout, so neither a stuck notification nor a held CPU can outlive a lost stop.
 */
class StreamingDownloadService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null
  private var inForeground = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_CANCEL) {
      // The notification's "ביטול": the streams end, delete their temp files and JS cancels the flow (its session
      // end then stops this service).
      StreamingJobs.cancelAll("notification")
      if (inForeground) return START_NOT_STICKY
    }
    // Always reach the foreground first: the system requires it for every startForegroundService().
    try {
      val n = lastNotification ?: StreamingNotification.build(this, intent?.getStringExtra(EXTRA_TITLE) ?: StreamSpec.DEFAULT_TITLE, "", -1)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(StreamingNotification.NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      } else {
        startForeground(StreamingNotification.NOTIFICATION_ID, n)
      }
      inForeground = true
    } catch (e: Exception) {
      Log.w(TAG, "startForeground refused; the work continues without the service", e)
      shutdown()
      return START_NOT_STICKY
    }
    if (stopRequested || LibrarySession.canStop(StreamingJobs.isEmpty)) {
      shutdown()
      return START_NOT_STICKY
    }
    acquireWakeLock()
    // Not sticky: nothing here can outlive its process (JS resumes a saved flow on the next launch).
    return START_NOT_STICKY
  }

  /** Android 15+: dataSync services get a time budget; stop at once when it runs out (a few seconds are allowed). */
  override fun onTimeout(startId: Int, fgsType: Int) {
    Log.w(TAG, "dataSync time limit reached: stopping the foreground service")
    LibrarySession.markTimedOut()
    if (LibrarySession.open) {
      try {
        OutcomeText.of("timeout", null, null)?.let { CompletionNotification.showOutcome(this, it) }
      } catch (e: Exception) {
        Log.w(TAG, "timeout notification failed", e)
      }
    }
    shutdown()
  }

  override fun onDestroy() {
    releaseWakeLock()
    inForeground = false
    if (instance === this) instance = null
    super.onDestroy()
  }

  /** Releases everything and stops; safe to call more than once. */
  fun shutdown() {
    releaseWakeLock()
    if (inForeground) {
      try {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } catch (e: Exception) {
        Log.w(TAG, "stopForeground failed", e)
      }
      inForeground = false
    }
    try {
      stopSelf()
    } catch (e: Exception) {
      Log.w(TAG, "stopSelf failed", e)
    }
  }

  private fun acquireWakeLock() {
    if (wakeLock?.isHeld == true) return
    try {
      val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
      wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "kodeshread:library-stream").apply {
        setReferenceCounted(false)
        // Safety net: never hold the CPU longer than 10 hours even if the stop is lost.
        acquire(10 * 60 * 60 * 1000L)
      }
    } catch (e: Exception) {
      Log.w(TAG, "wake lock unavailable", e)
      wakeLock = null
    }
  }

  private fun releaseWakeLock() {
    try {
      wakeLock?.let { if (it.isHeld) it.release() }
    } catch (e: Exception) {
      Log.w(TAG, "wake lock release failed", e)
    }
    wakeLock = null
  }

  companion object {
    private const val TAG = "StreamingDownloadSvc"
    const val ACTION_START = "expo.modules.streamingdownload.START"
    const val ACTION_CANCEL = "expo.modules.streamingdownload.CANCEL"
    const val EXTRA_TITLE = "title"
    /**
     * JS must answer (updateSession / beginSession / endSession) this long after the last native job of a session ended
     * with a clean SqliteValidator verdict; else the JS runtime is frozen (see [JsWatchdog]).
     */
    const val FROZEN_JS_MS = 20_000L
    /** Same, when the native quick_check did not pass: JS then runs the full PRAGMA quick_check itself (minutes on multi-GB). */
    const val FROZEN_JS_UNVALIDATED_MS = 10 * 60_000L
    /** The service reaches the foreground asynchronously after startForegroundService(). */
    private const val STARTING_MS = 5_000L

    @Volatile private var instance: StreamingDownloadService? = null
    @Volatile private var stopRequested = false
    @Volatile private var lastNotification: Notification? = null
    /** Bumped by every start: a stop posted for an earlier stream never stops a newer one. */
    @Volatile private var generation = 0
    /** elapsedRealtime of the last startForegroundService() that did not throw (0 = none pending). */
    @Volatile private var startRequestedAt = 0L
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var appContext: Context? = null

    private val watchdog =
      JsWatchdog(
        schedule = { ms, r ->
          main.postDelayed(r, ms)
          Runnable { main.removeCallbacks(r) }
        },
        actions =
          object : JsWatchdog.Actions {
            override fun markFrozen() {
              Log.w(TAG, "JS did not answer after the last native job: runtime frozen, finishing the foreground service")
              LibrarySession.markFrozen()
            }

            override fun notifyReady() {
              val ctx = appContext ?: instance
              try {
                if (ctx != null) OutcomeText.of("ready", null, null)?.let { CompletionNotification.showOutcome(ctx, it) }
              } catch (e: Exception) {
                Log.w(TAG, "ready notification failed", e)
              }
            }

            // On the main thread: releases the WakeLock, removes the ongoing notification, stopSelf (idempotent).
            override fun finishService() {
              lastNotification = null
              startRequestedAt = 0L
              instance?.shutdown()
            }
          },
      )

    /** JS answered (any session call): the frozen-runtime watchdog is cancelled. */
    fun ackJs() {
      watchdog.ack()
    }

    private val inForeground: Boolean get() = instance?.inForeground == true

    /** Asks for the service; false when Android refused it synchronously (Android 12+ from the background). */
    private fun requestStart(ctx: Context, title: String): Boolean {
      if (inForeground) return true
      return try {
        val i = Intent(ctx, StreamingDownloadService::class.java).setAction(ACTION_START).putExtra(EXTRA_TITLE, title)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i) else ctx.startService(i)
        startRequestedAt = SystemClock.elapsedRealtime()
        true
      } catch (e: Exception) {
        // Android 12+ from the background (ForegroundServiceStartNotAllowedException), or a missing declaration.
        Log.w(TAG, "foreground service unavailable; working without it", e)
        false
      }
    }

    /** Starts (or keeps) the service for a new stream. Never throws: a refusal only means no foreground priority. */
    fun begin(ctx: Context, title: String) {
      appContext = ctx.applicationContext ?: ctx
      watchdog.ack() // a new stream was started by JS: it is alive
      generation += 1
      stopRequested = false
      // Inside a session the session's notification stays until the stream's first progress replaces it.
      if (!LibrarySession.open) lastNotification = null
      requestStart(ctx, title)
    }

    /**
     * JS: a library flow begins (the download tap / the launch that resumes a saved flow, i.e. while the app is in the
     * foreground). The service stays up until [endSession], across every stream, finalize job and JS step. Returns the
     * session generation, or 0 when Android refused the service (the flow then runs without it).
     */
    fun beginSession(ctx: Context, title: String, text: String): Int {
      appContext = ctx.applicationContext ?: ctx
      watchdog.ack()
      val gen = LibrarySession.begin()
      generation += 1
      stopRequested = false
      lastNotification =
        try {
          StreamingNotification.build(ctx, title, text, -1, cancellable = false)
        } catch (e: Exception) {
          null
        }
      if (inForeground) {
        lastNotification?.let { StreamingNotification.notify(ctx, it) }
        return gen
      }
      return if (requestStart(ctx, title)) gen else 0
    }

    /** True while the session's service really holds the foreground (or is about to: [STARTING_MS] grace). */
    fun sessionActive(): Boolean {
      if (!LibrarySession.open || LibrarySession.timedOut || LibrarySession.frozen) return false
      if (inForeground) return true
      val at = startRequestedAt
      return at > 0L && SystemClock.elapsedRealtime() - at < STARTING_MS
    }

    /**
     * Updates the ongoing notification (the caller throttles to ~1 s). No-op once the service stopped (finished,
     * refused or timed out), so a late tick never revives an orphan notification.
     */
    fun update(ctx: Context, title: String, text: String, percent: Int, cancellable: Boolean = true) {
      if (LibrarySession.frozen) return // the service was finished by the watchdog: never revive its notification
      val n =
        try {
          StreamingNotification.build(ctx, title, text, percent, cancellable)
        } catch (e: Exception) {
          return
        }
      lastNotification = n
      if (inForeground) StreamingNotification.notify(ctx, n)
    }

    /**
     * A stream / finalize job ended. Inside a session nothing stops: JS continues the flow under this service — and the
     * frozen-runtime watchdog starts: JS has [FROZEN_JS_MS] to answer (`validated` = the native quick_check passed).
     */
    fun finish(validated: Boolean = true) {
      if (LibrarySession.open) {
        if (StreamingJobs.isEmpty) watchdog.arm(if (validated) FROZEN_JS_MS else FROZEN_JS_UNVALIDATED_MS)
        return
      }
      scheduleStop()
    }

    /**
     * JS: the flow ended. `outcome` "success" | "failure" posts that notification first (tap = open the app); any
     * other value ("cancelled", "paused", "") posts none. Then the service stops (once the last job is gone).
     */
    fun endSession(ctx: Context?, gen: Int, outcome: String, title: String, body: String): Boolean {
      if (!LibrarySession.end(gen)) return false
      watchdog.ack() // the flow ended normally
      if (ctx != null) {
        try {
          OutcomeText.of(outcome, title, body)?.let { CompletionNotification.showOutcome(ctx, it) }
        } catch (e: Exception) {
          Log.w(TAG, "outcome notification failed", e)
        }
      }
      scheduleStop()
      return true
    }

    /** Stops without racing startForeground() (see the class comment). */
    private fun scheduleStop() {
      stopRequested = true
      lastNotification = null
      startRequestedAt = 0L
      val gen = generation
      main.post {
        val svc = instance
        if (gen == generation && stopRequested && LibrarySession.canStop(StreamingJobs.isEmpty) && svc != null && svc.inForeground) svc.shutdown()
      }
    }
  }
}
