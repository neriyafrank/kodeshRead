/**
 * Config plugin: no orientation lock in the manifest (Android 16 large-screen policy), phones still portrait.
 *
 *   "orientation": "default",  "plugins": ["./plugins/withLargeScreenOrientation"]
 *
 * From Android 16 (targetSdk 36) the system ignores `android:screenOrientation` on large screens (smallest width >= 600dp:
 * tablets, unfolded foldables, Chromebooks) and Google Play flags a manifest that still declares it ("כדי לתמוך במכשירים עם
 * מסך גדול, צריך להסיר באפליקציה את ההגבלות על שינוי הגודל והכיוון"). So:
 *   - AndroidManifest.xml (stripOrientation): the main activity has NO android:screenOrientation (app.json `orientation`
 *     is "default"; any value a later change adds is removed here too).
 *   - MainActivity.kt (patchMainActivity): phones (smallestScreenWidthDp < 600) keep the old portrait-only behaviour, set
 *     at runtime before super.onCreate (no rotation flash); large screens are UNSPECIFIED = they follow the device. The
 *     rule runs again in onConfigurationChanged: `smallestScreenSize` is in the activity's configChanges, so folding /
 *     unfolding a foldable does not recreate the activity.
 * Idempotent (a marker comment); fails the prebuild loudly when the template's onCreate is not found.
 */
const { withAndroidManifest, withMainActivity } = require('expo/config-plugins');

const MARKER = '// kerenzavit: large-screen orientation';
const LARGE_SCREEN_MIN_DP = 600;

const METHODS = `
  ${MARKER}
  // Phones stay portrait; large screens (smallest width >= ${LARGE_SCREEN_MIN_DP}dp) follow the device (Android 16 ignores a lock there).
  private fun applyOrientationPolicy(config: android.content.res.Configuration) {
    requestedOrientation =
        if (config.smallestScreenWidthDp in 1 until ${LARGE_SCREEN_MIN_DP}) android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        else android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
  }

  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    applyOrientationPolicy(newConfig)
  }
`;

/** MainActivity.kt source -> the same source with the orientation policy (unchanged when already patched). */
function patchMainActivity(src) {
  if (src.includes(MARKER)) return src;
  if (/override fun onConfigurationChanged\s*\(/.test(src)) {
    throw new Error('withLargeScreenOrientation: MainActivity already overrides onConfigurationChanged; merge the policy by hand');
  }
  const superCall = /^([ \t]*)super\.onCreate\(/m;
  const m = superCall.exec(src);
  if (!m) throw new Error('withLargeScreenOrientation: super.onCreate(...) not found in MainActivity');
  let out = `${src.slice(0, m.index)}${m[1]}applyOrientationPolicy(resources.configuration)\n${src.slice(m.index)}`;
  const classOpen = /class MainActivity\s*:\s*ReactActivity\(\)\s*\{\n/.exec(out);
  if (!classOpen) throw new Error('withLargeScreenOrientation: `class MainActivity : ReactActivity() {` not found');
  const at = classOpen.index + classOpen[0].length;
  out = `${out.slice(0, at)}${METHODS}\n${out.slice(at)}`;
  return out;
}

/** Removes android:screenOrientation from every activity of the parsed manifest (returns how many were removed). */
function stripOrientation(manifest) {
  let removed = 0;
  for (const app of manifest?.manifest?.application ?? []) {
    for (const activity of app.activity ?? []) {
      if (activity.$ && 'android:screenOrientation' in activity.$) {
        delete activity.$['android:screenOrientation'];
        removed += 1;
      }
    }
  }
  return removed;
}

const withLargeScreenOrientation = (config) => {
  config = withAndroidManifest(config, (cfg) => {
    stripOrientation(cfg.modResults);
    return cfg;
  });
  config = withMainActivity(config, (cfg) => {
    if (cfg.modResults.language !== 'kt') throw new Error('withLargeScreenOrientation: MainActivity must be Kotlin');
    cfg.modResults.contents = patchMainActivity(cfg.modResults.contents);
    return cfg;
  });
  return config;
};

module.exports = withLargeScreenOrientation;
module.exports.patchMainActivity = patchMainActivity;
module.exports.stripOrientation = stripOrientation;
module.exports.MARKER = MARKER;
