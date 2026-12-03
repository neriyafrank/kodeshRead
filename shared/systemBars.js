/**
 * System bars (Android status bar + navigation bar) per reading theme, and the bottom safe-area rule.
 *
 * Android 15+ (and RN 0.81+ / Expo SDK 54+ on every Android version) is edge-to-edge: the window draws behind both
 * system bars and the navigation bar is TRANSPARENT. Its button colour is a window flag
 * (`WindowInsetsControllerCompat.isAppearanceLightNavigationBars`), separate from the status bar's: `expo-status-bar`
 * only flips the status bar icons, so the 3-button bar kept its default LIGHT (white) buttons over the cream
 * background. And `enforceNavigationBarContrast` (on by default) only draws a scrim on some devices / versions.
 *
 * The fix:
 *  - `expo-navigation-bar` plugin with `enforceContrast: false` (no grey scrim: the app paints the bar's area itself)
 *    and `style: 'dark'` (dark buttons from the very first frame: windowLightNavigationBar), then
 *    `<NavigationBar style={navigationBar} />` in the root layout follows the theme live (Modal windows too: the
 *    module styles every extra window).
 *  - The root layout reserves the bottom inset ONCE (`SafeAreaView edges={['bottom']}` over the Stack, theme
 *    background), so no screen draws behind the buttons; screens never add `insets.bottom` again (no double padding
 *    on gesture navigation / iOS). Overlay Modals (`BottomSheet` / `SideDrawer`) are separate windows drawn under the
 *    navigation bar (`navigationBarTranslucent`) and pad `insets.bottom` themselves.
 *
 * Style names follow expo: `'dark'` = dark ICONS (for a light background), `'light'` = light icons.
 */
'use strict';

const LIGHT_BACKGROUND_THEMES = new Set(['light', 'sepia']);

/** Theme name -> icon styles of both system bars. Unknown themes fall back to Light. */
function systemBarStyles(theme) {
  const lightBackground = theme !== 'dark'; // light, sepia, and any unknown name (Light fallback)
  const icons = lightBackground ? 'dark' : 'light';
  return { statusBar: icons, navigationBar: icons, lightNavigationBar: lightBackground };
}

/**
 * Where the bottom inset is reserved. `root` = the root layout pads the Stack once; `modal` = a translucent Modal
 * window (separate from the Stack, drawn under the navigation bar) pads its own bottom-anchored surface.
 */
function bottomInsetPadding(owner, inset, extra = 0) {
  const bottom = Math.max(0, Number(inset) || 0);
  if (owner === 'root' || owner === 'modal') return bottom + extra;
  // A screen inside the Stack: the root already reserved the inset.
  return extra;
}

module.exports = { systemBarStyles, bottomInsetPadding, LIGHT_BACKGROUND_THEMES };
