export const SCREEN_COUNT: number;
export const COPY: {
  skip: string;
  next: string;
  welcome: { title: string; subtitle: string; badges: string[] };
  study: { title: string; features: { id: 'jump' | 'commentary' | 'tabs'; title: string; body: string }[] };
  action: {
    title: string;
    subtitle: string;
    coreLabel: string;
    coreBody: string;
    fullLabel: string;
    fullBody: string;
    subtitleSome: string;
    pickLabel: string;
    pickBody: string;
    later: string;
    installedTitle: string;
    installedSubtitle: string;
    enter: string;
    unavailable: string;
    retry: string;
    webOnly: string;
  };
};
export interface OnboardingState {
  core?: unknown;
  extended?: unknown;
  localBookCount?: number;
  userBookCount?: number;
}
export function hasAnyLibrary(s: OnboardingState): boolean;
export function shouldShowOnboarding(s: OnboardingState & { seen: boolean; jobRunning?: boolean; skip?: boolean }): boolean;
export function onboardingPlans(manifest: { extended?: unknown } | null): ('core' | 'full')[];
