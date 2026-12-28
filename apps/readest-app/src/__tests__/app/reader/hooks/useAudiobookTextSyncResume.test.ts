import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useAudiobookTextSyncResume } from '@/app/reader/hooks/useAudiobookTextSyncResume';
import { pushTranscripts } from '@/services/audiobook/align/transcriptSync';
import { useBookDataStore } from '@/store/bookDataStore';

const appService = {};
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {}, appService }) }));
vi.mock('@/services/audiobook/align/transcriptSync', () => ({
  pullTranscripts: vi.fn(async () => 0),
  pushTranscripts: vi.fn(async () => 1),
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('shares a finished transcript with a cloud connected later', async () => {
  const files = [{ id: 'one', name: 'one.mp3', path: '/one.mp3', duration: 10 }];
  vi.spyOn(useBookDataStore.getState(), 'getConfig').mockReturnValue({
    audiobook: { files, chapters: [], createdAt: 1, textSynced: true },
  } as unknown as ReturnType<ReturnType<typeof useBookDataStore.getState>['getConfig']>);
  vi.spyOn(useBookDataStore.getState(), 'getBookData').mockReturnValue({
    bookDoc: { metadata: {} },
  } as unknown as ReturnType<ReturnType<typeof useBookDataStore.getState>['getBookData']>);

  renderHook(() => useAudiobookTextSyncResume('hash-1'));
  await vi.advanceTimersByTimeAsync(6_000);

  expect(pushTranscripts).toHaveBeenCalledWith(appService, 'hash', files);
});
