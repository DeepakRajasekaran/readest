import { beforeEach, expect, test, vi } from 'vitest';
import { ensureModel } from '@/services/audiobook/align/transcribe';
import { syncAudiobookText, type TextSyncInput } from '@/services/audiobook/align/textSync';
import type { BookDoc } from '@/libs/document';
import type { EnvConfigType } from '@/services/environment';
import { useAudiobookTextSyncStore } from '@/store/audiobookTextSyncStore';
import { useBookDataStore } from '@/store/bookDataStore';
import type { AppService } from '@/types/system';

const steps: string[] = [];
vi.mock('@/services/audiobook/align/transcribe', () => ({
  loadTranscriptionConfig: () => ({ mode: 'local' }),
  createTranscriber: async () => ({
    source: 'whisper-local',
    transcribe: async () => {
      steps.push('transcribe');
      return [];
    },
  }),
  ensureModel: vi.fn(async () => void steps.push('model')),
}));
vi.mock('@/services/audiobook/align/transcriptSync', () => ({
  pullTranscripts: async () => 1,
  pushTranscripts: async () => 0,
}));
vi.mock('@/services/audiobook/align/textSync', () => ({ syncAudiobookText: vi.fn() }));

const session = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@/services/tts/TTSSessionManager', () => ({
  asTTSController: (source: unknown) => source ?? null,
  ttsSessionManager: {
    getSessionByHash: (hash: string) => (hash === 'hash' ? session.current : null),
  },
}));

const file = { id: 'one', name: 'one.mp3', path: '/one.mp3', duration: 10 };
const start = () =>
  useAudiobookTextSyncStore.getState().start({
    envConfig: {} as EnvConfigType,
    appService: {} as AppService,
    bookKey: 'hash-1',
    bookDoc: { metadata: {} } as BookDoc,
  });

beforeEach(() => {
  steps.length = 0;
  vi.mocked(ensureModel).mockClear();
  const store = useBookDataStore.getState();
  vi.spyOn(store, 'getConfig').mockReturnValue({
    audiobook: { files: [file], chapters: [], createdAt: 1 },
  } as unknown as ReturnType<typeof store.getConfig>);
  vi.spyOn(store, 'setConfig').mockReturnValue(undefined);
  vi.spyOn(store, 'saveConfig').mockResolvedValue(undefined);
});

test('needs no speech model when another device has transcribed it all', async () => {
  vi.mocked(syncAudiobookText).mockResolvedValue({ sections: 5, isWhole: true });

  expect(await start()).toBe(5);
  expect(ensureModel).not.toHaveBeenCalled();
});

test('gets the speech model before the first transcription', async () => {
  vi.mocked(syncAudiobookText).mockImplementation(
    async ({ transcriber, signal }: TextSyncInput) => {
      await transcriber!.transcribe(file, 0, 10, signal);
      return { sections: 1, isWhole: true };
    },
  );

  await start();
  expect(steps).toEqual(['model', 'transcribe']);
});

test('knows where the recording plays', async () => {
  let voiceAt: TextSyncInput['voiceAt'];
  vi.mocked(syncAudiobookText).mockImplementation(async (input: TextSyncInput) => {
    voiceAt = input.voiceAt;
    return { sections: 1, isWhole: true };
  });
  await start();

  expect(voiceAt?.()).toBeNull();
  const position = { audioHref: '/one.mp3', seconds: 7 };
  session.current = { controller: { getRecordingPosition: () => position } };
  expect(voiceAt?.()).toEqual(position);
});
