package expo.modules.streamingdownload

import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import java.net.URI
import java.net.HttpURLConnection
import java.net.MalformedURLException
import java.net.URL
import java.security.MessageDigest

/** A transient state change of the stream (shown as "ממתין לחיבור לרשת…" / "מנסה להמשיך…" in the job card). */
data class StreamState(val phase: String, val attempt: Int = 0, val delayMs: Long = 0L, val reason: String? = null)

/**
 * The compressed byte stream of a job: its HTTP sources read back to back as ONE InputStream, so the decoder on top of
 * it (GZIPInputStream / [ZipEntryInputStream]) never knows the archive was split into release parts.
 *
 *  - Redirects (GitHub release asset -> signed CDN URL) are followed by hand, so a `Range` header reaches every hop.
 *  - Nothing is buffered beyond the caller's read buffer: constant memory whatever the archive size.
 *  - A dropped connection (reset, timeout, short body, 5xx / 408 / 429) is continued IN PLACE with
 *    `Range: bytes=<offset>-`: the decoder above keeps its state and simply receives the next bytes. A server that
 *    ignores Range (HTTP 200) has the bytes already consumed skipped. Backoff 2 s, 4 s ... 30 s; [maxAttempts]
 *    consecutive attempts without a new byte (any progress refills the budget); offline = waiting, not an attempt.
 *  - SHA-256 of every source and of the whole stream is computed on the fly and checked at each source's end / the
 *    end of the stream ([StreamError] `checksum`); exact source sizes are enforced (`size`).
 *  - [abort] (another thread) disconnects the current request so a blocked read returns at once.
 */
