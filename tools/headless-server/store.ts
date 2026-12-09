/**
 * A real NgRx store for the headless process.
 *
 * The renderer's `FeatureStoresModule` registers many effects that assume a
 * browser (timers, snackbars, dialogs, Electron IPC). The headless server needs
 * only the reducers: operation replay runs through the production 19-reducer
 * META_REDUCERS chain, and the HTTP layer reads the same selectors as the UI.
 * Effects are deliberately omitted.
 */
import {
  createEnvironmentInjector,
  EnvironmentInjector,
  importProvidersFrom,
} from '@angular/core';
import { Store, StoreModule } from '@ngrx/store';

import { META_REDUCERS } from '../../src/app/root-store/meta/meta-reducer-registry';
import { OP_LOG_DB_ADAPTER_FACTORY } from '../../src/app/op-log/persistence/op-log-db-adapter.token';
import type { OpLogDbAdapter } from '../../src/app/op-log/persistence/op-log-db-adapter';
import { appStateFeature } from '../../src/app/root-store/app-state/app-state.reducer';
import {
  CONFIG_FEATURE_NAME,
  globalConfigReducer,
} from '../../src/app/features/config/store/global-config.reducer';
import {
  PROJECT_FEATURE_NAME,
  projectReducer,
} from '../../src/app/features/project/store/project.reducer';
import {
  TAG_FEATURE_NAME,
  tagReducer,
} from '../../src/app/features/tag/store/tag.reducer';
import {
  SECTION_FEATURE_NAME,
  sectionReducer,
} from '../../src/app/features/section/store/section.reducer';
import {
  TASK_FEATURE_NAME,
  taskReducer,
} from '../../src/app/features/tasks/store/task.reducer';
import {
  TASK_REPEAT_CFG_FEATURE_NAME,
  taskRepeatCfgReducer,
} from '../../src/app/features/task-repeat-cfg/store/task-repeat-cfg.reducer';
import { WORK_CONTEXT_FEATURE_NAME } from '../../src/app/features/work-context/store/work-context.selectors';
import { workContextReducer } from '../../src/app/features/work-context/store/work-context.reducer';
import { issueProvidersFeature } from '../../src/app/features/issue/store/issue-provider.reducer';
import { boardsFeature } from '../../src/app/features/boards/store/boards.reducer';
import { timeTrackingFeature } from '../../src/app/features/time-tracking/store/time-tracking.reducer';
import { plannerFeature } from '../../src/app/features/planner/store/planner.reducer';
import {
  METRIC_FEATURE_NAME,
  metricReducer,
} from '../../src/app/features/metric/store/metric.reducer';
import {
  NOTE_FEATURE_NAME,
  noteReducer,
} from '../../src/app/features/note/store/note.reducer';
import {
  menuTreeFeatureKey,
  menuTreeReducer,
} from '../../src/app/features/menu-tree/store/menu-tree.reducer';
import {
  SIMPLE_COUNTER_FEATURE_NAME,
  simpleCounterReducer,
} from '../../src/app/features/simple-counter/store/simple-counter.reducer';
import {
  REMINDER_FEATURE_NAME,
  reminderReducer,
} from '../../src/app/features/reminder/store/reminder.reducer';
import {
  PLUGIN_METADATA_FEATURE_NAME,
  pluginMetadataReducer,
} from '../../src/app/plugins/store/plugin-metadata.reducer';
import {
  PLUGIN_USER_DATA_FEATURE_NAME,
  pluginUserDataReducer,
} from '../../src/app/plugins/store/plugin-user-data.reducer';

export interface HeadlessStore {
  injector: EnvironmentInjector;
  store: Store;
}

export const createHeadlessStore = (adapter: OpLogDbAdapter): HeadlessStore => {
  const injector = createEnvironmentInjector(
    [
      // The token's default factory returns IndexedDB. Node must override it
      // with the SQLite adapter even though this entry talks to the adapter
      // directly for hydration — any service pulled in later gets the same DB.
      { provide: OP_LOG_DB_ADAPTER_FACTORY, useValue: () => adapter },
      importProvidersFrom(
        StoreModule.forRoot({}, { metaReducers: META_REDUCERS }),
        StoreModule.forFeature(appStateFeature),
        StoreModule.forFeature(CONFIG_FEATURE_NAME, globalConfigReducer),
        StoreModule.forFeature(PROJECT_FEATURE_NAME, projectReducer),
        StoreModule.forFeature(TAG_FEATURE_NAME, tagReducer),
        StoreModule.forFeature(SECTION_FEATURE_NAME, sectionReducer),
        StoreModule.forFeature(TASK_FEATURE_NAME, taskReducer),
        StoreModule.forFeature(TASK_REPEAT_CFG_FEATURE_NAME, taskRepeatCfgReducer),
        StoreModule.forFeature(WORK_CONTEXT_FEATURE_NAME, workContextReducer),
        StoreModule.forFeature(issueProvidersFeature),
        StoreModule.forFeature(METRIC_FEATURE_NAME, metricReducer),
        StoreModule.forFeature(NOTE_FEATURE_NAME, noteReducer),
        StoreModule.forFeature(menuTreeFeatureKey, menuTreeReducer),
        StoreModule.forFeature(SIMPLE_COUNTER_FEATURE_NAME, simpleCounterReducer),
        StoreModule.forFeature(boardsFeature),
        StoreModule.forFeature(timeTrackingFeature),
        StoreModule.forFeature(plannerFeature),
        StoreModule.forFeature(PLUGIN_USER_DATA_FEATURE_NAME, pluginUserDataReducer),
        StoreModule.forFeature(PLUGIN_METADATA_FEATURE_NAME, pluginMetadataReducer),
        StoreModule.forFeature(REMINDER_FEATURE_NAME, reminderReducer),
      ),
    ],
    null as unknown as EnvironmentInjector,
  );

  return { injector, store: injector.get(Store) };
};
