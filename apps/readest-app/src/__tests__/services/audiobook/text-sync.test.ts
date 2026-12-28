// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { BookDoc } from '@/libs/document';
import {
  loadSectionAlignment,
  loadTranscript,
  transcriptName,
} from '@/services/audiobook/align/alignmentStore';
import { alignBook } from '@/services/audiobook/align/bookAligner';
import { syncAudiobookText, type TextSyncInput } from '@/services/audiobook/align/textSync';
import { tracksFromSidecars } from '@/services/audiobook/sidecars/sidecarTracks';
import { getAudiobookTranscriptsDirectory } from '@/services/audiobook/storage';
import {
  findPairedAudiobookSection,
  getPairedSectionAudioSpan,
  loadPairedAudiobookSection,
  narratedAudioChapters,
  narratedSectionAt,
} from '@/services/tts/pairedAudiobook';
import type { AudiobookAlignmentRef, AudiobookFile, PairedAudiobook } from '@/types/book';

vi.mock('@/services/audiobook/align/bookAligner', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/audiobook/align/bookAligner')>();
  return { ...original, alignBook: vi.fn(original.alignBook) };
});

const WORDS_PER_CHAPTER = 900;
const SECONDS_PER_WORD = 0.5;
const CHAPTER_SEC = WORDS_PER_CHAPTER * SECONDS_PER_WORD;

// Every word is its own, so that where it is heard is known.
const letters = (n: number) => [...String(n)].map((digit) => 'abcdefghij'[Number(digit)]).join('');
const chapterWords = (chapter: number) =>
  Array.from({ length: WORDS_PER_CHAPTER }, (_, i) => `w${letters(chapter)}x${letters(i)}`);
const chapterHtml = (chapter: number) => {
  const words = chapterWords(chapter);
  let html = '';
  for (let i = 0; i < words.length; i += 10) {
    html += `<p id="s${i}">${words.slice(i, i + 10).join(' ')}.</p>`;
  }
  return html;
};

const CHAPTERS = [1, 2, 3, 4];
const parse = (html: string) =>
  new DOMParser().parseFromString(`<html><body>${html}</body></html>`, 'text/html');

const createBook = (): BookDoc =>
  ({
    metadata: { title: 'Book', author: '' },
    toc: [
      { id: 0, label: 'Title Page', href: 'title.xhtml', index: 0 },
      ...CHAPTERS.map((n) => ({ id: n, label: `Chapter ${n}`, href: `ch${n}.xhtml`, index: n })),
    ],
    sections: [
      { id: 'title.xhtml', html: '<h1>The Book</h1>' },
      ...CHAPTERS.map((n) => ({ id: `ch${n}.xhtml`, html: chapterHtml(n) })),
    ].map(({ id, html }) => ({
      id,
      href: id,
      size: html.length,
      createDocument: async () => parse(html),
    })),
    splitTOCHref: (href: string) => [href.split('#')[0]!, href.split('#')[1] ?? null],
  }) as unknown as BookDoc;

const wholeBook: AudiobookFile = {
  id: 'audio-0',
  name: 'book.mp3',
  path: '/audio/book.mp3',
  linked: true,
  duration: CHAPTER_SEC * CHAPTERS.length,
};
const spokenWords = CHAPTERS.flatMap(chapterWords).map((text, i) => ({
  text,
  start: i * SECONDS_PER_WORD,
  end: (i + 1) * SECONDS_PER_WORD,
}));

const createPairing = (overrides: Partial<PairedAudiobook> = {}): PairedAudiobook => ({
  version: 1,
  files: [wholeBook],
  chapters: [{ id: 'c0', fileId: 'audio-0', label: 'book', start: 0, end: wholeBook.duration }],
  mappings: ['title', 'ch1', 'ch2', 'ch3', 'ch4'].map((name) => ({
    ebookChapterId: `${name}.xhtml`,
    audioChapterId: 'c0',
  })),
  createdAt: 1,
  ...overrides,
});

const createStorage = () => {
  const files = new Map<string, string>();
  return {
    files,
    createDir: vi.fn(async () => {}),
    writeFile: vi.fn(async (path: string, _base: string, content: string) => {
      files.set(path, content);
    }),
    readFile: vi.fn(async (path: string) => {
      const content = files.get(path);
      if (content === undefined) throw new Error('not found');
      return content;
    }),
  };
};

