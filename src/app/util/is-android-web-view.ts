import { InjectionToken } from '@angular/core';

/**
 * Module-scope evaluation, so the `window` read must be guarded: this module is
 * reachable from the data layer (`app.constants.ts` → here), and a headless host
 * has no `window`. Outside a browser both flags are simply false.
 */
const globalScope = (typeof window !== 'undefined' ? window : undefined) as
  | any
  | undefined;

export const IS_ANDROID_WEB_VIEW = !!globalScope?.SUPAndroid;
export const IS_F_DROID_APP = !!globalScope?.SUPFDroid;

/**
 * Injection token for IS_ANDROID_WEB_VIEW to enable testing.
 * Use this in effects/services that need to be unit tested.
 */
export const IS_ANDROID_WEB_VIEW_TOKEN = new InjectionToken<boolean>(
  'IS_ANDROID_WEB_VIEW',
  {
    providedIn: 'root',
    factory: () => IS_ANDROID_WEB_VIEW,
  },
);
