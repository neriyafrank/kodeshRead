package expo.modules.streamingdownload

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log

/**
 * The ongoing low-priority notification of the cloud library flow ("מוריד ספרייה… 42%", "פורסת את הספרייה… 45%",
 * "מתקינה את הספרייה…"): stage title, "1.4 GB / 3.2 GB" text, a progress bar and, while a stream / unpack runs, a
 * "ביטול" action (cancels the stream; the temp file is deleted). Tapping it brings the app back. Framework APIs only (no
 * androidx dependency), minSdk 24. Without the Android 13+ POST_NOTIFICATIONS permission the system simply does not
 * show it: the foreground service and the download run the same.
 */
internal object StreamingNotification {
  const val CHANNEL_ID = "kodeshread_library_download"
  const val NOTIFICATION_ID = 0x4B53 // "KS" (the import service uses 0x4B52)

  private fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    val channel = NotificationChannel(CHANNEL_ID, "הורדת ספרייה", NotificationManager.IMPORTANCE_LOW).apply {
      description = "התקדמות הורדת הספרייה ברקע"
      setShowBadge(false)
      enableVibration(false)
      setSound(null, null)
    }
    manager.createNotificationChannel(channel)
  }

  /** `percent` 0..100, or -1 for an indeterminate bar. `cancellable` = the "ביטול" action (not during a DB check / the install). */
  fun build(context: Context, title: String, text: String, percent: Int, cancellable: Boolean = true): Notification {
    ensureChannel(context)
    val builder =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context).setPriority(Notification.PRIORITY_LOW)
      }
    builder
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setContentTitle(title)
      .setContentText(text)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setCategory(Notification.CATEGORY_PROGRESS)
    if (percent >= 0) builder.setProgress(100, percent.coerceIn(0, 100), false) else builder.setProgress(0, 0, true)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    contentIntent(context)?.let { builder.setContentIntent(it) }
    if (cancellable) cancelIntent(context)?.let {
      @Suppress("DEPRECATION")
      builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "ביטול", it)
    }
    return builder.build()
  }

  /** Tapping the notification brings the app back to the front. */
  private fun contentIntent(context: Context): PendingIntent? {
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return null
    launch.flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED
    return PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  }

  /** "ביטול": delivered to the (already running) service, which cancels every stream. */
  private fun cancelIntent(context: Context): PendingIntent? =
    try {
      val i = Intent(context, StreamingDownloadService::class.java).setAction(StreamingDownloadService.ACTION_CANCEL)
      PendingIntent.getService(context, 1, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    } catch (e: Exception) {
      null
    }

  /** Never throws: no permission (Android 13+) or a dead notification manager only hides the notification. */
  fun notify(context: Context, notification: Notification) {
    try {
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      manager.notify(NOTIFICATION_ID, notification)
    } catch (e: Exception) {
      Log.w("StreamingNotification", "notification update failed", e)
    }
  }

}
