import { hlcCompare, mergeReplica } from '@/libs/crdt';
import type { ReplicaSyncClient } from '@/libs/replicaSyncClient';
import { OWN_CLOUD_USER_ID, type ReplicaRow } from '@/types/replica';
import { DeviceTable, type OwnCloudEnv } from './deviceTable';

// ponytail: rows whose files would have to be uploaded too. Custom fonts have a
// sync of their own (file/fonts.ts); dictionaries and textures stay on the
// device until they get one.
const KINDS_WITH_FILES = new Set(['dictionary', 'font', 'texture']);

const isRow = (row: ReplicaRow) =>
  typeof row.kind === 'string' &&
  typeof row.replica_id === 'string' &&
  typeof row.updated_at_ts === 'string' &&
  !!row.fields_jsonb;

/** Settings, shelves and other small records in the user's own cloud. */
export const createOwnCloudReplicaClient = (
  getEnv?: () => Promise<OwnCloudEnv>,
): Pick<ReplicaSyncClient, 'push' | 'pull' | 'pullBatch'> => {
  const table = new DeviceTable<ReplicaRow>(
    {
      name: 'replicas',
      keyOf: (row) => `${row.kind}/${row.replica_id}`,
      merge: mergeReplica,
    },
    getEnv,
  );
  const others = new Map<string, ReplicaRow[]>();
  const versions = new Map<string, string>();
  // How each row was when it was last handed out. Stamps can't tell what is new:
  // a device that was offline uploads changes older than the ones already here.
  const handedOut = new Map<string, string>();

  const readAll = async (): Promise<ReplicaRow[]> => {
    for (const { path, version, rows } of await table.readOthers(versions)) {
      others.set(
        path,
        rows.filter(isRow).map((row) => ({ ...row, user_id: OWN_CLOUD_USER_ID })),
      );
      versions.set(path, version);
    }
    return table.mergeRows(await table.readOwn(), ...others.values());
  };

  const pullBatch: ReplicaSyncClient['pullBatch'] = async (cursors) => {
    const all = await readAll();
    return cursors.map(({ kind, since }) => ({
      kind,
      rows: all
        .filter((row) => {
          if (row.kind !== kind) return false;
          const key = `${kind}/${row.replica_id}`;
          const body = JSON.stringify(row);
          const isNew = handedOut.get(key) !== body;
          handedOut.set(key, body);
          return !since || isNew;
        })
        .sort((a, b) => hlcCompare(a.updated_at_ts, b.updated_at_ts))
        // Applying a row changes it in place.
        .map((row) => structuredClone(row)),
    }));
  };

  return {
    pullBatch,
    pull: async (kind, since) => (await pullBatch([{ kind, since }]))[0]!.rows,
    push: async (rows) => {
      const own = rows.filter(({ kind }) => !KINDS_WITH_FILES.has(kind));
      if (own.length) await table.push(own.map((r) => ({ ...r, user_id: OWN_CLOUD_USER_ID })));
      return rows;
    },
  };
};
