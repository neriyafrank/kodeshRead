package expo.modules.streamingdownload

/**
 * Title / text / percent of the foreground notification for one progress report (pure, no android.* imports: the JVM
 * harness checks it). The percent is that of the WHOLE flow when the spec carries the job card's window
 * (`progressOffset` / `progressTotal`: core + extended in one bar), else of this stream (compressed bytes; extracted /
 * expected when the compressed total is unknown; -1 = indeterminate).
 */
object StreamingNotificationText {
  /** `cancellable` = the notification offers "ביטול" (not while the database is being checked: that cannot stop). */
  data class Content(val title: String, val text: String, val percent: Int, val cancellable: Boolean = true)

  /** Stage titles of the post-download pipeline (shared/finalizeSession.js LABELS: the same words in the job card). */
  const val TITLE_EXTRACTING = "פורסת את הספרייה…"
  const val TITLE_VERIFYING = "מאמתת את תקינות הקובץ…"
  const val TITLE_VALIDATING = "בודקת את תקינות מסד הנתונים…"

  /** "1.4 GB" / "320 MB" / "48 KB" (shared/multipart.js formatBytes). */
  fun formatBytes(n: Long): String {
    val v = n.coerceAtLeast(0L).toDouble()
    val gb = 1024.0 * 1024.0 * 1024.0
    val mb = 1024.0 * 1024.0
    return when {
      v >= gb -> String.format(java.util.Locale.US, "%.1f GB", v / gb)
      v >= mb || v == 0.0 -> "${Math.round(v / mb)} MB"
      else -> "${maxOf(1L, Math.round(v / 1024.0))} KB"
    }
  }

  fun of(spec: StreamSpec, p: StreamProgress): Content {
    val done: Long
    val total: Long
    if (spec.progressTotal > 0L) {
      val streamTotal = if (p.totalBytes > 0L) p.totalBytes else -1L
      done = spec.progressOffset + (if (streamTotal > 0L) minOf(p.bytesDownloaded, streamTotal) else 0L)
      total = spec.progressTotal
    } else if (p.totalBytes > 0L) {
      done = minOf(p.bytesDownloaded, p.totalBytes)
      total = p.totalBytes
    } else {
      done = p.bytesDownloaded
      total = -1L
    }
    val percent =
      when {
        total > 0L -> ((done.coerceIn(0L, total) * 100L) / total).toInt()
        p.expectedBytes > 0L -> ((p.bytesWritten.coerceIn(0L, p.expectedBytes) * 100L) / p.expectedBytes).toInt()
        else -> -1
      }
    // The finalize job (parts already on the device) unpacks; an HTTP stream downloads (and unpacks on the fly).
    val base = if (spec.isLocal) TITLE_EXTRACTING else spec.notificationTitle
    val title =
      when (p.phase) {
        SourceInputStream.PHASE_WAITING -> "ממתין לחיבור לרשת…"
        SourceInputStream.PHASE_RETRYING -> "הרשת נותקה זמנית — מנסה להמשיך…"
        StreamingDownloader.PHASE_VERIFYING -> TITLE_VERIFYING
        StreamingDownloader.PHASE_VALIDATING -> TITLE_VALIDATING
        else -> if (percent >= 0) "$base $percent%" else base
      }
    val bytes = if (total > 0L) "${formatBytes(done)} / ${formatBytes(total)}" else formatBytes(done)
    val text = if (p.sourceCount > 1) "חלק ${minOf(p.sourceCount, p.sourceIndex + 1)} מתוך ${p.sourceCount} · $bytes" else bytes
    if (p.phase == StreamingDownloader.PHASE_VALIDATING) return Content(title, "בדיקה אחרונה לפני ההתקנה", -1, cancellable = false)
    return Content(title, text, percent)
  }
}

/** At most one notification update per [intervalMs]; forced updates (phase changes) always pass. */
class NotificationThrottle(private val intervalMs: Long = 1_000L, private val clock: () -> Long = { System.nanoTime() / 1_000_000L }) {
  private var last = Long.MIN_VALUE
  private var lastPhase: String? = null

  fun allow(phase: String): Boolean {
    val now = clock()
    val force = phase != lastPhase
    if (!force && last != Long.MIN_VALUE && now - last < intervalMs) return false
    last = now
    lastPhase = phase
    return true
  }
}
