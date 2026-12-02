package expo.modules.streamingdownload

/**
 * Native safety net for a frozen JS runtime (pure, no android.* imports: the JVM harness checks it).
 *
 * When the last native job of a library session ends (download / finalize / SqliteValidator), JS must pick the flow up:
 * it calls `updateSession` / `beginSession` / `endSession` (an "ack") within [StreamingDownloadService.FROZEN_JS_MS].
 * If it does not, the OS / an OEM battery saver froze the JS runtime in spite of the foreground service, and the
 * ongoing notification would stay on its last in-progress stage until the user opens the app. The watchdog then:
 *   1. marks the session frozen (JS will see `isSessionActive() == false`, so it holds the install for the foreground),
 *   2. posts "הספרייה ירדה ומוכנה — פתחו את האפליקציה להשלמה" (before anything is removed: never neither notification),
 *   3. stops the foreground service (WakeLock released, notification removed, stopSelf).
 * Nothing on disk is touched: the validated staging database stays, JS installs it the moment it runs again.
 *
 * Single-shot per [arm]; every [ack] / [disarm] / re-arm cancels the pending one; a stale callback (older token) is a no-op.
 */
class JsWatchdog(
  /** Schedules `r` after `ms`; returns a Runnable that cancels it. */
  private val schedule: (Long, Runnable) -> Runnable,
  private val actions: Actions,
) {
  interface Actions {
    fun markFrozen()
    fun notifyReady()
    fun finishService()
  }

  private var token = 0
  private var cancel: Runnable? = null

  val armed: Boolean @Synchronized get() = cancel != null

  @Synchronized
  fun arm(ms: Long) {
    disarmLocked()
    val t = token
    cancel = schedule(ms, Runnable { fire(t) })
  }

  /** JS answered. True when a watchdog was pending. */
  @Synchronized
  fun ack(): Boolean {
    val was = cancel != null
    disarmLocked()
    return was
  }

  @Synchronized
  private fun disarmLocked() {
    cancel?.run()
    cancel = null
    token += 1
  }

  private fun fire(t: Int) {
    synchronized(this) {
      if (t != token || cancel == null) return
      cancel = null
    }
    // A session that already ended (outcome posted) needs nothing.
    if (!LibrarySession.open) return
    actions.markFrozen()
    actions.notifyReady()
    actions.finishService()
  }
}
