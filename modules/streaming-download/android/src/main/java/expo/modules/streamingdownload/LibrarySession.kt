package expo.modules.streamingdownload

/**
 * The "library session": ONE foreground-service lifetime that spans a whole cloud library flow — download, the
 * post-download finalization (SHA-256, unzip, `PRAGMA quick_check`), the JS install / swap and the next package — so
 * the process is never left without foreground priority between two steps (pure bookkeeping, no android.* imports:
 * the JVM harness checks it; [StreamingDownloadService] owns the service itself).
 *
 * Why a session and not one service per step: Android 12+ refuses `startForegroundService()` from the background
 * (ForegroundServiceStartNotAllowedException), and a running foreground service does NOT exempt the app. Before
 * sessions, the stream's service stopped as soon as the last byte was written; the JS steps that followed (database
 * check, install, the extended package's stream) then ran with no foreground service, the process became cached, the
 * app freezer stopped the JS thread and finalization stalled until the user reopened the app. The session is begun by
 * JS while the user is in the app (the download tap, or the launch that resumes a saved flow) and held until JS ends
 * it with an outcome, whatever runs in between.
 */
object LibrarySession {
  /** JS holds the service (beginSession .. endSession). */
  @Volatile var open: Boolean = false
    private set

  /** Android 15+ ended the service's dataSync time budget (onTimeout) during this session. */
  @Volatile var timedOut: Boolean = false
    private set

  /** The native watchdog fired: JS did not answer after the last native job (frozen runtime). */
  @Volatile var frozen: Boolean = false
    private set

  /** Bumped by every begin: a stale end (an older flow) never ends a newer session. */
  @Volatile var generation: Int = 0
    private set

  @Synchronized
  fun begin(): Int {
    open = true
    timedOut = false
    frozen = false
    generation += 1
    return generation
  }

  /** Ends the session; false when `gen` is not the current one (0 = whatever is open). */
  @Synchronized
  fun end(gen: Int = 0): Boolean {
    if (gen != 0 && gen != generation) return false
    open = false
    return true
  }

  fun markTimedOut() {
    timedOut = true
  }

  fun markFrozen() {
    frozen = true
  }

  /** The foreground service may stop: no session holds it and no stream / finalize job runs. */
  fun canStop(jobsEmpty: Boolean): Boolean = !open && jobsEmpty

  /** Test hook (JVM harness). */
  @Synchronized
  fun reset() {
    open = false
    timedOut = false
    frozen = false
  }
}

/** Default texts of the outcome notification when JS sends none (JS normally sends shared/finalizeSession.js's). */
object OutcomeText {
  const val SUCCESS_TITLE = "הספרייה הותקנה ומוכנה לשימוש"
  const val FAILURE_TITLE = "התקנת הספרייה נכשלה"
  const val TIMEOUT_TITLE = "השלמת הספרייה ממתינה"
  const val READY_TITLE = "הספרייה ירדה ומוכנה"
  const val READY_BODY = "פתחו את האפליקציה להשלמה — ההתקנה תסתיים מיד, בלי הורדה מחדש."
  const val TIMEOUT_BODY = "Android עצר את העבודה ברקע. פתחו את האפליקציה כדי להשלים — שום דבר לא אבד."

  data class Content(val title: String, val body: String, val failure: Boolean, val success: Boolean = false)

  /** outcome "success" | "failure" | "timeout" -> the notification; "ready" (frozen JS watchdog); anything else (cancelled, paused, "") -> none. */
  fun of(outcome: String, title: String?, body: String?): Content? =
    when (outcome) {
      "success" -> Content(title?.ifBlank { null } ?: SUCCESS_TITLE, body?.ifBlank { null } ?: "הספרייה מוכנה ללימוד גם בלי אינטרנט.", failure = false, success = true)
      "failure" -> Content(title?.ifBlank { null } ?: FAILURE_TITLE, (body?.ifBlank { null } ?: "אפשר לנסות שוב ממסך ניהול הספרייה.").take(240), true)
      "ready" -> Content(title?.ifBlank { null } ?: READY_TITLE, body?.ifBlank { null } ?: READY_BODY, false)
      "timeout" -> Content(title?.ifBlank { null } ?: TIMEOUT_TITLE, body?.ifBlank { null } ?: TIMEOUT_BODY, false)
      else -> null
    }
}
