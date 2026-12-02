package expo.modules.streamingdownload

import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.zip.GZIPInputStream

/**
 * Verdict of the native `PRAGMA quick_check` of a staged database: ok = true (passed), false (SQLite reported problems)
 * or null (could not run here, e.g. the system SQLite cannot read the schema). Only `true` lets JS skip its own check.
 */
data class SqliteVerdict(val ok: Boolean?, val detail: String?)

/** One throttled progress report (sent to JS as the `onStreamProgress` event). */
data class StreamProgress(
  val id: String,
  val phase: String,
  /** Compressed bytes received (all sources). */
  val bytesDownloaded: Long,
  /** Compressed total: the manifest's sizes, else the server's Content-Length; -1 when unknown. */
  val totalBytes: Long,
  /** Decompressed bytes written to `<dest>.tmp`. */
  val bytesWritten: Long,
  val expectedBytes: Long,
  val sourceIndex: Int,
  val sourceCount: Int,
  val attempt: Int,
  val delayMs: Long,
  val reason: String?,
) {
  fun toMap(): Map<String, Any?> =
    mapOf(
      "id" to id,
      "phase" to phase,
      "bytesDownloaded" to bytesDownloaded.toDouble(),
      "totalBytes" to totalBytes.toDouble(),
      "bytesWritten" to bytesWritten.toDouble(),
      "expectedBytes" to expectedBytes.toDouble(),
      "sourceIndex" to sourceIndex,
      "sourceCount" to sourceCount,
      "attempt" to attempt,
      "delayMs" to delayMs.toDouble(),
      "reason" to reason,
    )
}

/**
 * One streaming job: HTTP sources -> decoder (gzip / zip / none) -> `<dest>.tmp` -> checks -> atomic rename to `dest`.
 *
 *   - The compressed archive is never written to disk and never held in memory: one 64 KB buffer moves the bytes from
 *     the decoder to the output file (plus the decoder's own fixed window). RAM stays constant for any archive size.
 *   - Checks before the rename: the SHA-256 of every source and of the whole archive (on the fly, [SourceInputStream]),
 *     the archive's own integrity (gzip trailer CRC / ISIZE, zip entry CRC-32 + size), the exact decompressed size
 *     (`expectedBytes`) and the SQLite header (`SQLite format 3\0`, checked on the first 16 bytes: a wrong file fails
 *     at once instead of after gigabytes).
 *   - `<dest>.tmp` is fsynced, then renamed over `dest` (rename(2): atomic on the same file system). `dest` is never
 *     touched before that, so a failure or a cancellation leaves the previous file intact.
 *   - Any failure or [cancel] deletes `<dest>.tmp`: no corrupted file and no wasted storage is left behind.
 *
 * Runs on the caller's (background) thread; [cancel] may be called from any thread.
 */
