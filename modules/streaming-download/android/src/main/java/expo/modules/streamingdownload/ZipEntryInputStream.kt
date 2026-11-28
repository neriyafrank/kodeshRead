package expo.modules.streamingdownload

import java.io.EOFException
import java.io.InputStream
import java.util.zip.CRC32
import java.util.zip.DataFormatException
import java.util.zip.Inflater
import java.util.zip.ZipException

/**
 * Forward-only reader of the database entry of a .zip arriving as a stream (no seeking, no central directory, no
 * temp file): local file header -> raw Deflate (Inflater, nowrap) or Stored bytes -> CRC-32 + size check against the
 * header or the trailing data descriptor (bit 3 / ZIP64 sizes both handled).
 *
 * The first `*.db` / `*.sqlite` / `*.sqlite3` entry is the library (the same rule as shared/release.js); entries before
 * it (a directory, a README) are inflated into a scratch buffer and skipped. After that entry the stream reports EOF;
 * the caller drains the source (central directory) so the archive's SHA-256 covers every byte.
 *
 * Own parser instead of java.util.zip.ZipInputStream: no dependency on how a platform version handles ZIP64 local
 * headers, and an explicit CRC check of the one entry that matters.
 */
class ZipEntryInputStream(private val src: InputStream) : InputStream() {
  private class Entry(val name: String, val flags: Int, val method: Int, val crc: Long, val csize: Long, val usize: Long, val zip64: Boolean)

  private val inBuf = ByteArray(SourceInputStream.BUFFER_BYTES)
  private var inPos = 0
  private var inLen = 0
  private val inflater = Inflater(true)
  private val crc = CRC32()
  private var entry: Entry? = null
  private var storedLeft = 0L
  private var produced = 0L
  private var done = false
  private val one = ByteArray(1)

  /** Name of the entry being extracted (null before its header was read). */
  var entryName: String? = null
    private set

  override fun read(): Int {
    val n = read(one, 0, 1)
    return if (n < 0) -1 else one[0].toInt() and 0xff
  }

  override fun read(b: ByteArray, off: Int, len: Int): Int {
    if (len == 0) return 0
    if (done) return -1
    var e = entry
    while (e == null) {
      val next = openEntry() ?: throw ZipException("the .zip contains no .db file")
      if (isDatabase(next.name)) {
        e = next
        entry = next
        entryName = next.name
        crc.reset()
        inflater.reset()
        storedLeft = next.csize
        produced = 0L
      } else {
        skipEntry(next)
      }
    }
    val n = if (e.method == METHOD_DEFLATED) inflate(b, off, len) else stored(b, off, len)
    if (n > 0) {
      crc.update(b, off, n)
      produced += n
      return n
    }
    checkEntryEnd(e, crc.value, produced)
    done = true
    inflater.end()
    return -1
  }

  override fun close() {
    src.close()
  }

  // --- raw input -------------------------------------------------------------------------------------------------

  private fun fill(): Boolean {
    if (inPos < inLen) return true
    inPos = 0
    inLen = 0
    while (true) {
      val n = src.read(inBuf, 0, inBuf.size)
      if (n < 0) return false
      if (n > 0) {
        inLen = n
        return true
      }
    }
  }

  private fun readByte(): Int {
    if (!fill()) throw EOFException("truncated .zip")
    return inBuf[inPos++].toInt() and 0xff
  }

  private fun readLE(bytes: Int): Long {
    var v = 0L
    for (i in 0 until bytes) v = v or (readByte().toLong() shl (8 * i))
    return v
  }

  private fun readBytes(n: Int): ByteArray {
    val out = ByteArray(n)
    var at = 0
    while (at < n) {
      if (!fill()) throw EOFException("truncated .zip header")
      val k = minOf(n - at, inLen - inPos)
      System.arraycopy(inBuf, inPos, out, at, k)
      inPos += k
      at += k
    }
    return out
  }

  // --- entries ---------------------------------------------------------------------------------------------------

