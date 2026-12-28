import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppService } from '@/types/system';

const h = vi.hoisted(() => ({ hasProgram: true, hasModel: false, download: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => h.hasProgram) }));
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('@/utils/transfer', () => ({ tauriDownload: h.download }));

import {
  createTranscriber,
  ensureModel,
  loadTranscriptionConfig,
} from '@/services/audiobook/align/transcribe';

const appService = {
  appPlatform: 'tauri',
  isMobileApp: false,
  createDir: vi.fn(),
  resolveFilePath: vi.fn(async (path: string) => `/data/${path}`),
  exists: vi.fn(async () => h.hasModel),
  copyFile: vi.fn(async () => {
    h.hasModel = true;
  }),
  deleteFile: vi.fn(),
} as unknown as AppService;

beforeEach(() => {
  h.hasProgram = true;
  h.hasModel = false;
  h.download.mockReset().mockResolvedValue({});
});

describe('the speech model', () => {
  it('is no reason to leave a new pairing without highlighting', async () => {
    expect(await createTranscriber(appService, { mode: 'local' }, 'en')).not.toBeNull();
    h.hasProgram = false;
    expect(await createTranscriber(appService, { mode: 'local' }, 'en')).toBeNull();
  });

  it('is downloaded once, also for two books at a time', async () => {
    const onProgress = vi.fn();
    await Promise.all([
      ensureModel(appService, { mode: 'local' }, onProgress),
      ensureModel(appService, { mode: 'local' }, onProgress),
    ]);
    await ensureModel(appService, { mode: 'local' }, onProgress);
    expect(h.download).toHaveBeenCalledTimes(1);
  });

  it('runs on an Android phone too, without being set up', async () => {
    const phone = { ...appService, isMobileApp: true, isAndroidApp: true } as AppService;
    const config = loadTranscriptionConfig(phone);
    expect(config.mode).toBe('local');
    expect(await createTranscriber(phone, config, 'en')).not.toBeNull();

    const iPhone = { ...appService, isMobileApp: true, isIOSApp: true } as AppService;
    expect(loadTranscriptionConfig(iPhone).mode).toBe('off');
  });

  it('is not needed with a server', async () => {
    await ensureModel(appService, { mode: 'server', endpointUrl: 'http://x' }, vi.fn());
    expect(h.download).not.toHaveBeenCalled();
  });
});