class StreamingDownloader(
  private val spec: StreamSpec,
  private val onProgress: (StreamProgress) -> Unit = {},
  private val networkAvailable: () -> Boolean = { true },
  private val clock: () -> Long = { System.nanoTime() / 1_000_000L },
  private val sleeper: (Long) -> Unit = { Thread.sleep(it) },
  private val maxAttempts: Int = SourceInputStream.MAX_ATTEMPTS,
  private val backoffBaseMs: Long = 2_000L,
  /** `spec.validateSqlite`: the integrity check run on `dest` after the rename (SqliteValidator on Android). */
  private val validator: ((File) -> SqliteVerdict)? = null,
) {
  @Volatile private var cancelled = false
  /** Who cancelled: "js" (the app's ביטול), "notification" (the notification's ביטול), "shutdown" (JS reload). */
  @Volatile var cancelledBy: String? = null
    private set
  @Volatile private var source: SourceInputStream? = null
  private var state = StreamState(SourceInputStream.PHASE_DOWNLOADING)
  private var written = 0L
  private var lastEmit = Long.MIN_VALUE

  val isCancelled: Boolean get() = cancelled

  fun cancel(by: String = "js") {
    if (cancelledBy == null) cancelledBy = by
    cancelled = true
    source?.abort()
  }

  private fun cancelledResult(): JSONObject = JSONObject().put("ok", false).put("code", "cancelled").put("message", "cancelled").put("cancelledBy", cancelledBy ?: "js")

  fun run(): JSONObject {
    val tmp = spec.temp
    val dest = spec.dest
    var src: SourceInputStream? = null
    try {
      dest.parentFile?.mkdirs()
      if (tmp.exists() && !tmp.delete()) throw StreamError("disk", "cannot remove a stale ${tmp.name}")
      val s =
        SourceInputStream(
          spec.sources,
          spec.sha256,
          isCancelled = { cancelled },
          networkAvailable = networkAvailable,
          sleeper = sleeper,
          onState = { st ->
            state = st
            emit(force = true)
          },
          maxAttempts = maxAttempts,
          backoffBaseMs = backoffBaseMs,
        )
      src = s
      source = s
      if (cancelled) throw StreamCancelled()
      emit(force = true)
      s.use { stream(it, tmp) }
      if (cancelled) throw StreamCancelled()
      install(tmp, dest)
      val verdict = validate(dest)
      state = StreamState(PHASE_COMPLETED)
      emit(force = true)
      return result(true, null, s).also { o ->
        if (verdict != null) o.put("validated", verdict.ok == true).put("validation", verdict.detail ?: JSONObject.NULL)
      }
    } catch (e: StreamCancelled) {
      cleanup(tmp)
      return cancelledResult()
    } catch (e: StreamError) {
      cleanup(tmp)
      if (cancelled) return cancelledResult()
      return result(false, e, src)
    } catch (e: Throwable) {
      cleanup(tmp)
      if (cancelled) return cancelledResult()
      val code = if (e is IOException && isDiskError(e)) "disk" else "engine"
      return result(false, StreamError(code, e.javaClass.simpleName + ": " + (e.message ?: "")), src)
    } finally {
      source = null
    }
  }

  /** Decodes the whole stream into `tmp` (fsynced) and runs every integrity check. */
  private fun stream(s: SourceInputStream, tmp: File) {
    val decoded: InputStream =
      when (spec.compression) {
        "gzip" -> openDecoder { GZIPInputStream(s, SourceInputStream.BUFFER_BYTES) }
        "zip" -> ZipEntryInputStream(s)
        else -> s
      }
    val out =
      try {
        FileOutputStream(tmp)
      } catch (e: IOException) {
        throw StreamError("disk", e.message)
      }
    try {
      val buf = ByteArray(SourceInputStream.BUFFER_BYTES)
      val head = ByteArray(SQLITE_HEADER.size)
      var headLen = 0
      var sinceSync = 0L
      while (true) {
        val n =
          try {
            decoded.read(buf)
          } catch (e: StreamError) {
            throw e
          } catch (e: StreamCancelled) {
            throw e
          } catch (e: IOException) {
            if (cancelled) throw StreamCancelled()
            throw StreamError("format", "the archive is corrupt: ${e.message}", bytes = s.bytesRead, host = s.host)
          }
        if (n < 0) break
        if (n == 0) continue
        if (cancelled) throw StreamCancelled()
        if (spec.requireSqliteHeader && headLen < head.size) {
          val k = minOf(n, head.size - headLen)
          System.arraycopy(buf, 0, head, headLen, k)
          headLen += k
          if (headLen == head.size && !head.contentEquals(SQLITE_HEADER)) throw StreamError("format", "the extracted file is not a SQLite database", bytes = s.bytesRead)
        }
        if (spec.expectedBytes >= 0L && written + n > spec.expectedBytes) {
          throw StreamError("size", "the extracted database is larger than expected", "database", bytes = written + n, expected = spec.expectedBytes)
        }
        try {
          out.write(buf, 0, n)
        } catch (e: IOException) {
          throw StreamError("disk", e.message, "database", bytes = written, expected = spec.expectedBytes)
        }
        written += n
        sinceSync += n
        if (sinceSync >= SYNC_BYTES) {
          // Bounded dirty pages: the kernel never has to hold gigabytes of unwritten data.
          syncQuietly(out)
          sinceSync = 0L
        }
        emit(force = false)
      }
      if (spec.requireSqliteHeader && headLen < head.size) throw StreamError("format", "the extracted file is not a SQLite database ($written bytes)", bytes = s.bytesRead)
      state = StreamState(PHASE_VERIFYING)
      emit(force = true)
      s.drain() // the rest of the archive: every source size / SHA-256 and the whole-archive SHA-256 are checked
      if (spec.expectedBytes >= 0L && written != spec.expectedBytes) {
        throw StreamError("size", "extracted $written bytes instead of ${spec.expectedBytes}", "database", bytes = written, expected = spec.expectedBytes)
      }
      try {
        out.flush()
        out.fd.sync()
      } catch (e: IOException) {
        throw StreamError("disk", e.message, "database", bytes = written)
      }
    } finally {
      try {
        out.close()
      } catch (e: IOException) {
        // flushed and synced above, or failing anyway
      }
    }
  }

  /**
   * `PRAGMA quick_check` of the staged database on this (background) thread, inside the foreground service: the
   * longest step after the transfer for a multi-GB library, so it must not depend on the JS thread. Never fails the
   * job: a non-ok or unavailable verdict only means JS runs its own check (expo-sqlite) before installing.
   */
  private fun validate(dest: File): SqliteVerdict? {
    val v = validator ?: return null
    if (!spec.validateSqlite) return null
    state = StreamState(PHASE_VALIDATING)
    emit(force = true)
    return try {
      v(dest)
    } catch (e: Throwable) {
      SqliteVerdict(null, e.javaClass.simpleName + ": " + (e.message ?: ""))
    }
  }

  /** GZIPInputStream reads the header in its constructor: a network error there is the stream's, not a format error. */
  private fun openDecoder(open: () -> InputStream): InputStream =
    try {
      open()
    } catch (e: StreamError) {
      throw e
    } catch (e: StreamCancelled) {
      throw e
    } catch (e: IOException) {
      if (cancelled) throw StreamCancelled()
      throw StreamError("format", "not a gzip stream: ${e.message}")
    }

  /** Atomic replace: rename(2) on the same directory swaps `dest` in one step (readers see the old or the new file). */
  private fun install(tmp: File, dest: File) {
    if (tmp.renameTo(dest)) return
    // Some file systems refuse to rename over an existing file: remove it, then rename (still never a partial dest).
    if (dest.exists() && !dest.delete()) throw StreamError("disk", "cannot replace ${dest.name}")
    if (!tmp.renameTo(dest)) throw StreamError("disk", "rename of ${tmp.name} to ${dest.name} failed")
  }

  private fun cleanup(tmp: File) {
    try {
      if (tmp.exists()) tmp.delete()
    } catch (e: Exception) {
      // best effort; the JS side removes leftovers before the next run
    }
  }

  private fun emit(force: Boolean) {
    val s = source ?: return
    val now = clock()
    if (!force && lastEmit != Long.MIN_VALUE && now - lastEmit < spec.progressIntervalMs) return
    lastEmit = now
    val total = spec.knownTotalBytes.takeIf { it >= 0L } ?: s.discoveredTotal
    try {
      onProgress(
        StreamProgress(spec.id, state.phase, s.bytesRead, total, written, spec.expectedBytes, s.sourceIndex, spec.sources.size, state.attempt, state.delayMs, state.reason),
      )
    } catch (e: Exception) {
      // a listener failure (bridge gone) never stops the transfer
    }
  }

  private fun result(ok: Boolean, e: StreamError?, s: SourceInputStream?): JSONObject {
    val o = JSONObject().put("ok", ok).put("bytesDownloaded", s?.bytesRead ?: 0L).put("bytesWritten", written).put("reconnects", s?.reconnects ?: 0)
    if (e != null) {
      o.put("code", e.code)
      o.put("message", e.reason ?: e.code)
      o.put("source", e.source ?: JSONObject.NULL)
      o.put("httpStatus", e.httpStatus)
      o.put("bytes", if (e.bytes >= 0L) e.bytes else JSONObject.NULL)
      o.put("expected", if (e.expected >= 0L) e.expected else JSONObject.NULL)
      o.put("attempts", e.attempts)
      o.put("host", e.host ?: s?.host ?: JSONObject.NULL)
    }
    return o
  }

  companion object {
    const val PHASE_VERIFYING = "verifying"
    const val PHASE_VALIDATING = "validating"
    const val PHASE_COMPLETED = "completed"
    private const val SYNC_BYTES = 32L * 1024 * 1024
    private val SQLITE_HEADER = "SQLite format 3\u0000".toByteArray(Charsets.US_ASCII)

    private fun isDiskError(e: IOException): Boolean = Regex("ENOSPC|No space left|EROFS|EACCES|EIO", RegexOption.IGNORE_CASE).containsMatchIn(e.message ?: "")

    private fun syncQuietly(out: FileOutputStream) {
      try {
        out.flush()
        out.fd.sync()
      } catch (e: IOException) {
        // the final sync reports a real failure
      }
    }
  }
}
