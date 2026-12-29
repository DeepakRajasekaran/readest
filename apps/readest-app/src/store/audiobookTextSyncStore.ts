import { create } from 'zustand';
import i18n from '@/i18n/i18n';
import type { BookDoc } from '@/libs/document';
import {
  createTranscriber,
  ensureModel,
  loadTranscriptionConfig,
} from '@/services/audiobook/align/transcribe';
import { syncAudiobookText } from '@/services/audiobook/align/textSync';
import { pullTranscripts, pushTranscripts } from '@/services/audiobook/align/transcriptSync';
import {
  TEXT_SIDECAR_KINDS,
  tracksFromSidecars,
} from '@/services/audiobook/sidecars/sidecarTracks';
import type { EnvConfigType } from '@/services/environment';
import { asTTSController, ttsSessionManager } from '@/services/tts/TTSSessionManager';
import type { AudiobookAlignmentRef, AudiobookSidecar, PairedAudiobook } from '@/types/book';
import type { AppService } from '@/types/system';
import { getBookLangCode } from '@/utils/book';
import { eventDispatcher } from '@/utils/event';
import { useBookDataStore } from './bookDataStore';
import { useReaderStore } from './readerStore';
import { useSettingsStore } from './settingsStore';

const _ = (key: string, options?: Record<string, string>) =>
  i18n.t(key, { defaultValue: key, ...options });

export interface AudiobookTextSync {
  status: 'running' | 'error';
  /** How much of the recording is transcribed, or of the model downloaded, 0..1. */
  ratio: number;
  isDownloading?: boolean;
  error?: string;
}

/** A subtitle or sync file, already opened when it was just picked. */
export type SidecarInput = AudiobookSidecar & { file?: File };

interface StartOptions {
  envConfig: EnvConfigType;
  appService: AppService;
  bookKey: string;
  bookDoc: BookDoc;
  sidecars?: SidecarInput[];
  /** Go on only with what was started before, here or on another device. */
  resume?: boolean;
}

interface AudiobookTextSyncState {
  syncs: Record<string, AudiobookTextSync | undefined>;
  /**
   * Times the text of a paired audiobook in the background, until it is done,
   * stopped, or the book is paired with another one. Resolves with how many
   * sections are highlighted.
   */
  start: (options: StartOptions) => Promise<number>;
  stop: (bookHash: string) => void;
  /** Stops, and does not go on when the book is opened again. */
  cancel: (envConfig: EnvConfigType, bookKey: string) => Promise<void>;
}

const running = new Map<string, AbortController>();

const savePairing = async (
  envConfig: EnvConfigType,
  bookKey: string,
  update: (audiobook: PairedAudiobook) => PairedAudiobook,
): Promise<PairedAudiobook | null> => {
  const { getConfig, setConfig, saveConfig } = useBookDataStore.getState();
  const config = getConfig(bookKey);
  if (!config?.audiobook) return null;
  const audiobook = update(config.audiobook);
  setConfig(bookKey, { audiobook });
  const { settings } = useSettingsStore.getState();
  await saveConfig(envConfig, bookKey, { ...config, audiobook }, settings);
  return audiobook;
};

