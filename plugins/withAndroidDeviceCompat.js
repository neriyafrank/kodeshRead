/**
 * Config plugin: widest Google Play device reach for the release App Bundle (.aab).
 *
 *   "plugins": ["./plugins/withAndroidDeviceCompat"]
 *
 * AndroidManifest.xml (applyDeviceCompat):
 *   - <supports-screens> small / normal / large / xlarge + anyDensity + resizeable = true: Play never filters a phone,
 *     a small old phone or a tablet by its screen.
 *   - <application android:largeHeap="true">: the reader, the commentary drawer and SQLite page caches get the larger
 *     Dalvik heap on low-RAM phones (fewer OutOfMemory kills; no effect where the device has no larger heap class).
 *   - <uses-feature ... android:required="false"> for every hardware feature Play could otherwise INFER as required
 *     (the portrait-only activity implies android.hardware.screen.portrait, a touch UI implies touchscreen, network
 *     permissions can imply wifi / telephony, ...): the app needs none of them, so a Wi-Fi-only tablet, a Chromebook or
 *     a phone without a camera / GPS stays eligible. Any <uses-feature> already in the manifest is downgraded the same way.
 *
 * app/build.gradle (patchBundleSplits):
 *   - android { bundle { abi / density / language { enableSplit = true } } }: Play delivers each device only its own ABI
 *     (armeabi-v7a / arm64-v8a / x86 / x86_64), screen density and language, so shipping all four ABIs in the bundle
 *     (expo-build-properties buildArchs + withAndroidAbiFilters) costs a device nothing in download size.
 */
const { withAndroidManifest, withAppBuildGradle } = require('expo/config-plugins');

const SCREENS = {
  'android:smallScreens': 'true',
  'android:normalScreens': 'true',
  'android:largeScreens': 'true',
  'android:xlargeScreens': 'true',
  'android:anyDensity': 'true',
  'android:resizeable': 'true',
};

/** Hardware features the app never needs; declared optional so Play does not infer them as required. */
const OPTIONAL_FEATURES = [
  'android.hardware.touchscreen',
  'android.hardware.faketouch',
  'android.hardware.screen.portrait',
  'android.hardware.screen.landscape',
  'android.hardware.wifi',
  'android.hardware.telephony',
  'android.hardware.camera',
  'android.hardware.camera.autofocus',
  'android.hardware.location',
  'android.hardware.location.gps',
  'android.hardware.location.network',
  'android.hardware.microphone',
  'android.hardware.bluetooth',
  'android.hardware.sensor.accelerometer',
];

const BUNDLE_MARKER = '// @kodeshread-bundleSplits';
const SPLITS = ['abi', 'density', 'language'];

/** Mutates and returns the parsed AndroidManifest (xml2js shape, `{ manifest: { ... } }`). Idempotent. */
function applyDeviceCompat(mf) {
  const m = mf.manifest;
  m.$ = m.$ || {};
  // <supports-screens>: one element, every size on.
  const screens = (m['supports-screens'] = m['supports-screens'] || []);
  if (!screens.length) screens.push({ $: {} });
  screens.splice(1);
  screens[0].$ = { ...(screens[0].$ || {}), ...SCREENS };
  // <uses-feature>: everything optional (existing entries downgraded, the inferred ones added once).
  const features = (m['uses-feature'] = m['uses-feature'] || []);
  for (const f of features) if (f.$ && f.$['android:name']) f.$['android:required'] = 'false';
  const have = new Set(features.map((f) => f.$ && f.$['android:name']).filter(Boolean));
  for (const name of OPTIONAL_FEATURES) {
    if (!have.has(name)) features.push({ $: { 'android:name': name, 'android:required': 'false' } });
  }
  // <application android:largeHeap="true">.
  const app = (m.application = m.application || [{ $: {} }]);
  app[0].$ = { ...(app[0].$ || {}), 'android:largeHeap': 'true' };
  return mf;
}

/** Adds `bundle { abi / density / language { enableSplit = true } }` inside `android {` of app/build.gradle. Idempotent. */
function patchBundleSplits(src) {
  if (src.includes(BUNDLE_MARKER)) return src;
  const re = /^android\s*\{\s*$/m;
  if (!re.test(src)) throw new Error('withAndroidDeviceCompat: could not find `android {` block in app/build.gradle');
  const block = [
    '',
    `    ${BUNDLE_MARKER}`,
    '    bundle {',
    ...SPLITS.flatMap((k) => [`        ${k} {`, '            enableSplit = true', '        }']),
    '    }',
    '',
  ].join('\n');
  return src.replace(re, (m) => m + block);
}

module.exports = function withAndroidDeviceCompat(config) {
  config = withAndroidManifest(config, (cfg) => {
    applyDeviceCompat(cfg.modResults);
    return cfg;
  });
  return withAppBuildGradle(config, (cfg) => {
    cfg.modResults.contents = patchBundleSplits(cfg.modResults.contents);
    return cfg;
  });
};

module.exports.applyDeviceCompat = applyDeviceCompat;
module.exports.patchBundleSplits = patchBundleSplits;
module.exports.SCREENS = SCREENS;
module.exports.OPTIONAL_FEATURES = OPTIONAL_FEATURES;
module.exports.SPLITS = SPLITS;
