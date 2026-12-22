import type {
  DataKind,
  LDFeatureStore,
  LDFeatureStoreDataStorage,
  LDFeatureStoreItem,
  LDFeatureStoreKindData,
  LDKeyedFeatureStoreItem,
} from "@launchdarkly/node-server-sdk";

// The server client's flag store: the SDK's own in-memory store, which it
// does not export, rewritten so the demo generator can read a flag's
// targeting as well as evaluate it.
//
// That is how the generator knows a guarded rollout is over without an API
// key. While one runs, the rule it was started on (the default rule or a
// targeting rule) is a percentage rollout; once it completes or is rolled
// back, that rule serves a single variation again.
// results_generator.py asks the REST API the same question, which needs a key
// the browser-facing app must never hold — whereas the SDK already streams
// every change to the flag into this store.
// What the data source passes to init() with the flags: the environment's
// id, from the stream's headers. The SDK's own store keeps it for
// getInitMetaData(), which the AI SDK reads to put the environment's id on
// each run's track data and spans (launchdarkly.environment.id). A shadow
// test's spans need it: Monitoring finds them by it, since a shadow's span
// has no flag evaluation event to find it by.
type InitMetadata = Parameters<LDFeatureStore["init"]>[2];

export class FlagStore implements LDFeatureStore {
  private data: LDFeatureStoreDataStorage = {};
  private initCalled = false;
  private initMetadata: InitMetadata;

  get(
    kind: DataKind,
    key: string,
    callback: (res: LDFeatureStoreItem | null) => void,
  ) {
    const item = this.data[kind.namespace]?.[key];
    callback(item && !item.deleted ? item : null);
  }

  all(kind: DataKind, callback: (res: LDFeatureStoreKindData) => void) {
    const result: LDFeatureStoreKindData = {};
    for (const [key, item] of Object.entries(this.data[kind.namespace] ?? {})) {
      if (item && !item.deleted) result[key] = item;
    }
    callback(result);
  }

  init(allData: LDFeatureStoreDataStorage, callback: (err?: Error) => void, initMetadata?: InitMetadata) {
    this.data = allData;
    this.initCalled = true;
    this.initMetadata = initMetadata;
    callback();
  }

  getInitMetaData() {
    return this.initMetadata;
  }

  delete(kind: DataKind, key: string, version: number, callback: () => void) {
    this.upsert(kind, { key, version, deleted: true }, () => callback());
  }

  upsert(
    kind: DataKind,
    data: LDKeyedFeatureStoreItem,
    callback: (err?: Error) => void,
  ) {
    // A copy rather than an edit in place, as the SDK's store does, so an
    // evaluation already reading the old data is not changed underneath it.
    const items = { ...(this.data[kind.namespace] ?? {}) };
    const old = items[data.key];
    if (!old || old.version < data.version) items[data.key] = data;
    this.data = { ...this.data, [kind.namespace]: items };
    callback();
  }

  initialized(callback: (isInitialized: boolean) => void) {
    callback(this.initCalled);
  }

  close() {}

  getDescription() {
    return "memory";
  }

  // Whether the flag is on with a percentage rollout on its default rule or
  // on one of its targeting rules, which is what a guarded rollout is while
  // it runs. LaunchDarkly lets one be started on either, and a presenter who
  // adds a rule for it, matching every shopper, means the same thing.
  rolloutRunning(flagKey: string) {
    const flag = this.data.features?.[flagKey] as
      | { deleted?: boolean; on?: boolean; fallthrough?: { rollout?: unknown }; rules?: { rollout?: unknown }[] }
      | undefined;
    if (!flag || flag.deleted || !flag.on) return false;
    return Boolean(flag.fallthrough?.rollout || flag.rules?.some((rule) => rule.rollout));
  }
}