export const useAudiobookTextSyncStore = create<AudiobookTextSyncState>((set, get) => ({
  syncs: {},

  start: async ({ envConfig, appService, bookKey, bookDoc, sidecars, resume }) => {
    const bookHash = bookKey.split('-')[0]!;
    const audiobook = useBookDataStore.getState().getConfig(bookKey)?.audiobook;
    // A streamed recording is on a server: there is no file to listen to.
    if (!audiobook || audiobook.source) return 0;
    get().stop(bookHash);

    const abort = new AbortController();
    running.set(bookHash, abort);
    const report = (sync: AudiobookTextSync | undefined) => {
      if (running.get(bookHash) !== abort) return;
      set((state) => ({ syncs: { ...state.syncs, [bookHash]: sync } }));
    };
    if (!resume) report({ status: 'running', ratio: 0 });

    const onSynced = async (refs: AudiobookAlignmentRef[]) => {
      if (
        useBookDataStore.getState().getConfig(bookKey)?.audiobook?.createdAt !== audiobook.createdAt
      ) {
        abort.abort();
        return;
      }
      const updated = await savePairing(envConfig, bookKey, (current) => ({
        ...current,
        alignments: {
          ...current.alignments,
          ...Object.fromEntries(refs.map((ref) => [ref.sectionKey, ref])),
        },
      }));
      await eventDispatcher.dispatch('audiobook-text-synced', { bookHash, audiobook: updated });
    };

    try {
      const texts = [];
      for (const sidecar of (sidecars ?? audiobook.sidecars ?? []) as SidecarInput[]) {
        if (!TEXT_SIDECAR_KINDS.has(sidecar.kind)) continue;
        const file = sidecar.file ?? (await appService.openFile(sidecar.path, 'None'));
        texts.push({ ...sidecar, text: await file.text() });
      }
      const tracks = await tracksFromSidecars(texts, audiobook.files, bookDoc);
      const language = getBookLangCode(bookDoc.metadata?.language);
      const pulled = tracks.length
        ? 0
        : await pullTranscripts(appService, bookHash, audiobook.files);
      if (resume && !pulled && audiobook.textSynced !== false) {
        // Done before this cloud was connected, perhaps.
        if (audiobook.textSynced) void pushTranscripts(appService, bookHash, audiobook.files);
        return 0;
      }
      const canTranscribe = !tracks.length && (!resume || audiobook.textSynced === false);
      const transcription = loadTranscriptionConfig(appService);
      const local = canTranscribe
        ? await createTranscriber(appService, transcription, language)
        : null;
      let heard = 0;
      // The model comes with the first thing to transcribe: another device may
      // have done it all.
      const transcriber = local && {
        ...local,
        transcribe: async (...args: Parameters<typeof local.transcribe>) => {
          await ensureModel(
            appService,
            transcription,
            (ratio) => report({ status: 'running', ratio, isDownloading: true }),
            abort.signal,
          );
          report({ status: 'running', ratio: heard });
          return local.transcribe(...args);
        },
      };
      if (transcriber) {
        await savePairing(envConfig, bookKey, (current) => ({ ...current, textSynced: false }));
      }
      const { sections, isWhole } = await syncAudiobookText({
        appService,
        bookHash,
        book: bookDoc,
        audiobook,
        tracks,
        ...(transcriber ? { transcriber } : {}),
        sectionIndex: () => useReaderStore.getState().getProgress(bookKey)?.index,
        voiceAt: () => {
          const session = ttsSessionManager.getSessionByHash(bookHash);
          return asTTSController(session?.controller)?.getRecordingPosition() ?? null;
        },
        signal: abort.signal,
        onProgress: ({ done, total }) => {
          if (!transcriber) return;
          heard = total > 0 ? done / total : 0;
          report({ status: 'running', ratio: heard });
        },
        onSynced,
      });
      if (isWhole) {
        await savePairing(envConfig, bookKey, (current) => ({ ...current, textSynced: true }));
        if (transcriber) void pushTranscripts(appService, bookHash, audiobook.files);
      }
      report(undefined);
      return sections;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      report(abort.signal.aborted ? undefined : { status: 'error', ratio: 0, error: message });
      if (!abort.signal.aborted) {
        console.error('[audiobook] text sync failed', error);
        if (!resume) {
          eventDispatcher.dispatch('toast', {
            type: 'error',
            message: _('Text highlighting failed: {{error}}', { error: message }),
          });
        }
      }
      return 0;
    } finally {
      if (running.get(bookHash) === abort) running.delete(bookHash);
    }
  },

  stop: (bookHash) => {
    running.get(bookHash)?.abort();
    running.delete(bookHash);
    set((state) => ({ syncs: { ...state.syncs, [bookHash]: undefined } }));
  },

  cancel: async (envConfig, bookKey) => {
    get().stop(bookKey.split('-')[0]!);
    await savePairing(envConfig, bookKey, ({ textSynced: _, ...audiobook }) => audiobook);
  },
}));
