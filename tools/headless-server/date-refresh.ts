/**
 * Keeps `appState.todayStr` / `startOfNextDayDiffMs` current in the headless
 * store. The production updater is AppStateEffects, which the headless store
 * deliberately omits (it depends on browser timers/focus). Without this, a
 * long-running process would keep the boot-day forever and ignore the user's
 * "start of next day" config — so Today would drift after midnight and be
 * wrong in any timezone other than the process timezone.
 */
import { Store } from '@ngrx/store';
import { firstValueFrom } from 'rxjs';

import { AppStateActions } from '../../src/app/root-store/app-state/app-state.actions';
import { selectMiscConfig } from '../../src/app/features/config/store/global-config.reducer';
import { getStartOfNextDayDiffMs } from '../../src/app/util/start-of-next-day.util';
import { getDbDateStr } from '../../src/app/util/get-db-date-str';

/** Refreshes logical-today state from the current wall clock and live config. */
export const refreshHeadlessToday = async (store: Store): Promise<void> => {
  const misc = await firstValueFrom(store.select(selectMiscConfig));
  const startOfNextDayDiffMs = getStartOfNextDayDiffMs(
    misc?.startOfNextDayTime,
    misc?.startOfNextDay,
  );
  const todayStr = getDbDateStr(new Date(Date.now() - startOfNextDayDiffMs));
  store.dispatch(AppStateActions.setTodayString({ todayStr, startOfNextDayDiffMs }));
};
