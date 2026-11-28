package expo.modules.streamingdownload

import java.util.concurrent.ConcurrentHashMap

/**
 * The streams running in this process, shared by the JS bridge (start / cancel / activeDownloads) and the foreground
 * service (its notification's "ביטול"). No android.* imports: the JVM harness checks it.
 */
object StreamingJobs {
  class Entry(val spec: StreamSpec, val downloader: StreamingDownloader)

  private val jobs = ConcurrentHashMap<String, Entry>()

  /** false when a stream with this id already runs. */
  fun add(spec: StreamSpec, downloader: StreamingDownloader): Boolean = jobs.putIfAbsent(spec.id, Entry(spec, downloader)) == null

  /** Removes the job; true when no stream is left (the foreground service can stop). */
  fun remove(id: String, downloader: StreamingDownloader): Boolean {
    val e = jobs[id]
    if (e != null && e.downloader === downloader) jobs.remove(id, e)
    return jobs.isEmpty()
  }

  fun cancel(id: String, by: String): Boolean {
    val e = jobs[id] ?: return false
    e.downloader.cancel(by)
    return true
  }

  fun cancelAll(by: String): Int {
    var n = 0
    for (e in jobs.values) {
      e.downloader.cancel(by)
      n++
    }
    return n
  }

  val isEmpty: Boolean get() = jobs.isEmpty()

  /**
   * Absolute paths of the files the running streams own: each `dest` and its `<dest>.tmp`. The startup cleanup of
   * orphaned temp files (src/services/streamingDownload.ts) never deletes these.
   */
  fun activePaths(): List<String> = jobs.values.flatMap { listOf(it.spec.dest.path, it.spec.temp.path) }
}