class SourceInputStream(
  private val sources: List<StreamSource>,
  private val wholeSha256: String?,
  private val isCancelled: () -> Boolean,
  private val networkAvailable: () -> Boolean = { true },
  private val sleeper: (Long) -> Unit = { Thread.sleep(it) },
  private val onState: (StreamState) -> Unit = {},
  private val maxAttempts: Int = MAX_ATTEMPTS,
  private val backoffBaseMs: Long = 2_000L,
) : InputStream() {
  @Volatile private var connection: HttpURLConnection? = null
  private var body: InputStream? = null
  /** Source offset where the current body ends (Content-Length / Content-Range), -1 when the server did not say. */
  private var bodyEnd = -1L
  private var index = 0
  private var offset = 0L
  private var failures = 0
  private var finished = false
  private val whole: MessageDigest? = wholeSha256?.let { MessageDigest.getInstance("SHA-256") }
  private var part: MessageDigest? = digestFor(0)
  private val one = ByteArray(1)

  /** Compressed bytes received so far (all sources; skipped bytes of a Range-less resend are not counted twice). */
  @Volatile var bytesRead = 0L
    private set

  /** Content-Length of a source of unknown size (single-file release without a manifest), for the progress total. */
  @Volatile var discoveredTotal = -1L
    private set

  /** Connections continued after a drop (diagnostics, self-tests). */
  @Volatile var reconnects = 0
    private set

  /** Host of the last hop (the CDN after a redirect), never its signed query string. */
  @Volatile var host: String? = null
    private set

  /** 0-based index of the source being read (the last one once the stream is complete). */
  val sourceIndex: Int get() = index.coerceAtMost(sources.size - 1)

  fun abort() {
    try {
      connection?.disconnect()
    } catch (e: Exception) {
      // already closed
    }
  }

  override fun read(): Int {
    val n = read(one, 0, 1)
    return if (n < 0) -1 else one[0].toInt() and 0xff
  }

  override fun read(b: ByteArray, off: Int, len: Int): Int {
    if (len == 0) return 0
    while (true) {
      if (isCancelled()) throw StreamCancelled()
      if (index >= sources.size) {
        finish()
        return -1
      }
      val s = sources[index]
      if (s.size >= 0L && offset >= s.size) {
        endSource(s)
        continue
      }
      var input = body
      if (input == null) {
        if (!(if (s.local) openLocal(s) else connect(s))) continue
        input = body ?: continue
      }
      // Never read past a source's end: the next source's bytes come from its own request.
      val want = if (s.size >= 0L) minOf(len.toLong(), s.size - offset).toInt() else len
      val n =
        try {
          input.read(b, off, want)
        } catch (e: StreamError) {
          throw e
        } catch (e: IOException) {
          if (isCancelled()) throw StreamCancelled()
          closeConnection()
          // A local part has no network to wait for: a read error is a disk failure.
          if (s.local) throw StreamError("disk", "cannot read ${s.name}: ${e.message ?: e.javaClass.simpleName}", s.name, bytes = offset, expected = s.size, host = LOCAL_HOST)
          transient(s, e.message ?: e.javaClass.simpleName)
          continue
        }
      if (n < 0) {
        if (s.local && s.size >= 0L && offset < s.size) {
          closeConnection()
          throw StreamError("size", "${s.name} ended at $offset of ${s.size} bytes", s.name, bytes = offset, expected = s.size, host = LOCAL_HOST)
        }
        val end = if (s.size >= 0L) s.size else bodyEnd // read before closeConnection() resets it
        closeConnection()
        if (end < 0L || offset >= end) {
          endSource(s) // unknown size and no length announced: the end of the body is the end of the source
          continue
        }
        // Some stacks report a connection closed before Content-Length as a clean EOF: still a drop.
        transient(s, "short body ($offset of $end bytes)")
        continue
      }
      if (n == 0) continue
      whole?.update(b, off, n)
      part?.update(b, off, n)
      offset += n
      bytesRead += n
      failures = 0 // progress refills the retry budget: a flaky link is never abandoned
      return n
    }
  }

  /** Reads the rest of the stream (a zip's central directory, a gzip trailer's tail) so every check runs. */
  fun drain() {
    val buf = ByteArray(BUFFER_BYTES)
    while (read(buf, 0, buf.size) >= 0) Unit
  }

  override fun close() {
    closeConnection()
  }

  private fun digestFor(i: Int): MessageDigest? = if (i < sources.size && sources[i].sha256 != null) MessageDigest.getInstance("SHA-256") else null

  private fun endSource(s: StreamSource) {
    closeConnection()
    val p = part
    if (p != null && s.sha256 != null) {
      val got = hex(p.digest())
      if (got != s.sha256) throw StreamError("checksum", "SHA-256 mismatch ($got)", s.name, bytes = offset, expected = s.size, host = host)
    }
    index++
    offset = 0L
    failures = 0
    part = digestFor(index)
  }

  private fun finish() {
    if (finished) return
    finished = true
    val w = whole ?: return
    val got = hex(w.digest())
    if (got != wholeSha256) throw StreamError("checksum", "SHA-256 of the whole archive mismatch ($got)", "archive", bytes = bytesRead, host = host)
  }

  /**
   * A part already on the device (the finalize job): opened at the current offset. Missing or wrong-sized = fatal
   * (`disk` / `size`): the JS controller verified it moments ago, so anything else is a real storage problem.
   */
  private fun openLocal(s: StreamSource): Boolean {
    val f =
      try {
        File(URI(s.url))
      } catch (e: Exception) {
        throw StreamError("disk", "bad file URL: ${e.message}", s.name)
      }
    if (!f.isFile) throw StreamError("disk", "${s.name} is missing on the device", s.name, host = LOCAL_HOST)
    val len = f.length()
    if (s.size >= 0L && len != s.size) throw StreamError("size", "${s.name} is $len bytes on the device", s.name, bytes = len, expected = s.size, host = LOCAL_HOST)
    val input =
      try {
        FileInputStream(f)
      } catch (e: IOException) {
        throw StreamError("disk", "cannot open ${s.name}: ${e.message}", s.name, host = LOCAL_HOST)
      }
    try {
      if (offset > 0L) skipFully(input, offset)
    } catch (e: IOException) {
      input.close()
      throw StreamError("disk", "cannot seek ${s.name}: ${e.message}", s.name, host = LOCAL_HOST)
    }
    host = LOCAL_HOST
    bodyEnd = len
    body = input
    return true
  }

  /** One HTTP exchange; true when a body is ready to read. Throws [StreamError] when fatal; retries when transient. */
  private fun connect(s: StreamSource): Boolean {
    var conn: HttpURLConnection
    var url: URL
    try {
      url = URL(s.url)
    } catch (e: MalformedURLException) {
      throw StreamError("http", "bad URL: ${e.message}", s.name)
    }
    var hops = 0
    try {
      while (true) {
        conn = url.openConnection() as HttpURLConnection
        conn.instanceFollowRedirects = false
        conn.connectTimeout = CONNECT_TIMEOUT_MS
        conn.readTimeout = READ_TIMEOUT_MS
        conn.useCaches = false
        // identity: a transparently gzipped body would break byte offsets and the SHA-256.
        conn.setRequestProperty("Accept-Encoding", "identity")
        conn.setRequestProperty("User-Agent", USER_AGENT)
        if (offset > 0L) conn.setRequestProperty("Range", "bytes=$offset-")
        connection = conn
        if (isCancelled()) throw StreamCancelled()
        val code = conn.responseCode
        if (code in 300..399 && code != 304) {
          val location = conn.getHeaderField("Location")
          conn.disconnect()
          if (location.isNullOrEmpty()) throw StreamError("http", "redirect without Location", s.name, code, host = url.host)
          if (++hops > MAX_REDIRECTS) throw StreamError("http", "too many redirects", s.name, code, host = url.host)
          url = URL(url, location) // the next hop gets the SAME Range header
          continue
        }
        break
      }
      host = url.host
      val code = conn.responseCode
      if (code == 408 || code == 429 || code >= 500) {
        conn.disconnect()
        throw IOException("HTTP $code")
      }
      if (code == 416) throw StreamError("range", "HTTP 416 at offset $offset", s.name, code, offset, s.size, host = host)
      if (code != 200 && code != 206) throw StreamError("http", null, s.name, code, offset, s.size, host = host)
      val input = conn.inputStream
      if (code == 206) {
        val range = parseContentRange(conn.getHeaderField("Content-Range"))
        val start = range?.first ?: offset
        val total = range?.second ?: -1L
        if (s.size >= 0L && total >= 0L && total != s.size) throw StreamError("size", "Content-Range total $total", s.name, code, offset, s.size, host = host)
        if (start != offset) throw StreamError("range", "Content-Range starts at $start, expected $offset", s.name, code, offset, s.size, host = host)
        val length = conn.getHeaderField("Content-Length")?.trim()?.toLongOrNull() ?: -1L
        bodyEnd = if (total >= 0L) total else if (length >= 0L) offset + length else -1L
      } else {
        val length = conn.getHeaderField("Content-Length")?.trim()?.toLongOrNull() ?: -1L
        if (s.size >= 0L && length >= 0L && length != s.size) throw StreamError("size", "Content-Length $length", s.name, code, offset, s.size, host = host)
        if (s.size < 0L && sources.size == 1 && length >= 0L) discoveredTotal = length
        bodyEnd = length
        // The server ignored Range (or a proxy stripped it): skip what the decoder already has.
        if (offset > 0L) skipFully(input, offset)
      }
      body = input
      return true
    } catch (e: StreamError) {
      closeConnection()
      throw e
    } catch (e: StreamCancelled) {
      closeConnection()
      throw e
    } catch (e: IOException) {
      closeConnection()
      if (isCancelled()) throw StreamCancelled()
      transient(s, e.message ?: e.javaClass.simpleName)
      return false
    }
  }

  private fun skipFully(input: InputStream, n: Long) {
    val scratch = ByteArray(BUFFER_BYTES)
    var left = n
    while (left > 0L) {
      if (isCancelled()) throw StreamCancelled()
      val k = input.read(scratch, 0, minOf(left, scratch.size.toLong()).toInt())
      if (k < 0) throw IOException("short body while skipping to $n")
      left -= k
    }
  }

  /** A transient failure: wait for the network, or back off and let the read loop reconnect with Range. */
  private fun transient(s: StreamSource, reason: String) {
    if (isCancelled()) throw StreamCancelled()
    if (!networkAvailable()) {
      onState(StreamState(PHASE_WAITING, reason = reason))
      while (!isCancelled() && !networkAvailable()) sleeper(500L)
      if (isCancelled()) throw StreamCancelled()
      reconnects++
      onState(StreamState(PHASE_DOWNLOADING))
      return
    }
    if (failures >= maxAttempts) throw StreamError("network", reason, s.name, bytes = offset, expected = s.size, attempts = failures + 1, host = host)
    val delay = backoffMs(failures, backoffBaseMs)
    failures++
    reconnects++
    onState(StreamState(PHASE_RETRYING, failures, delay, reason))
    var left = delay
    while (left > 0L && !isCancelled()) {
      sleeper(minOf(250L, left))
      left -= 250L
    }
    if (isCancelled()) throw StreamCancelled()
    onState(StreamState(PHASE_DOWNLOADING))
  }

  private fun closeConnection() {
    try {
      body?.close()
    } catch (e: IOException) {
      // the connection is going away anyway
    }
    body = null
    bodyEnd = -1L
    try {
      connection?.disconnect()
    } catch (e: Exception) {
      // already closed
    }
    connection = null
  }

  companion object {
    const val MAX_ATTEMPTS = 8
    /** `host` of a local part in diagnostics. */
    const val LOCAL_HOST = "device"
    const val PHASE_DOWNLOADING = "downloading"
    const val PHASE_RETRYING = "retrying"
    const val PHASE_WAITING = "waiting_for_network"
    private const val MAX_REDIRECTS = 10
    private const val CONNECT_TIMEOUT_MS = 30_000
    private const val READ_TIMEOUT_MS = 60_000
    const val BUFFER_BYTES = 64 * 1024
    private const val USER_AGENT = "KerenZavit-streaming-download/1.0 (Android)"

    /** 2 s, 4 s, 8 s, 16 s, 30 s, 30 s, ... (shared/cloudDownload.js backoffDelayMs). */
    fun backoffMs(attempt: Int, baseMs: Long = 2_000L): Long = minOf(30_000L, baseMs shl attempt.coerceIn(0, 10))

    /** `bytes 100-999/1000` -> (100, 1000); total -1 for `*`; null when absent / unparsable. */
    fun parseContentRange(value: String?): Pair<Long, Long>? {
      if (value == null) return null
      val m = Regex("""^\s*bytes\s+(\d+)-(\d+)/(\d+|\*)\s*$""", RegexOption.IGNORE_CASE).find(value) ?: return null
      val start = m.groupValues[1].toLongOrNull() ?: return null
      val total = if (m.groupValues[3] == "*") -1L else (m.groupValues[3].toLongOrNull() ?: -1L)
      return Pair(start, total)
    }

    fun hex(bytes: ByteArray): String {
      val sb = StringBuilder(bytes.size * 2)
      for (b in bytes) {
        val v = b.toInt() and 0xff
        sb.append(HEX[v ushr 4]).append(HEX[v and 0x0f])
      }
      return sb.toString()
    }

    private val HEX = "0123456789abcdef".toCharArray()
  }
}
