/**
 * Small AbortSignal helpers shared by the HTTP layer and the SuperSync bridge.
 *
 * Provider requests already carry their own 75s AbortSignal. We must combine
 * that signal with the HTTP request signal so a client timeout aborts the real
 * fetch instead of only finishing the HTTP response while sync keeps writing.
 */

/** Error name is `AbortError` so SuperSync maps it to its timeout path. */
export class RequestAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AbortError';
  }
}

export const abortErrorFor = (signal: AbortSignal): Error =>
  signal.reason instanceof Error
    ? signal.reason
    : new RequestAbortError(
        signal.reason === undefined ? 'Request aborted' : String(signal.reason),
      );

export const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw abortErrorFor(signal);
};

/** Combines provider and HTTP signals; aborting either aborts the fetch. */
export const combineAbortSignals = (
  ...signals: (AbortSignal | undefined)[]
): AbortSignal | undefined => {
  const active = signals.filter((signal): signal is AbortSignal => !!signal);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];

  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(active);
  }

  const controller = new AbortController();
  for (const signal of active) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), {
      once: true,
    });
  }
  return controller.signal;
};

/** Provider retry delay that can also be interrupted by the HTTP timeout. */
export const sleepWithAbort = (
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortErrorFor(signal));
      return;
    }

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortErrorFor(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
