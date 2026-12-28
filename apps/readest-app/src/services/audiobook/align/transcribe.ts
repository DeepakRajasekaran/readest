import { invoke } from '@tauri-apps/api/core';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { isTauriAppPlatform } from '@/services/environment';
import type { AudiobookAlignmentSource, AudiobookFile } from '@/types/book';
import type { AppService } from '@/types/system';
import { stubTranslation as _ } from '@/utils/misc';
import { tauriDownload } from '@/utils/transfer';
import { flattenSegmentsToWords, parseTranscriptJsonToSegments } from '../sidecars/parseSidecars';
import { shiftSegment } from '../sidecars/sidecarTracks';
import type { TimedWord } from '../sidecars/types';

export type TranscriptionMode = 'off' | 'local' | 'server';

export interface TranscriptionConfig {
  mode: TranscriptionMode;
  /** OpenAI-compatible `/v1/audio/transcriptions` base URL (e.g. `http://localhost:8000`). */
  endpointUrl?: string;
  apiKey?: string;
  model?: string;
  /** Used instead of the bundled program and the downloaded model. */
  localBinaryPath?: string;
  localModelPath?: string;
}

/** Writes down the words of a span of an audio file, timed from the file's start. */
export type Transcriber = (
  file: AudiobookFile,
  begin: number,
  end: number,
  signal: AbortSignal,
) => Promise<TimedWord[]>;

const CONFIG_KEY = 'readest-audiobook-transcription';

/** iOS lets an app start no other program, so whisper-cli can't run there. */
export const canTranscribeLocally = (appService: AppService): boolean =>
  appService.appPlatform === 'tauri' && !appService.isIOSApp;

export const loadTranscriptionConfig = (appService: AppService): TranscriptionConfig => {
  const fallback: TranscriptionConfig = {
    mode: canTranscribeLocally(appService) ? 'local' : 'off',
  };
  try {
    const saved = JSON.parse(localStorage.getItem(CONFIG_KEY) ?? 'null') as TranscriptionConfig;
    return saved?.mode ? saved : fallback;
  } catch {
    return fallback;
  }
};

export const saveTranscriptionConfig = (config: TranscriptionConfig): void =>
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config));

// ── On this device ──────────────────────────────────────────────────

