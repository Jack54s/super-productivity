import { environment } from '../../environments/environment';
import { Log } from '../core/log';

let isShowAlert = true;

/**
 * Interactive dialog hooks.
 *
 * `devError` is called from reducer error branches, which puts this module on the
 * data layer's import path. `native-dialogs` reaches `app.constants.ts`
 * (`window.ea`, `@capacitor/core`) and `@angular/core` (`InjectionToken`), none of
 * which a headless host should need in order to construct a reducer — so that
 * import stays out of the static graph.
 *
 * When no handlers are installed (tests, Node), the implementation falls back to
 * the plain `window.alert` / `window.confirm` calls `native-dialogs` wraps. The
 * only thing lost is the Electron focus-restoration workaround, which is a no-op
 * outside Electron anyway.
 */
export interface DevErrorDialogHandlers {
  alert: (message: string) => void;
  confirm: (message: string) => boolean;
}

let handlers: DevErrorDialogHandlers | null = null;

/** Install the real dialog implementations. Called from app bootstrap. */
export const setDevErrorDialogHandlers = (next: DevErrorDialogHandlers | null): void => {
  handlers = next;
};

/** @internal - for testing only */
export const _resetDevErrorState = (): void => {
  isShowAlert = true;
};

const canPrompt = (): boolean =>
  typeof window !== 'undefined' && typeof window.alert === 'function';

export const devError = (errStr: string | Error | unknown): void => {
  if (environment.production || !canPrompt()) {
    Log.err(errStr);
    // TODO add super simple snack message if possible
    return;
  }

  const alertFn = handlers ? handlers.alert : (msg: string): void => window.alert(msg);
  const confirmFn = handlers
    ? handlers.confirm
    : (msg: string): boolean => window.confirm(msg);

  if (isShowAlert) {
    alertFn('devERR: ' + errStr);
    isShowAlert = false;
  }
  if (confirmFn(`Throw an error for error? ––– ${errStr}`)) {
    throw new Error(errStr as string);
  }
};
