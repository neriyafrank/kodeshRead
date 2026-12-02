package expo.modules.streamingdownload

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log

/**
 * The heads-up "הספרייה הותקנה ומוכנה לשימוש" notification, posted natively (no Firebase / server) once a library
 * download has been INSTALLED (the staged database swapped in and reopened), so tapping it opens a ready library. JS
 * ends its library session with outcome "success" only on that path (src/services/librarySession.ts); a cancelled
 * download posts nothing, a failed one "התקנת הספרייה נכשלה" ([showOutcome], its own id).
 *
 * Deliberately separate from the ongoing progress notification ([StreamingNotification]):
 *  - its own channel, IMPORTANCE_HIGH (heads-up, sound), so the silent low-importance progress channel is never reused;
 *  - its own notification id, so stopping the foreground service (which removes the progress notification) does not
 *    dismiss it;
 *  - autoCancel + a content PendingIntent that brings MainActivity to the front.
 * Never throws: without the Android 13+ POST_NOTIFICATIONS permission (or on a dead notification manager) it only logs.
 */
internal object CompletionNotification {
  const val CHANNEL_ID = "library_download_complete"
  const val CHANNEL_NAME = "סיום הורדת ספרייה"
  const val NOTIFICATION_ID = 0x4B43 // "KC": distinct from the progress notification (0x4B53) and the import service (0x4B52)
  const val TITLE = OutcomeText.SUCCESS_TITLE
  /** The failure / "open the app to finish" notification: same channel, its own id (never replaces a success). */
  const val OUTCOME_NOTIFICATION_ID = 0x4B46 // "KF"

  /** Body text for the downloaded tier ("core" | "full"); anything else gets the generic wording. */
  fun bodyFor(tier: String?): String =
    when (tier) {
      "core" -> "ספריית היסוד מוכנה ללימוד גם בלי אינטרנט."
      "full" -> "הספרייה המלאה מוכנה ללימוד גם בלי אינטרנט."
      else -> "הספרייה מוכנה ללימוד גם בלי אינטרנט."
    }

  private fun ensureChannel(manager: NotificationManager) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    val channel = NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH).apply {
      description = "הודעה כשהורדת הספרייה מסתיימת"
      setShowBadge(true)
    }
    manager.createNotificationChannel(channel)
  }

  private fun hasPermission(context: Context): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
      context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

  /** Tapping it launches / brings the app (MainActivity) to the foreground. */
  private fun contentIntent(context: Context): PendingIntent? {
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return null
    launch.flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED
    return PendingIntent.getActivity(context, 2, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  }

  fun build(context: Context, tier: String?): Notification = build(context, TITLE, bodyFor(tier), android.R.drawable.stat_sys_download_done)

  fun build(context: Context, title: String, body: String, icon: Int): Notification {
    val builder =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context).setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL)
      }
    builder
      .setSmallIcon(icon) // stat_sys_download_done: the system counterpart of the progress icon (stat_sys_download)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(Notification.BigTextStyle().bigText(body))
      .setCategory(Notification.CATEGORY_STATUS)
      .setAutoCancel(true)
    contentIntent(context)?.let { builder.setContentIntent(it) }
    return builder.build()
  }

  /**
   * The end of a library session (StreamingDownloadService.endSession / onTimeout): success under the completion id
   * (replaces nothing else), failure / timeout under [OUTCOME_NOTIFICATION_ID]. A success clears an older failure.
   */
  fun showOutcome(context: Context, c: OutcomeText.Content): Boolean {
    val icon = if (c.failure) android.R.drawable.stat_notify_error else android.R.drawable.stat_sys_download_done
    val success = c.success
    if (success) cancel(context, OUTCOME_NOTIFICATION_ID)
    return post(context, if (success) NOTIFICATION_ID else OUTCOME_NOTIFICATION_ID) { build(context, c.title, c.body, icon) }
  }

  private fun cancel(context: Context, id: Int) {
    try {
      (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(id)
    } catch (e: Exception) {
      Log.w("CompletionNotification", "cancel failed", e)
    }
  }

  /** Posts it; false when it could not be shown (permission denied, notifications blocked, any failure). */
  fun show(context: Context, tier: String?): Boolean = post(context, NOTIFICATION_ID) { build(context, tier) }

  private fun post(context: Context, id: Int, make: () -> Notification): Boolean {
    if (!hasPermission(context)) {
      Log.i("CompletionNotification", "POST_NOTIFICATIONS not granted; completion notification skipped")
      return false
    }
    return try {
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      ensureChannel(manager)
      manager.notify(id, make())
      true
    } catch (e: SecurityException) {
      Log.w("CompletionNotification", "notification permission revoked", e)
      false
    } catch (e: Exception) {
      Log.w("CompletionNotification", "completion notification failed", e)
      false
    }
  }
}