// The smallest model gets enough words right to find them in the book, and is
// several times faster than the next one.
const MODEL_FILE = 'ggml-tiny.bin';
const MODEL_PATH = `whisper/${MODEL_FILE}`;
const MODEL_URL = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL_FILE}`;
const MODEL_BYTES = 77_691_713;

/** What still has to be there before audio can be transcribed on this device. */
export const getMissingLocalPart = async (
  appService: AppService,
  config: TranscriptionConfig,
): Promise<'program' | 'model' | null> => {
  const found = await invoke<boolean>('whisper_available', {
    binaryPath: config.localBinaryPath || null,
  });
  if (!found) return 'program';
  if (config.localModelPath?.trim()) return null;
  return (await appService.exists(MODEL_PATH, 'Data')) ? null : 'model';
};

const downloadModel = async (
  appService: AppService,
  onProgress: (ratio: number) => void,
  signal?: AbortSignal,
): Promise<void> => {
  await appService.createDir('whisper', 'Data', true);
  // Under another name until it is whole.
  const partial = `${MODEL_PATH}.part`;
  await tauriDownload(
    MODEL_URL,
    await appService.resolveFilePath(partial, 'Data'),
    ({ progress, total }) => onProgress(Math.min(1, progress / (total || MODEL_BYTES))),
    undefined,
    undefined,
    undefined,
    undefined,
    signal,
  );
  await appService.copyFile(partial, 'Data', MODEL_PATH, 'Data');
  await appService.deleteFile(partial, 'Data');
};

let modelDownload: Promise<void> | null = null;

/** Downloads the speech model the first time audio is transcribed on this device. */
export const ensureModel = async (
  appService: AppService,
  config: TranscriptionConfig,
  onProgress: (ratio: number) => void,
  signal?: AbortSignal,
): Promise<void> => {
  if (config.mode !== 'local') return;
  if ((await getMissingLocalPart(appService, config)) !== 'model') return;
  // Two books at once must not write the same file.
  modelDownload ??= downloadModel(appService, onProgress, signal).finally(() => {
    modelDownload = null;
  });
  await modelDownload;
};

const baseOf = (file: AudiobookFile) => (file.linked ? 'None' : 'Books');

const createLocalTranscriber =
  (appService: AppService, config: TranscriptionConfig, language: string): Transcriber =>
  async (file, begin, end) => {
    const { json, offset } = await invoke<{ json: string; offset: number }>(
      'align_audio_chapter_local',
      {
        audioPath: await appService.resolveFilePath(file.path, baseOf(file)),
        clipBegin: begin,
        clipEnd: end,
        modelPath:
          config.localModelPath?.trim() || (await appService.resolveFilePath(MODEL_PATH, 'Data')),
        binaryPath: config.localBinaryPath || null,
        language: language || null,
      },
    );
    return flattenSegmentsToWords(
      parseTranscriptJsonToSegments(json).map((segment) => shiftSegment(segment, offset)),
    );
  };

// ── On a server ─────────────────────────────────────────────────────

const normalizeTranscriptionsUrl = (rawBase: string): string => {
  const base = rawBase.trim().replace(/\/+$/, '');
  if (base.endsWith('/audio/transcriptions')) return base;
  if (base.endsWith('/v1')) return `${base}/audio/transcriptions`;
  return `${base}/v1/audio/transcriptions`;
};

const SAMPLE_RATE = 16_000;

const encodeMonoWav = (samples: Float32Array): Blob => {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeText(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeText(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (const [i, sample] of samples.entries()) {
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 0x7fff, true);
  }
  return new Blob([view], { type: 'audio/wav' });
};

// ponytail: without ffmpeg the whole file is decoded in memory, so an iPhone or a
// browser takes chapter files but not a ten-hour one; decode in parts if needed.
const MAX_DECODED_SECONDS = 2 * 3600;

const createWavCutter = (appService: AppService) => {
  let decoded: { path: string; audio: AudioBuffer } | null = null;
  return async (file: AudiobookFile, begin: number, end: number): Promise<Blob> => {
    if (canTranscribeLocally(appService)) {
      const audioPath = await appService.resolveFilePath(file.path, baseOf(file));
      const wav = await invoke<ArrayBuffer>('cut_audio_span', {
        audioPath,
        clipBegin: begin,
        clipEnd: end,
      });
      return new Blob([wav], { type: 'audio/wav' });
    }
    if (file.duration > MAX_DECODED_SECONDS) {
      throw new Error(_('This audio file is too long to sync on this device.'));
    }
    if (decoded?.path !== file.path) {
      decoded = null;
      const source = await appService.openFile(file.path, baseOf(file));
      const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
      decoded = {
        path: file.path,
        audio: await context.decodeAudioData(await source.arrayBuffer()),
      };
    }
    const samples = decoded.audio.getChannelData(0);
    return encodeMonoWav(
      samples.slice(Math.floor(begin * SAMPLE_RATE), Math.ceil(end * SAMPLE_RATE)),
    );
  };
};

const createServerTranscriber = (
  appService: AppService,
  config: TranscriptionConfig,
  language: string,
): Transcriber => {
  const url = normalizeTranscriptionsUrl(config.endpointUrl ?? '');
  const cutWav = createWavCutter(appService);
  return async (file, begin, end, signal) => {
    const form = new FormData();
    form.append('file', await cutWav(file, begin, end), 'audio.wav');
    form.append('model', config.model?.trim() || 'whisper-1');
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    form.append('timestamp_granularities[]', 'segment');
    if (language) form.append('language', language);
    const apiKey = config.apiKey?.trim();
    const response = await (isTauriAppPlatform() ? tauriFetch : fetch)(url, {
      method: 'POST',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      body: form,
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`${response.status} ${detail.slice(0, 200)}`.trim());
    }
    return flattenSegmentsToWords(
      parseTranscriptJsonToSegments(await response.text()).map((segment) =>
        shiftSegment(segment, begin),
      ),
    );
  };
};

/** The configured way to transcribe, or null when there is none. The model may still be missing. */
export const createTranscriber = async (
  appService: AppService,
  config: TranscriptionConfig,
  language: string,
): Promise<{ transcribe: Transcriber; source: AudiobookAlignmentSource } | null> => {
  if (config.mode === 'local' && canTranscribeLocally(appService)) {
    if ((await getMissingLocalPart(appService, config)) === 'program') return null;
    return {
      transcribe: createLocalTranscriber(appService, config, language),
      source: 'whisper-local',
    };
  }
  if (config.mode === 'server' && config.endpointUrl?.trim()) {
    return {
      transcribe: createServerTranscriber(appService, config, language),
      source: 'whisper-http',
    };
  }
  return null;
};