  /** The next local file header, or null at the central directory / end of the archive. */
  private fun openEntry(): Entry? {
    val sig = readLE(4)
    if (sig == CENTRAL_SIG || sig == END_SIG) return null
    if (sig != LOCAL_SIG) throw ZipException(String.format("not a .zip local file header (0x%08x)", sig))
    readLE(2) // version needed
    val flags = readLE(2).toInt()
    val method = readLE(2).toInt()
    readLE(4) // mod time + date
    val crc = readLE(4)
    var csize = readLE(4)
    var usize = readLE(4)
    val nameLen = readLE(2).toInt()
    val extraLen = readLE(2).toInt()
    val name = String(readBytes(nameLen), Charsets.UTF_8)
    val extra = readBytes(extraLen)
    var zip64 = false
    var at = 0
    while (at + 4 <= extra.size) {
      val id = le(extra, at, 2).toInt()
      val size = le(extra, at + 2, 2).toInt()
      if (id == ZIP64_EXTRA) {
        zip64 = true
        var p = at + 4
        if (usize == 0xFFFFFFFFL && p + 8 <= at + 4 + size) {
          usize = le(extra, p, 8)
          p += 8
        }
        if (csize == 0xFFFFFFFFL && p + 8 <= at + 4 + size) csize = le(extra, p, 8)
      }
      at += 4 + size
    }
    if (flags and FLAG_ENCRYPTED != 0) throw ZipException("encrypted .zip entries are not supported")
    if (method != METHOD_STORED && method != METHOD_DEFLATED) throw ZipException("unsupported .zip compression method $method")
    if (method == METHOD_STORED && flags and FLAG_DESCRIPTOR != 0 && csize == 0L) throw ZipException("stored .zip entry without a size")
    return Entry(name, flags, method, crc, csize, usize, zip64)
  }

  private fun skipEntry(e: Entry) {
    val sum = CRC32()
    val scratch = ByteArray(SourceInputStream.BUFFER_BYTES)
    var total = 0L
    inflater.reset()
    storedLeft = e.csize
    while (true) {
      val n = if (e.method == METHOD_DEFLATED) inflate(scratch, 0, scratch.size) else stored(scratch, 0, scratch.size)
      if (n <= 0) break
      sum.update(scratch, 0, n)
      total += n
    }
    checkEntryEnd(e, sum.value, total)
  }

  private fun inflate(b: ByteArray, off: Int, len: Int): Int {
    while (true) {
      if (inflater.finished()) {
        // Give the bytes after the compressed data back (data descriptor / next header / central directory).
        inPos = inLen - inflater.remaining
        return 0
      }
      if (inflater.needsInput()) {
        if (!fill()) throw EOFException("truncated .zip entry")
        inflater.setInput(inBuf, inPos, inLen - inPos)
        inPos = inLen
      }
      val n =
        try {
          inflater.inflate(b, off, len)
        } catch (e: DataFormatException) {
          throw ZipException("corrupt Deflate data: ${e.message}")
        }
      if (n > 0) return n
      if (inflater.needsDictionary()) throw ZipException("Deflate preset dictionaries are not supported")
    }
  }

  private fun stored(b: ByteArray, off: Int, len: Int): Int {
    if (storedLeft <= 0L) return 0
    if (!fill()) throw EOFException("truncated .zip entry")
    val k = minOf(storedLeft, minOf(len, inLen - inPos).toLong()).toInt()
    System.arraycopy(inBuf, inPos, b, off, k)
    inPos += k
    storedLeft -= k
    return k
  }

  /** CRC-32 + uncompressed size of a finished entry, from its header or its data descriptor. */
  private fun checkEntryEnd(e: Entry, gotCrc: Long, gotSize: Long) {
    var expectCrc = e.crc
    var expectSize = e.usize
    if (e.flags and FLAG_DESCRIPTOR != 0) {
      val first = readLE(4)
      expectCrc = if (first == DESCRIPTOR_SIG) readLE(4) else first
      if (e.zip64) {
        readLE(8)
        expectSize = readLE(8)
      } else {
        readLE(4)
        expectSize = readLE(4)
      }
    }
    if (gotCrc != expectCrc) throw ZipException(String.format("CRC-32 mismatch in %s (0x%08x, expected 0x%08x)", e.name, gotCrc, expectCrc))
    if (gotSize != expectSize && (gotSize and 0xFFFFFFFFL) != expectSize) throw ZipException("${e.name}: extracted $gotSize bytes, the .zip says $expectSize")
  }

  companion object {
    private const val LOCAL_SIG = 0x04034b50L
    private const val CENTRAL_SIG = 0x02014b50L
    private const val END_SIG = 0x06054b50L
    private const val DESCRIPTOR_SIG = 0x08074b50L
    private const val ZIP64_EXTRA = 0x0001
    private const val FLAG_ENCRYPTED = 0x1
    private const val FLAG_DESCRIPTOR = 0x8
    private const val METHOD_STORED = 0
    private const val METHOD_DEFLATED = 8

    /** The library entry: the first *.db / *.sqlite / *.sqlite3 file (shared/release.js picks the same one). */
    fun isDatabase(name: String): Boolean {
      if (name.endsWith("/")) return false
      val n = name.lowercase()
      return n.endsWith(".db") || n.endsWith(".sqlite") || n.endsWith(".sqlite3")
    }

    private fun le(a: ByteArray, at: Int, bytes: Int): Long {
      var v = 0L
      for (i in 0 until bytes) v = v or ((a[at + i].toLong() and 0xff) shl (8 * i))
      return v
    }
  }
}
