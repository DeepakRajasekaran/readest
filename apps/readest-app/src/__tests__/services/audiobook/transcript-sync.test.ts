import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { BookDataDestination } from '@/services/sync/bookData/types';
import { loadTranscript, saveTranscript } from '@/services/audiobook/align/alignmentStore';
import { pullTranscripts, pushTranscripts } from '@/services/audiobook/align/transcriptSync';
import type { AudiobookFile } from '@/types/book';
import type { AppService } from '@/types/system';

const cloud = new Map<string, ArrayBuffer>();
const destination: BookDataDestination = {
  id: 'webdav',
  list: async (hash, kind) =>
    new Set(
      [...cloud.keys()].flatMap((path) =>
        path.startsWith(`${hash}/${kind}/`) ? [path.split('/').at(-1)!] : [],
      ),
    ),
  read: async (hash, kind, name) => cloud.get(`${hash}/${kind}/${name}`) ?? null,
  write: async (hash, kind, name, body) => {
    cloud.set(`${hash}/${kind}/${name}`, body as ArrayBuffer);
  },
};
vi.mock('@/services/sync/bookData/destinationsFor', () => ({
  getBookDataDestinations: async () => [destination],
}));

const createDevice = () => {
  const files = new Map<string, string>();
  return {
    createDir: async () => {},
    writeFile: async (path: string, _base: string, body: string) => void files.set(path, body),
    readFile: async (path: string) => {
      if (!files.has(path)) throw new Error('missing');
      return files.get(path)!;
    },
  } as unknown as AppService;
};

// Each device keeps the recording somewhere else.
const recording = (path: string, name = 'one.mp3'): AudiobookFile => ({
  id: name,
  name,
  path,
  duration: 100.4,
});
const heard = (file: AudiobookFile, until: number) => ({
  audioHref: file.path,
  duration: file.duration,
  words: [{ text: 'hello', start: 1, end: 2 }],
  covered: [[0, until]] as [number, number][],
});

describe('transcripts on other devices', () => {
  beforeEach(() => cloud.clear());

  test('a recording heard on one device is not heard again on the other', async () => {
    const [desktop, phone] = [createDevice(), createDevice()];
    const here = recording('/music/one.mp3');
    const there = recording('hash/audiobook/one.mp3');
    await saveTranscript(desktop, 'hash', here, heard(here, 100.4));
    await pushTranscripts(desktop, 'hash', [here]);

    expect(await pullTranscripts(phone, 'hash', [there])).toBe(1);
    expect(await loadTranscript(phone, 'hash', there)).toEqual(heard(there, 100.4));
    expect(await pullTranscripts(phone, 'hash', [there])).toBe(0);
  });

  test('a file heard in part, or another recording, stays where it is', async () => {
    const device = createDevice();
    const part = recording('/music/one.mp3');
    await saveTranscript(device, 'hash', part, heard(part, 60));
    await pushTranscripts(device, 'hash', [part]);
    expect(cloud.size).toBe(0);

    const whole = recording('/music/two.mp3', 'two.mp3');
    await saveTranscript(device, 'hash', whole, heard(whole, 100.4));
    await pushTranscripts(device, 'hash', [whole]);
    expect(await pullTranscripts(createDevice(), 'hash', [part])).toBe(0);
  });
});
