import { md5 } from 'js-md5';
import environmentConfig from '@/services/environment';
import { settingsKeyForBackend } from '@/services/sync/cloudSyncProvider';
import { ancestorsOf, buildDeviceTableDirPath } from '@/services/sync/file/layout';
import { FileSyncError, type FileSyncProvider } from '@/services/sync/file/provider';
import { useSettingsStore } from '@/store/settingsStore';
import type { AppService } from '@/types/system';

// Rows that sync through the user's own cloud. Every device writes only files of
// its own, `Readest/devices/<table>/<device id>.<part>.json`, holding all it ever
// changed, and reads everyone else's. So two devices never overwrite each other,
// and what a device has is merged when it is read.
//
// A copy of this device's files stays on the device. It is what is uploaded, so
// a change made offline, or one that a second cloud missed, goes with the next sync.

export interface DeviceTableSpec<R> {
  name: string;
  keyOf(row: R): string;
  merge(a: R, b: R): R;
  /** The file of a row, for a table too large to be rewritten with each change. */
  partOf?(row: R): string;
}

export interface OwnCloudBackend {
  id: string;
  provider: FileSyncProvider;
  canPull: boolean;
  canPush: boolean;
}

export interface OwnCloudEnv {
  deviceId: string;
  storage: Pick<AppService, 'createDir' | 'readDirectory' | 'readFile' | 'writeFile'>;
  backends: OwnCloudBackend[];
}

export interface DeviceFile<R> {
  /** Names the file across backends. */
  path: string;
  /** Changes with the file; empty when that can't be told yet. */
  version: string;
  part: string;
  rows: R[];
}

export const getOwnCloudEnv = async (): Promise<OwnCloudEnv> => {
  // Loaded on use: the providers stay out of the reader's module graph.
  const [{ getReadyFileSyncBackends }, { createFileSyncProvider }] = await Promise.all([
    import('@/services/sync/file/runLibrarySync'),
    import('@/services/sync/file/providerRegistry'),
  ]);
  const { settings } = useSettingsStore.getState();
  const backends: OwnCloudBackend[] = [];
  for (const kind of getReadyFileSyncBackends(settings)) {
    const provider = await createFileSyncProvider(kind, settings).catch(() => null);
    const strategy = settings[settingsKeyForBackend(kind)]?.strategy;
    if (provider)
      backends.push({
        id: kind,
        provider,
        canPull: strategy !== 'send',
        canPush: strategy !== 'receive',
      });
  }
  return {
    deviceId: settings.replicaDeviceId!,
    storage: await environmentConfig.getAppService(),
    backends,
  };
};

const LOCAL_BASE = 'Data';
// A file changed twice within the clock's resolution looks unchanged.
const SETTLED_MS = 60_000;

// Books open in windows of their own, which share these files.
const locked = <T>(name: string, run: () => Promise<T>): Promise<T> =>
  globalThis.navigator?.locks
    ? (navigator.locks.request(`readest-own-cloud-${name}`, run) as Promise<T>)
    : run();

const parseRows = <R>(raw: string | null): R[] => {
  try {
    const rows = (JSON.parse(raw ?? '') as { rows?: unknown }).rows;
    return Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : [];
  } catch {
    return [];
  }
};

const byteLength = (text: string) => new TextEncoder().encode(text).length;

export class DeviceTable<R> {
  private uploading: Promise<void> | null = null;
  private uploadAgain = false;

  constructor(
    private readonly spec: DeviceTableSpec<R>,
    private readonly getEnv: () => Promise<OwnCloudEnv> = getOwnCloudEnv,
  ) {}

  private get localDir() {
    return `own-cloud/${this.spec.name}`;
  }

  mergeRows(...lists: R[][]): R[] {
    const merged = new Map<string, R>();
    for (const row of lists.flat()) {
      const key = this.spec.keyOf(row);
      const other = merged.get(key);
      merged.set(key, other ? this.spec.merge(other, row) : row);
    }
    return [...merged.values()];
  }

  private readLocal({ storage }: OwnCloudEnv, part: string): Promise<string | null> {
    return storage
      .readFile(`${this.localDir}/${part}.json`, LOCAL_BASE, 'text')
      .then((text) => text as string)
      .catch(() => null);
  }

  private async listLocalParts({ storage }: OwnCloudEnv): Promise<string[]> {
    const files = await storage.readDirectory(this.localDir, LOCAL_BASE).catch(() => []);
    return files.flatMap(({ path }) => path.match(/([^/\\]+)\.json$/)?.[1] ?? []);
  }

