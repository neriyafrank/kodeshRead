package expo.modules.streamingdownload

import org.json.JSONObject
import java.io.File
import java.net.URI

/** One HTTP source of the compressed stream (a whole `.gz` / `.zip` / `.db`, or one `.part-NN` slice of a zip). */
data class StreamSource(
  val url: String,
  /** Exact byte size of this source; -1 when unknown (single-file releases without a manifest). */
  val size: Long,
  /** Lower-case hex SHA-256 of this source's bytes, verified on the fly; null = not checked. */
  val sha256: String?,
  /** Short label for diagnostics (`core_library.db.zip.part-02`). */
  val name: String,
) {
  /**
   * A part already on the device (`file://…/core_library_parts/core_library.db.zip.part-01`): the post-download
   * finalize job (parts downloaded by WorkManager -> SHA-256 -> unzip -> validate) reads it instead of an HTTP body.
   */
  val local: Boolean get() = url.startsWith("file:")
}

/**
 * The streaming job, as built by shared/streamingDownload.js (`buildStreamSpec`) and sent as JSON:
 *
 *   { id, dest, compression: 'gzip' | 'zip' | 'none', sources: [{ url, size, sha256, name }],
 *     sha256, expectedBytes, requireSqliteHeader, progressIntervalMs, validateSqlite }
 *
 * A source URL is http(s) (a release asset) or `file://` (a part already downloaded: the finalize job).
 *
 * The sources are read back to back as ONE compressed byte stream (the parts of a split zip), decompressed on the fly
 * into `<dest>.tmp` and renamed over `dest` once every check passed. `dest` is a `file://` URI or an absolute path.
 */
data class StreamSpec(
  val id: String,
  val dest: File,
  val compression: String,
  val sources: List<StreamSource>,
  /** SHA-256 of the WHOLE compressed stream (all sources concatenated); null = not checked. */
  val sha256: String?,
  /** Exact decompressed size; -1 = unknown. */
  val expectedBytes: Long,
  val requireSqliteHeader: Boolean,
  val progressIntervalMs: Long,
  /** Foreground notification title ("מוריד ספרייה…"). */
  val notificationTitle: String = DEFAULT_TITLE,
  /** The job card's window: compressed bytes of the packages before this stream / of the whole flow (0 = none). */
  val progressOffset: Long = 0L,
  val progressTotal: Long = 0L,
  /** After the rename: `PRAGMA quick_check` of `dest` on this thread (phase "validating"; result `validated`). */
  val validateSqlite: Boolean = false,
) {
  /** Every source is a local file: the post-download finalize job (notification "פורסת את הספרייה… 45%"). */
  val isLocal: Boolean get() = sources.all { it.local }

  /** `<dest>.tmp`: the only file written while the stream runs. */
  val temp: File get() = File(dest.path + TEMP_SUFFIX)

  /** Sum of the source sizes, or -1 when any is unknown. */
  val knownTotalBytes: Long get() = if (sources.all { it.size >= 0L }) sources.sumOf { it.size } else -1L

  companion object {
    const val TEMP_SUFFIX = ".tmp"
    const val DEFAULT_TITLE = "מוריד ספרייה…"
    private val HEX64 = Regex("^[0-9a-f]{64}$")
    private val COMPRESSIONS = setOf("gzip", "zip", "none")

    fun parse(json: String?): StreamSpec {
      require(!json.isNullOrBlank()) { "empty stream spec" }
      val o = JSONObject(json)
      val id = o.optString("id", "").trim()
      require(id.isNotEmpty()) { "stream spec has no id" }
      val compression = o.optString("compression", "none").lowercase()
      require(compression in COMPRESSIONS) { "unsupported compression \"$compression\"" }
      val arr = o.optJSONArray("sources") ?: throw IllegalArgumentException("stream spec has no sources")
      require(arr.length() > 0) { "stream spec has no sources" }
      val sources =
        (0 until arr.length()).map { i ->
          val s = arr.getJSONObject(i)
          val url = s.optString("url", "")
          require(url.startsWith("https://") || url.startsWith("http://") || url.startsWith("file:/")) { "source ${i + 1} has no http(s) or file URL" }
          val size = if (s.has("size") && !s.isNull("size")) s.getLong("size") else -1L
          require(size >= -1L) { "source ${i + 1} has an invalid size" }
          StreamSource(url = url, size = size, sha256 = hexOrNull(s, "sha256"), name = s.optString("name", "").ifEmpty { "source ${i + 1}" })
        }
      return StreamSpec(
        id = id,
        dest = fileOf(o.optString("dest", "")),
        compression = compression,
        sources = sources,
        sha256 = hexOrNull(o, "sha256"),
        expectedBytes = if (o.has("expectedBytes") && !o.isNull("expectedBytes")) o.getLong("expectedBytes") else -1L,
        requireSqliteHeader = o.optBoolean("requireSqliteHeader", true),
        progressIntervalMs = o.optLong("progressIntervalMs", 200L).coerceIn(50L, 5_000L),
        notificationTitle = o.optString("notificationTitle", "").trim().ifEmpty { DEFAULT_TITLE }.take(80),
        progressOffset = o.optLong("progressOffset", 0L).coerceAtLeast(0L),
        progressTotal = o.optLong("progressTotal", 0L).coerceAtLeast(0L),
        validateSqlite = o.optBoolean("validateSqlite", false),
      )
    }

    private fun hexOrNull(o: JSONObject, key: String): String? {
      if (!o.has(key) || o.isNull(key)) return null
      val v = o.getString(key).trim().lowercase()
      if (v.isEmpty()) return null
      require(HEX64.matches(v)) { "\"$key\" is not a SHA-256 hex digest" }
      return v
    }

    /** `file:///data/user/0/.../SQLite/core_library.db.tmp` (percent-encoded) or a plain absolute path -> File. */
    fun fileOf(dest: String): File {
      require(dest.isNotBlank()) { "stream spec has no dest" }
      val f = if (dest.startsWith("file:")) File(URI(dest)) else File(dest)
      require(f.isAbsolute) { "dest must be absolute: $dest" }
      require(!f.path.endsWith(TEMP_SUFFIX + TEMP_SUFFIX)) { "dest must not be a temp file" }
      return f
    }
  }
}
