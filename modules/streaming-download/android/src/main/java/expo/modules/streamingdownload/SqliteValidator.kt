package expo.modules.streamingdownload

import android.database.sqlite.SQLiteDatabase
import java.io.File

/**
 * `PRAGMA quick_check` of a staged library database with the system SQLite, on the finalize job's background thread
 * (inside the foreground service, so a multi-GB check never depends on the JS thread or the screen being on).
 *
 * Advisory only: `ok = true` lets JS skip its own quick_check (it still checks meta / version / part / tables, which is
 * instant). A non-ok verdict or a failure to open (an old system SQLite that cannot read the schema, ...) returns
 * ok = false / null and JS runs the full check with expo-sqlite's bundled SQLite, which decides. Never throws.
 */
internal object SqliteValidator {
  fun validate(file: File): SqliteVerdict {
    var db: SQLiteDatabase? = null
    return try {
      db = SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS)
      val rows = ArrayList<String>()
      val c = db.rawQuery("PRAGMA quick_check", null)
      try {
        while (rows.size < 3 && c.moveToNext()) rows.add(c.getString(0) ?: "")
      } finally {
        c.close()
      }
      if (rows.size == 1 && rows[0] == "ok") SqliteVerdict(true, "ok") else SqliteVerdict(false, rows.joinToString("; ").take(300))
    } catch (e: Exception) {
      SqliteVerdict(null, e.javaClass.simpleName + ": " + (e.message ?: ""))
    } finally {
      try {
        db?.close()
      } catch (e: Exception) {
        // read-only: nothing to lose
      }
    }
  }
}