  /** What this device changed, in the given part or in all of them. */
  async readOwn(only?: string): Promise<R[]> {
    const env = await this.getEnv();
    const parts = only ? [only] : await this.listLocalParts(env);
    return (await Promise.all(parts.map((part) => this.readLocal(env, part)))).flatMap(
      parseRows<R>,
    );
  }

  /** Keeps changed rows, and uploads them in the background. */
  async push(rows: R[]): Promise<void> {
    const env = await this.getEnv();
    const byPart = new Map<string, R[]>();
    for (const row of rows) {
      const part = this.spec.partOf?.(row) ?? 'all';
      byPart.set(part, [...(byPart.get(part) ?? []), row]);
    }
    await locked(this.spec.name, async () => {
      await env.storage.createDir(this.localDir, LOCAL_BASE, true);
      for (const [part, changed] of byPart) {
        const own = parseRows<R>(await this.readLocal(env, part));
        const body = JSON.stringify({ schemaVersion: 1, rows: this.mergeRows(own, changed) });
        await env.storage.writeFile(`${this.localDir}/${part}.json`, LOCAL_BASE, body);
      }
    });
    void this.upload();
  }

  /** Brings every backend up to date with this device's files. Never throws. */
  upload(): Promise<void> {
    if (this.uploading) {
      this.uploadAgain = true;
      return this.uploading;
    }
    this.uploading = (async () => {
      try {
        do {
          this.uploadAgain = false;
          const env = await this.getEnv();
          for (const backend of env.backends) {
            if (!backend.canPush) continue;
            await locked(`${this.spec.name}-${backend.id}`, () =>
              this.uploadTo(env, backend),
            ).catch((err) =>
              console.warn(`[ownCloud] ${this.spec.name} upload to ${backend.id} failed`, err),
            );
          }
        } while (this.uploadAgain);
      } catch (err) {
        console.warn(`[ownCloud] ${this.spec.name} upload failed`, err);
      } finally {
        this.uploading = null;
      }
    })();
    return this.uploading;
  }

  private async uploadTo(env: OwnCloudEnv, { id, provider }: OwnCloudBackend): Promise<void> {
    const parts = await this.listLocalParts(env);
    if (!parts.length) return;
    const dir = buildDeviceTableDirPath(provider.rootPath, this.spec.name);
    const remote = new Map((await this.list(provider, dir)).map((entry) => [entry.name, entry]));
    let prepared = remote.size > 0;
    for (const part of parts) {
      const body = await this.readLocal(env, part);
      if (!body) continue;
      const name = `${env.deviceId}.${part}.json`;
      const sentKey = `readest_own_cloud_sent_v1:${this.spec.name}:${id}:${part}`;
      const hash = md5(body);
      const entry = remote.get(name);
      if (
        entry &&
        localStorage.getItem(sentKey) === hash &&
        (entry.size === undefined || entry.size === byteLength(body))
      )
        continue;
      if (!prepared) {
        await provider.ensureDir([...ancestorsOf(dir), dir]);
        prepared = true;
      }
      await provider.writeText(`${dir}/${name}`, body, 'application/json');
      localStorage.setItem(sentKey, hash);
    }
  }

  private async list(provider: FileSyncProvider, dir: string) {
    try {
      return (await provider.list(dir)).filter(({ isDirectory }) => !isDirectory);
    } catch (err) {
      if (err instanceof FileSyncError && err.code === 'NOT_FOUND') return [];
      throw err;
    }
  }

  /**
   * The other devices' files, except those still at the version in `known`.
   * Throws when no backend can be read.
   */
  async readOthers(known: ReadonlyMap<string, string>): Promise<DeviceFile<R>[]> {
    const env = await this.getEnv();
    const backends = env.backends.filter(({ canPull }) => canPull);
    const files: DeviceFile<R>[] = [];
    const errors: unknown[] = [];
    for (const { id, provider } of backends) {
      try {
        const dir = buildDeviceTableDirPath(provider.rootPath, this.spec.name);
        for (const { name, size, lastModified } of await this.list(provider, dir)) {
          const [, device, part] = name.match(/^([^.]+)\.([^.]+)\.json$/) ?? [];
          if (!part || device === env.deviceId) continue;
          const path = `${id}:${name}`;
          const settled = Date.now() - Date.parse(lastModified ?? '') > SETTLED_MS;
          const version = settled ? `${lastModified}/${size}` : '';
          if (version && known.get(path) === version) continue;
          const rows = parseRows<R>(await provider.readText(`${dir}/${name}`));
          files.push({ path, version, part, rows });
        }
      } catch (err) {
        console.warn(`[ownCloud] reading ${this.spec.name} from ${id} failed`, err);
        errors.push(err);
      }
    }
    if (errors.length && errors.length === backends.length) throw errors[0];
    void this.upload();
    return files;
  }
}
