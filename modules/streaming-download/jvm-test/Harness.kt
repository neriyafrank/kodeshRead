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

fun main(args: Array<String>) {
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
