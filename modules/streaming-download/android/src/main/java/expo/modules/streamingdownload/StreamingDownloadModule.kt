package expo.modules.streamingdownload

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * JS bridge of the streaming library download (src/services/streamingDownload.ts):
 *
 *   start(specJson) -> result JSON      resolves when the job ends: { ok: true, bytesDownloaded, bytesWritten } or
 *                                       { ok: false, code, message, source, httpStatus, bytes, expected, attempts, host }
 *                                       (code "cancelled" after cancel()). Never rejects for a download failure.
 *   cancel(id) -> boolean               aborts the HTTP stream; the job deletes `<dest>.tmp` and resolves "cancelled"
 *   isNetworkAvailable()
 *   event onStreamProgress              { id, phase, bytesDownloaded, totalBytes, bytesWritten, expectedBytes,
 *                                         sourceIndex, sourceCount, attempt, delayMs, reason }, every ~200 ms
 *
 * Each job runs on its own background thread (never the JS or UI thread). The process is kept alive by the job
 * foreground service the JS side starts around the job (modules/import-foreground-service, dataSync + WakeLock).
 */
class StreamingDownloadModule : Module() {
  private val jobs = ConcurrentHashMap<String, StreamingDownloader>()
  private val executor: ExecutorService = Executors.newCachedThreadPool { r -> Thread(r, "kodeshread-stream").apply { isDaemon = true } }

  private val context: Context?
    get() = appContext.reactContext?.applicationContext

  override fun definition() = ModuleDefinition {
    Name("StreamingDownload")

    Events(PROGRESS_EVENT)

    AsyncFunction("start") { specJson: String, promise: Promise ->
      val spec =
        try {
          StreamSpec.parse(specJson)
        } catch (e: Exception) {
          promise.reject("ERR_STREAM_SPEC", e.message ?: "invalid stream spec", e)
          return@AsyncFunction
        }
      val job =
        StreamingDownloader(
          spec,
          onProgress = { p -> sendEvent(PROGRESS_EVENT, p.toMap()) },
          networkAvailable = { networkAvailable(context) },
        )
      if (jobs.putIfAbsent(spec.id, job) != null) {
        promise.reject("ERR_STREAM_BUSY", "a streaming download with id ${spec.id} is already running", null)
        return@AsyncFunction
      }
      executor.execute {
        try {
          promise.resolve(job.run().toString())
        } catch (e: Throwable) {
          Log.w(TAG, "streaming download crashed", e)
          promise.reject("ERR_STREAM_ENGINE", e.javaClass.simpleName + ": " + (e.message ?: ""), e)
        } finally {
          jobs.remove(spec.id, job)
        }
      }
    }

    AsyncFunction("cancel") { id: String ->
      val job = jobs[id]
      job?.cancel()
      job != null
    }

    Function("isNetworkAvailable") {
      networkAvailable(context)
    }

    OnDestroy {
      // The JS runtime is going away (reload): stop every stream; each job removes its own temp file.
      for (job in jobs.values) job.cancel()
      executor.shutdown()
    }
  }

  companion object {
    private const val TAG = "StreamingDownload"
    const val PROGRESS_EVENT = "onStreamProgress"

    fun networkAvailable(ctx: Context?): Boolean {
      val cm = ctx?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return true
      return try {
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
      } catch (e: Exception) {
        true
      }
    }
  }
}
