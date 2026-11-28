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
import android.util.Log

/**
 * The foreground service (foregroundServiceType="dataSync") of a running streaming download: it gives the process the
 * priority that keeps Android from freezing or killing the transfer when the user switches apps or turns the screen
 * off, holds a partial WakeLock (CPU on, screen may sleep) and shows the low-priority ongoing notification
 * ("מוריד ספרייה… 42%", "1.4 GB / 3.2 GB", "ביטול"). The transfer itself runs on the module's background thread.
 * Declared in the app manifest by plugins/withStreamingDownload.js.
 *
 * Crash safety (Android kills the whole app for these, so every path is guarded; same rules as
 * modules/import-foreground-service):
 *  - after startForegroundService() the service MUST reach startForeground() in onStartCommand, even when the stream
 *    already ended: a stop that arrives first is remembered ([stopRequested]) and honoured right AFTER startForeground().
 *    Context.stopService() is never called on a service that may not have reached the foreground yet;
 *  - startForeground() can throw (ForegroundServiceStartNotAllowedException from the background on Android 12+, a
 *    missing permission): the service stops quietly and the download keeps running without it;
 *  - Android 13+ without POST_NOTIFICATIONS: startForeground() still works, the notification is just not shown;
 *  - Android 15 dataSync time limit (onTimeout): the service stops at once (the stream continues as background work).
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
      // The notification's "ביטול": the streams end, delete their temp files and the module stops this service.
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
      Log.w(TAG, "startForeground refused; the download continues without the service", e)
      shutdown()
      return START_NOT_STICKY
    }
    if (stopRequested || StreamingJobs.isEmpty) {
      shutdown()
      return START_NOT_STICKY
    }
    acquireWakeLock()
    // Not sticky: a stream cannot outlive its process (nothing is resumable), so an empty restart would be pointless.
    return START_NOT_STICKY
  }

  /** Android 15+: dataSync services get a time budget; stop at once when it runs out. */
  override fun onTimeout(startId: Int, fgsType: Int) {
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
    stopSelf()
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

    @Volatile private var instance: StreamingDownloadService? = null
    @Volatile private var stopRequested = false
    @Volatile private var lastNotification: Notification? = null
    /** Bumped by every start: a stop posted for an earlier stream never stops a newer one. */
    @Volatile private var generation = 0
    private val main = Handler(Looper.getMainLooper())

    /** Starts (or keeps) the service for a new stream. Never throws: a refusal only means no foreground priority. */
    fun begin(ctx: Context, title: String) {
      generation += 1
      stopRequested = false
      lastNotification = null
      if (instance?.inForeground == true) return
      try {
        val i = Intent(ctx, StreamingDownloadService::class.java).setAction(ACTION_START).putExtra(EXTRA_TITLE, title)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i) else ctx.startService(i)
      } catch (e: Exception) {
        // Android 12+ from the background (ForegroundServiceStartNotAllowedException), or a missing declaration.
        Log.w(TAG, "foreground service unavailable; streaming without it", e)
      }
    }

    /** Updates the ongoing notification (the caller throttles to ~1 s). */
    fun update(ctx: Context, title: String, text: String, percent: Int) {
      val n =
        try {
          StreamingNotification.build(ctx, title, text, percent)
        } catch (e: Exception) {
          return
        }
      lastNotification = n
      if (instance?.inForeground == true) StreamingNotification.notify(ctx, n)
    }

    /** The last stream ended: stop without racing startForeground() (see the class comment). */
    fun finish() {
      stopRequested = true
      lastNotification = null
      val gen = generation
      main.post {
        val svc = instance
        if (gen == generation && stopRequested && StreamingJobs.isEmpty && svc != null && svc.inForeground) svc.shutdown()
      }
    }
  }
}