describe('syncAudiobookText', () => {
  let storage: ReturnType<typeof createStorage>;
  let refs: AudiobookAlignmentRef[];
  const transcribe = vi.fn(async (_file: AudiobookFile, begin: number, end: number) =>
    spokenWords.filter(({ start }) => start >= begin && start < end),
  );
  const run = (input: Partial<TextSyncInput> = {}) =>
    syncAudiobookText({
      appService: storage as never,
      bookHash: 'hash',
      book: createBook(),
      audiobook: createPairing(),
      transcriber: { transcribe, source: 'whisper-local' },
      signal: new AbortController().signal,
      onSynced: async (synced) => {
        refs.push(...synced);
      },
      ...input,
    });

  beforeEach(() => {
    storage = createStorage();
    refs = [];
    transcribe.mockClear();
    vi.mocked(alignBook).mockClear();
  });
  /** What counts in the end: all chapters are timed again once the whole recording is heard. */
  const lastRefs = () => [...new Map(refs.map((ref) => [ref.sectionKey, ref])).values()];

  test('times all chapters of a book in one file without chapters', async () => {
    expect(await run()).toMatchObject({ sections: 4 });
    expect(lastRefs().map(({ sectionKey }) => sectionKey)).toEqual(
      CHAPTERS.map((n) => `ch${n}.xhtml`),
    );
    for (const [i, { spans }] of lastRefs().entries()) {
      expect(spans[0]!.audioHref).toBe(wholeBook.path);
      expect(Math.abs(spans[0]!.begin - i * CHAPTER_SEC)).toBeLessThan(1);
      expect(Math.abs(spans[0]!.end - (i + 1) * CHAPTER_SEC)).toBeLessThan(1);
    }
  });

  test('uses what another device heard where nothing can be transcribed', async () => {
    expect(await run()).toEqual({ sections: 4, isWhole: true });
    refs = [];
    transcribe.mockClear();
    expect(await run({ transcriber: undefined })).toEqual({ sections: 4, isWhole: true });
    expect(refs).toHaveLength(4);
    expect(transcribe).not.toHaveBeenCalled();
  });

  test('goes through the chapters around what was just heard, not through the book', async () => {
    await run();
    const lengths = vi.mocked(alignBook).mock.calls.map(([sections]) => sections.length);
    expect(lengths.length).toBeGreaterThan(4);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(2);
  });

  test('times a chapter that has pages after it which nobody reads', async () => {
    const book = createBook();
    book.sections[2]!.createDocument = async () => parse(chapterHtml(2) + chapterHtml(9));
    await run({ book });
    const second = lastRefs().find(({ sectionKey }) => sectionKey === 'ch2.xhtml');
    expect(second!.spans[0]!.begin).toBeCloseTo(CHAPTER_SEC, 0);
    expect(Math.abs(second!.spans[0]!.end - CHAPTER_SEC * 2)).toBeLessThan(5);
  });

  test('leaves alone what is timed already when the book is opened again', async () => {
    await run();
    const alignments = Object.fromEntries(refs.map((ref) => [ref.sectionKey, ref]));
    refs = [];
    const audiobook = createPairing({ alignments });
    expect(await run({ audiobook })).toEqual({ sections: 4, isWhole: true });
    expect(refs).toEqual([]);
  });

  test('hears nothing again when this device measures the recording a little longer', async () => {
    await run();
    transcribe.mockClear();
    const files = [{ ...wholeBook, duration: wholeBook.duration + 0.3 }];
    expect(await run({ audiobook: createPairing({ files }) })).toMatchObject({ isWhole: true });
    expect(transcribe).not.toHaveBeenCalled();
  });

  test('begins with the chapter being read', async () => {
    await run({ sectionIndex: 3 });
    expect(refs[0]!.sectionKey).toBe('ch3.xhtml');
    expect(lastRefs()).toHaveLength(4);
  });

  test('looks before the place where the chapter being read was guessed, once it is not there', async () => {
    const chapters = [0, 2].map((n) => ({
      id: `c${n}`,
      fileId: 'audio-0',
      label: `${n}`,
      start: n * CHAPTER_SEC,
      end: (n + 2) * CHAPTER_SEC,
    }));
    // Chapter two is read from 1 * CHAPTER_SEC.
    const mappings = [
      { ebookChapterId: 'ch1.xhtml', audioChapterId: 'c0' },
      { ebookChapterId: 'ch2.xhtml', audioChapterId: 'c2' },
    ];
    await run({ audiobook: createPairing({ chapters, mappings }), sectionIndex: 2 });
    expect(lastRefs().map(({ sectionKey }) => sectionKey)).toEqual([
      'ch3.xhtml',
      'ch2.xhtml',
      'ch4.xhtml',
      'ch1.xhtml',
    ]);
  });

  test('goes on where it was stopped', async () => {
    const abort = new AbortController();
    const stopped = run({
      signal: abort.signal,
      onProgress: ({ done, total }) => {
        if (done > total / 2) abort.abort();
      },
    });
    await expect(stopped).rejects.toThrow();
    const before = transcribe.mock.calls.length;
    expect(before).toBeLessThan(10);

    await run();
    expect(transcribe).toHaveBeenCalledTimes(Math.ceil(wholeBook.duration / 180));
    expect(new Set(refs.map(({ sectionKey }) => sectionKey)).size).toBe(4);
  });

  /** Audio files with these words in them, and what hears them. */
  const createFiles = (names: string[], wordsOf: (i: number) => string[]) => {
    const files = names.map(
      (relativePath, i): AudiobookFile => ({
        id: `audio-${i}`,
        name: relativePath.split('/').at(-1)!,
        relativePath,
        path: `/audio/${relativePath}`,
        linked: true,
        duration: wordsOf(i).length * SECONDS_PER_WORD,
      }),
    );
    const transcriber: TextSyncInput['transcriber'] = {
      source: 'whisper-local',
      transcribe: async (file, begin, end) =>
        wordsOf(files.indexOf(file))
          .map((text, i) => ({
            text,
            start: i * SECONDS_PER_WORD,
            end: (i + 1) * SECONDS_PER_WORD,
          }))
          .filter(({ start }) => start >= begin && start < end),
    };
    return { files, transcriber };
  };

  describe('a file of more than an hour', () => {
    const { files, transcriber } = createFiles(['long.mp3'], () =>
      [1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap(chapterWords),
    );
    const [file] = files as [AudiobookFile];
    const audiobook = createPairing({ files });

    test('is saved by the hour, so that each save is short', async () => {
      await run({ audiobook, transcriber });
      const saved = storage.writeFile.mock.calls
        .map(([, , content]) => JSON.parse(content) as { covered?: [number, number][] })
        .flatMap(({ covered }) => covered ?? []);
      expect(Math.max(...saved.map(([from, to]) => to - from))).toBe(3600);

      const { covered, words } = await loadTranscript(storage as never, 'hash', file);
      expect(covered).toEqual([[0, file.duration]]);
      expect(words).toHaveLength(WORDS_PER_CHAPTER * 9);
    });

    test('that was once saved whole keeps what was heard of it', async () => {
      const heard = await transcriber!.transcribe(
        file,
        0,
        file.duration,
        new AbortController().signal,
      );
      const words = heard.filter(({ start }) => start < 1800 || start >= 2700);
      const path = `${getAudiobookTranscriptsDirectory('hash')}/${transcriptName(file)}`;
      const covered = [
        [0, 1800],
        [2700, file.duration],
      ];
      storage.files.set(path, JSON.stringify({ words, covered }));
      const listen = vi.fn(transcriber!.transcribe);
      await run({ audiobook, transcriber: { ...transcriber!, transcribe: listen } });
      expect(listen.mock.calls.map(([, begin]) => begin)).toEqual([1800, 1980, 2160, 2340, 2520]);
      expect((await loadTranscript(storage as never, 'hash', file)).words).toEqual(heard);
    });
  });

  test('goes on with files that have the same name and length in every folder', async () => {
    const { files, transcriber } = createFiles(
      CHAPTERS.map((n) => `Chapter ${n}/01.mp3`),
      (i) => chapterWords(CHAPTERS[i]!),
    );
    const audiobook = createPairing({ files });
    const abort = new AbortController();
    const stopped = run({
      audiobook,
      transcriber,
      signal: abort.signal,
      onProgress: ({ done, total }) => {
        if (done >= total / 2) abort.abort();
      },
    });
    await expect(stopped).rejects.toThrow();

    refs = [];
    expect(await run({ audiobook, transcriber })).toEqual({ sections: 4, isWhole: true });
    expect(lastRefs().map(({ spans }) => spans.map(({ audioHref }) => audioHref))).toEqual(
      files.map(({ path }) => [path]),
    );
  });

  test('finds the start of the chapter being read once the file before it is heard', async () => {
    const words = CHAPTERS.slice(0, 2).flatMap(chapterWords);
    const cut = WORDS_PER_CHAPTER + 20;
    const { files, transcriber } = createFiles(['1.mp3', '2.mp3'], (i) =>
      i ? words.slice(cut) : words.slice(0, cut),
    );
    const chapters = files.map(({ id, duration }) => ({
      id,
      fileId: id,
      label: id,
      start: 0,
      end: duration,
    }));
    const mappings = files.map(({ id }, i) => ({
      ebookChapterId: `ch${i + 1}.xhtml`,
      audioChapterId: id,
    }));
    const audiobook = createPairing({ files, chapters, mappings });
    await run({ audiobook, transcriber, sectionIndex: 2 });
    const second = refs.filter(({ sectionKey }) => sectionKey === 'ch2.xhtml');
    expect(second[0]!.spans.map(({ audioHref }) => audioHref)).toEqual(['/audio/2.mp3']);
    expect(second.at(-1)!.spans.map(({ audioHref }) => audioHref)).toEqual([
      '/audio/1.mp3',
      '/audio/2.mp3',
    ]);
  });

  test('highlights the sentence that is read, and turns to where chapters really are', async () => {
    await run();
    const book = createBook();
    const alignments = Object.fromEntries(refs.map((ref) => [ref.sectionKey, ref]));
    const pairing = createPairing({ alignments });

    // The title page is not read: the recording starts with chapter one.
    expect(findPairedAudiobookSection(book, pairing, 0, 1)).toBe(1);
    expect(narratedSectionAt(book, pairing, wholeBook.path, CHAPTER_SEC * 2.5)).toBe(3);
    expect(narratedAudioChapters(book, pairing).map(({ sectionIndex }) => sectionIndex)).toEqual([
      1,
    ]);

    const doc = parse(chapterHtml(2));
    const alignment = await loadSectionAlignment(storage as never, alignments['ch2.xhtml']!);
    const section = loadPairedAudiobookSection(book, pairing, 2, doc, 'en', alignment)!;
    expect(section.textTiming).toBe('exact');
    expect(section.pars).toHaveLength(90);
    expect(section.pars[30]!.range.toString()).toBe(
      `${chapterWords(2).slice(300, 310).join(' ')}.`,
    );
    expect(section.pars[30]!.clipBegin).toBeCloseTo(CHAPTER_SEC + 150, 0);
  });

  test('places chapters that are not timed yet between those that are', () => {
    const book = createBook();
    const at = (begin: number, end: number, key: string) => ({
      [key]: { sectionKey: key, spans: [{ audioHref: wholeBook.path, begin, end }] },
    });
    const pairing = createPairing({
      alignments: at(100, 700, 'ch2.xhtml') as unknown as PairedAudiobook['alignments'],
    });
    expect(getPairedSectionAudioSpan(book, pairing, 3)!.clipBegin).toBe(700);
    expect(getPairedSectionAudioSpan(book, pairing, 1)!.clipEnd).toBe(100);
  });
});

describe('tracksFromSidecars', () => {
  const book = createBook();
  const files: AudiobookFile[] = [
    { id: 'a', name: '01.mp3', path: '/01.mp3', duration: 10 },
    { id: 'b', name: '02.mp3', path: '/02.mp3', duration: 10 },
  ];
  const srt = (start: number, text: string) =>
    `1\n00:00:0${start},000 --> 00:00:0${start + 1},000\n${text}\n`;
  const words = (tracks: Awaited<ReturnType<typeof tracksFromSidecars>>) =>
    tracks.map(({ audioHref, words }) => [
      audioHref,
      words.map(({ text, start }) => [text, start]),
    ]);

  test('gives each file its own subtitles', async () => {
    const tracks = await tracksFromSidecars(
      [
        { kind: 'srt', name: '02.srt', targetFileId: 'b', text: srt(2, 'two') },
        { kind: 'srt', name: '01.srt', targetFileId: 'a', text: srt(1, 'one') },
      ],
      files,
      book,
    );
    expect(words(tracks)).toEqual([
      ['/02.mp3', [['two', 2]]],
      ['/01.mp3', [['one', 1]]],
    ]);
  });

  test('runs one subtitle file on over all the files', async () => {
    const text = `${srt(1, 'one')}\n2\n00:00:12,000 --> 00:00:13,000\ntwo\n`;
    const tracks = await tracksFromSidecars([{ kind: 'srt', name: 'all.srt', text }], files, book);
    expect(words(tracks)).toEqual([
      ['/01.mp3', [['one', 1]]],
      ['/02.mp3', [['two', 2]]],
    ]);
  });

  test('takes the text a SMIL file times from the book', async () => {
    const text = `<smil xmlns="http://www.w3.org/ns/SMIL"><body><par>
      <text src="../text/ch1.xhtml#s0"/><audio src="../audio/01.mp3" clipBegin="0s" clipEnd="5s"/>
    </par></body></smil>`;
    const [track] = await tracksFromSidecars(
      [{ kind: 'smil', name: 'smil/ch1.smil', text }],
      files,
      book,
    );
    expect(track!.audioHref).toBe('/01.mp3');
    expect(track!.words[0]).toMatchObject({ text: chapterWords(1)[0], start: 0 });
    expect(track!.words).toHaveLength(10);
  });
});
