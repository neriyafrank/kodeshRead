/**
 * Config plugin: package exactly the given ABIs (default: all four standard Android ABIs).
 *
 *   "plugins": [["./plugins/withAndroidAbiFilters", { "abiFilters": ["armeabi-v7a", "arm64-v8a", "x86", "x86_64"] }]]
 *
 * expo-build-properties `android.buildArchs` limits which ABIs React Native / Expo modules
 * *compile* (gradle.properties reactNativeArchitectures), but prebuilt native libraries
 * shipped inside AARs (Hermes, fbjni, SQLite, ...) are packaged for whatever ABIs they ship.
 * This adds
 *   defaultConfig { ndk { abiFilters "armeabi-v7a", "arm64-v8a", "x86", "x86_64" } }
 * to android/app/build.gradle during prebuild so the packaged set always equals the compiled set.
 *
 * Google Play (.aab): all four ABIs, so 32-bit ARM phones (armeabi-v7a) and x86 / x86_64 tablets and
 * Chromebooks are eligible; the bundle's ABI split (plugins/withAndroidDeviceCompat.js) delivers each
 * device only its own native libraries.
 *
 * The side-loaded APK workflow (build-android-apk.yml) narrows it to one ABI at prebuild time,
 * without editing app.json, to keep the universal APK small:
 *   KODESHREAD_ABIS=arm64-v8a npx expo prebuild --platform android --clean
 *   ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
 */
const { withAppBuildGradle } = require('expo/config-plugins');

const MARKER = '// @kodeshread-abiFilters';
const ALL_ABIS = ['armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64'];
const VALID = new Set(ALL_ABIS);

function resolveAbis(props) {
  const fromEnv = process.env.KODESHREAD_ABIS ? process.env.KODESHREAD_ABIS.split(',') : null;
  const abis = (fromEnv || (props && props.abiFilters) || ALL_ABIS).map((a) => String(a).trim()).filter(Boolean);
  for (const a of abis) if (!VALID.has(a)) throw new Error(`withAndroidAbiFilters: unknown ABI "${a}"`);
  return abis;
}

module.exports = function withAndroidAbiFilters(config, props = {}) {
  const abis = resolveAbis(props);
  return withAppBuildGradle(config, (cfg) => {
    const src = cfg.modResults.contents;
    if (src.includes(MARKER)) return cfg;
    const re = /^(\s*)defaultConfig\s*\{\s*$/m;
    if (!re.test(src)) throw new Error('withAndroidAbiFilters: could not find `defaultConfig {` in app/build.gradle');
    cfg.modResults.contents = src.replace(re, (m, indent) => {
      const i = indent + '    ';
      return `${m}\n${i}${MARKER}\n${i}ndk {\n${i}    abiFilters ${abis.map((a) => `"${a}"`).join(', ')}\n${i}}`;
    });
    return cfg;
  });
};

module.exports.resolveAbis = resolveAbis;
module.exports.ALL_ABIS = ALL_ABIS;
