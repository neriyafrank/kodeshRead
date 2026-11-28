package expo.modules.streamingdownload

import java.io.IOException

/**
 * A fatal stream failure with the fields of the JS diagnostic line (shared/cloudDownload.js formatDiagnostic):
 * `CLOUD_DOWNLOAD_<CODE> · source · HTTP n · bytes / expected · attempts · host · reason`.
 *
 * Codes: http, network, size, range, checksum, format, disk, engine. An IOException, so it passes unchanged through
 * GZIPInputStream / the zip reader that sit between the HTTP stream and the output file.
 */
class StreamError(
  val code: String,
  val reason: String? = null,
  val source: String? = null,
  val httpStatus: Int = 0,
  val bytes: Long = -1L,
  val expected: Long = -1L,
  val attempts: Int = 0,
  val host: String? = null,
) : IOException(reason ?: code)

/** The job was cancelled (JS "ביטול"): the temp file is deleted, nothing else is reported. */
class StreamCancelled : IOException("cancelled")
