// JVM harness of the streaming downloader (not part of the Android build: only android/ is compiled by Gradle).
// scripts/verify-streaming-kotlin.js compiles StreamSpec / StreamErrors / SourceInputStream / ZipEntryInputStream /
// StreamingDownloader with this file and runs them against a local HTTP server.
//
// Input: a JSON file with an array of jobs { spec, cancelAtBytes?, offline? }. Output: one JSON line per job:
// { id, result, phases, events, maxGapMs }.
package expo.modules.streamingdownload

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

private fun check(name: String, ok: Boolean, detail: Any? = null) {
  println(JSONObject().put("unit", name).put("ok", ok).put("detail", detail?.toString() ?: JSONObject.NULL).toString())
}

/** Pure parts of the foreground-service wiring: notification text, its 1 s throttle, the job registry. */
private fun units() {
  val spec = StreamSpec.parse(
    JSONObject().put("id", "u").put("dest", "/tmp/kodeshread-unit/core.db.tmp").put("compression", "zip")
      .put("sources", JSONArray().put(JSONObject().put("url", "https://h/a.part-01").put("size", 100)).put(JSONObject().put("url", "https://h/a.part-02").put("size", 100)))
      .put("progressOffset", 1000).put("progressTotal", 2000).toString(),
  )
  fun p(phase: String, got: Long, total: Long = 200L, written: Long = 0L, expected: Long = -1L, src: Int = 0, count: Int = 2) =
    StreamProgress("u", phase, got, total, written, expected, src, count, 0, 0L, null)
  val c = StreamingNotificationText.of(spec, p("downloading", 100L, src = 1))
  check("notification: whole-flow percent + Hebrew title", c.title == "מוריד ספרייה… 55%" && c.percent == 55, c)
  check("notification: part + bytes text", c.text == "חלק 2 מתוך 2 · 1 KB / 2 KB", c.text)
  val plain = StreamSpec.parse(JSONObject().put("id", "v").put("dest", "/tmp/x.db").put("notificationTitle", "הורדה").put("sources", JSONArray().put(JSONObject().put("url", "https://h/x.gz"))).toString())
  val unknown = StreamingNotificationText.of(plain, p("downloading", 5L * 1024 * 1024, total = -1L, written = 30L, expected = 120L, count = 1))
  check("notification: unknown total -> extracted / expected", unknown.percent == 25 && unknown.title == "הורדה 25%" && unknown.text == "5 MB", unknown)
  val none = StreamingNotificationText.of(plain, p("downloading", 10L, total = -1L, count = 1))
  check("notification: nothing known -> indeterminate", none.percent == -1 && none.title == "הורדה", none)
  check("notification: waiting / retrying / verifying titles",
    StreamingNotificationText.of(spec, p("waiting_for_network", 1L)).title == "ממתין לחיבור לרשת…" &&
      StreamingNotificationText.of(spec, p("retrying", 1L)).title.startsWith("הרשת נותקה זמנית") &&
      StreamingNotificationText.of(spec, p("verifying", 200L)).title == "מאמת את הספרייה…")
  check("notification: GB formatting", StreamingNotificationText.formatBytes(1503238554L) == "1.4 GB" && StreamingNotificationText.formatBytes(0L) == "0 MB")
  var t = 0L
  val th = NotificationThrottle(1000L) { t }
  val allowed = (0..10).count { i -> t = i * 250L; th.allow("downloading") }
  t = 2600L
  check("notification: at most one update per second, phase changes always pass", allowed == 3 && th.allow("verifying"), allowed)
  val d = StreamingDownloader(spec)
  check("jobs: add / duplicate id refused", StreamingJobs.add(spec, d) && !StreamingJobs.add(spec, StreamingDownloader(spec)))
  check("jobs: active paths = dest + <dest>.tmp", StreamingJobs.activePaths() == listOf("/tmp/kodeshread-unit/core.db.tmp", "/tmp/kodeshread-unit/core.db.tmp.tmp"), StreamingJobs.activePaths())
  check("jobs: notification cancel reaches the stream", StreamingJobs.cancelAll("notification") == 1 && d.isCancelled && d.cancelledBy == "notification")
  val r = d.run()
  check("jobs: a cancelled stream reports cancelledBy", r.optString("code") == "cancelled" && r.optString("cancelledBy") == "notification", r)
  check("jobs: remove -> empty (the service stops)", StreamingJobs.remove("u", d) && StreamingJobs.isEmpty && StreamingJobs.activePaths().isEmpty())
}

fun main(args: Array<String>) {
  if (args.firstOrNull() == "--units") return units()
  val jobs = JSONArray(File(args[0]).readText())
  for (i in 0 until jobs.length()) {
    val job = jobs.getJSONObject(i)
    val spec = StreamSpec.parse(job.getJSONObject("spec").toString())
    val cancelAt = job.optLong("cancelAtBytes", -1L)
    val phases = mutableListOf<String>()
    var events = 0
    var lastAt = -1L
    var maxGap = 0L
    val fired = AtomicBoolean(false)
    var offlineChecks = job.optInt("offlineChecks", 0)
    lateinit var downloader: StreamingDownloader
    downloader =
      StreamingDownloader(
        spec,
        onProgress = { p ->
          events++
          if (phases.lastOrNull() != p.phase) phases.add(p.phase)
          val now = System.nanoTime() / 1_000_000L
          if (lastAt >= 0L && p.phase == "downloading") maxGap = maxOf(maxGap, now - lastAt)
          lastAt = now
          if (cancelAt >= 0L && p.bytesWritten >= cancelAt && fired.compareAndSet(false, true)) {
            // cancel from ANOTHER thread, like the JS bridge does
            Thread { downloader.cancel() }.start()
          }
        },
        networkAvailable = {
          if (offlineChecks > 0) {
            offlineChecks--
            false
          } else {
            true
          }
        },
        sleeper = { ms -> Thread.sleep(minOf(ms, 5L)) },
      )
    val result = downloader.run()
    val out = JSONObject().put("id", spec.id).put("result", result).put("phases", JSONArray(phases)).put("events", events).put("maxGapMs", maxGap)
    println(out.toString())
  }
}
