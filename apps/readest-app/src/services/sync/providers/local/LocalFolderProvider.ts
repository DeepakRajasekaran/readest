import {
  copyFile,
  exists,
  mkdir,
  readDir,
  readFile,
  readTextFile,
  remove,
  rename,
  stat,
  writeFile,
  writeTextFile,
} from '@tauri-apps/plugin-fs';
import {
  FileEntry,
  FileHead,
  FileSyncError,
  FileSyncProvider,
} from '@/services/sync/file/provider';

/**
 * Local Folder implementation of {@link FileSyncProvider}, designed for
 * user-managed sync folders (Syncthing, Resilio Sync, rclone mount, SMB/NFS,
 * or any external directory). Uses dot-prefixed temp files + atomic rename so
 * background sync daemons never upload half-written JSON files.
 */
const TMP_PREFIX = '.readest-tmp-';

const mapError = (e: unknown): FileSyncError => {
  if (e instanceof FileSyncError) return e;
  const message = e instanceof Error ? e.message : String(e);
  if (/forbidden path|permission denied/i.test(message)) {
    return new FileSyncError(message, 'AUTH_FAILED');
  }
  if (/no such file|not found|os error 2/i.test(message)) {
    return new FileSyncError(message, 'NOT_FOUND');
  }
  return new FileSyncError(message, 'UNKNOWN');
};

const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw mapError(e);
  }
};

const splitPath = (path: string): { dir: string; name: string } => {
  const i = path.lastIndexOf('/');
  return { dir: path.slice(0, i + 1), name: path.slice(i + 1) };
};

export const createLocalFolderProvider = (folderPath: string): FileSyncProvider => {
  const root = folderPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const abs = (path: string): string => {
    const normalized = path.replace(/\\/g, '/');
    return normalized.startsWith('/') ? `${root}${normalized}` : `${root}/${normalized}`;
  };
  const tmpOf = (path: string): string => {
    const { dir } = splitPath(path);
    return `${dir}${TMP_PREFIX}${Math.random().toString(36).slice(2)}`;
  };
  const ensureParent = async (path: string): Promise<void> => {
    const { dir } = splitPath(path);
    if (dir && dir !== '/') {
      const target = abs(dir.replace(/\/+$/, ''));
      if (!(await exists(target))) await mkdir(target, { recursive: true });
    }
  };
  const writeAtomic = async (
    path: string,
    write: (tmpAbs: string) => Promise<void>,
  ): Promise<void> => {
    await ensureParent(path);
    const tmp = tmpOf(path);
    await write(abs(tmp));
    await rename(abs(tmp), abs(path));
  };

  const provider: FileSyncProvider = {
    rootPath: '/',

    readText: (path) =>
      wrap(async () => ((await exists(abs(path))) ? readTextFile(abs(path)) : null)),

    readBinary: (path) =>
      wrap(async () => {
        if (!(await exists(abs(path)))) return null;
        const bytes = await readFile(abs(path));
        return bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer;
      }),

    head: (path): Promise<FileHead | null> =>
      wrap(async () => {
        try {
          const s = await stat(abs(path));
          return { size: s.size ?? undefined };
        } catch (e) {
          if (mapError(e).code === 'NOT_FOUND') return null;
          throw e;
        }
      }),

    list: (path): Promise<FileEntry[]> =>
      wrap(async () => {
        if (!(await exists(abs(path)))) return [];
        const entries = await readDir(abs(path));
        const out: FileEntry[] = [];
        for (const entry of entries) {
          const name = entry.name;
          if (!name || name.startsWith('.')) continue;
          const entryPath = `${path === '/' ? '' : path}/${name}`;
          let size: number | undefined;
          let lastModified: string | undefined;
          try {
            const s = await stat(abs(entryPath));
            size = entry.isDirectory ? undefined : (s.size ?? undefined);
            lastModified = s.mtime ? new Date(s.mtime).toISOString() : undefined;
          } catch {
            // Raced removal or Syncthing atomic swap.
          }
          out.push({
            name,
            path: entryPath,
            isDirectory: !!entry.isDirectory,
            size,
            lastModified,
          });
        }
        return out;
      }),

    writeText: (path, body) => wrap(() => writeAtomic(path, (tmp) => writeTextFile(tmp, body))),

    writeBinary: (path, body) =>
      wrap(() => writeAtomic(path, (tmp) => writeFile(tmp, new Uint8Array(body)))),

    ensureDir: (paths) =>
      wrap(async () => {
        for (const p of paths) {
          if (!(await exists(abs(p)))) await mkdir(abs(p), { recursive: true });
        }
      }),

    deleteDir: (path) =>
      wrap(async () => {
        try {
          await remove(abs(path), { recursive: true });
        } catch (e) {
          if (mapError(e).code !== 'NOT_FOUND') throw e;
        }
      }),
  };

  provider.uploadStream = async (remotePath, localPath) => {
    try {
      await ensureParent(remotePath);
      const tmp = tmpOf(remotePath);
      await copyFile(localPath, abs(tmp));
      await rename(abs(tmp), abs(remotePath));
      return true;
    } catch (e) {
      console.warn('LocalFolderProvider.uploadStream failed', remotePath, e);
      return false;
    }
  };

  provider.downloadStream = async (remotePath, localPath) => {
    try {
      if (!(await exists(abs(remotePath)))) return false;
      await copyFile(abs(remotePath), localPath);
      return true;
    } catch (e) {
      console.warn('LocalFolderProvider.downloadStream failed', remotePath, e);
      return false;
    }
  };

  return provider;
};
