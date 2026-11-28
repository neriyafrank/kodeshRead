/**
 * Config plugin: the foreground service of the streaming library download (modules/streaming-download).
 *
 *   "plugins": ["./plugins/withStreamingDownload"]
 *
 * Adds to the app's AndroidManifest.xml during `expo prebuild`:
 *   <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
 *   <uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />
 *   <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />     (Android 13+; optional at runtime)
 *   <uses-permission android:name="android.permission.WAKE_LOCK" />
 *   <service android:name="expo.modules.streamingdownload.StreamingDownloadService"
 *            android:exported="false" android:foregroundServiceType="dataSync" />
 *
 * Android 14+ requires the type on the <service> and the matching FOREGROUND_SERVICE_DATA_SYNC permission, or
 * startForeground() throws. The module itself (Kotlin, JS bridge) is autolinked from `modules/`; INTERNET and
 * ACCESS_NETWORK_STATE come from its own AndroidManifest.xml (manifest merge).
 */
const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

const SERVICE_NAME = 'expo.modules.streamingdownload.StreamingDownloadService';
const PERMISSIONS = [
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.WAKE_LOCK',
];

/** Adds the permissions and the <service> entry to a parsed AndroidManifest (idempotent). */
function applyStreamingDownload(manifest) {
  const root = manifest.manifest;
  root['uses-permission'] = root['uses-permission'] || [];
  for (const name of PERMISSIONS) {
    if (!root['uses-permission'].some((p) => p.$ && p.$['android:name'] === name)) {
      root['uses-permission'].push({ $: { 'android:name': name } });
    }
  }
  const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
  app.service = (app.service || []).filter((s) => !(s.$ && s.$['android:name'] === SERVICE_NAME));
  app.service.push({
    $: {
      'android:name': SERVICE_NAME,
      'android:exported': 'false',
      'android:foregroundServiceType': 'dataSync',
    },
  });
  return manifest;
}

module.exports = function withStreamingDownload(config) {
  return withAndroidManifest(config, (cfg) => {
    cfg.modResults = applyStreamingDownload(cfg.modResults);
    return cfg;
  });
};

module.exports.applyStreamingDownload = applyStreamingDownload;
module.exports.SERVICE_NAME = SERVICE_NAME;
module.exports.PERMISSIONS = PERMISSIONS;
