// @vitest-environment node
import { describe, expect, test } from 'vitest';
import {
  analyzeAudiobookEntries,
  parseChaptersText,
  parseCueSheet,
  parseFlexibleNumber,
  parseM3uPlaylist,
} from '@/services/audiobook/analyzer';
import {
  autoMatchAudiobookChapters,
  collectAudiobookTextChaptersWithFallback,
  extractChapterNumber,
  normalizeChapterTitle,
  sortLikeText,
} from '@/services/audiobook/autoMatch';
import { collectAudiobookTextChapters } from '@/services/audiobook/mapping';
import { buildAudiobookChapters } from '@/services/audiobook/metadata';
import type { AudiobookChapter } from '@/types/book';

describe('audiobook analyzer', () => {
  test('parses Arabic, Roman, and spelled numbers', () => {
    expect(parseFlexibleNumber('12')).toBe(12);
    expect(parseFlexibleNumber('XIV')).toBe(14);
    expect(parseFlexibleNumber('Three')).toBe(3);
    expect(parseFlexibleNumber('Twenty-One')).toBe(21);
  });

  test('filters junk, detects duplicates, and orders hierarchical discs/parts', () => {
    const analysis = analyzeAudiobookEntries([
      { path: '/book/__MACOSX/._01.mp3', relativePath: '__MACOSX/._01.mp3', size: 4096 },
      { path: '/book/.DS_Store', relativePath: '.DS_Store', size: 6148 },
      { path: '/book/empty.mp3', relativePath: 'empty.mp3', size: 0 },
      { path: '/book/Part II/01 - Storm.mp3', relativePath: 'Part II/01 - Storm.mp3', size: 5000 },
      { path: '/book/Part I/02 - Calm.mp3', relativePath: 'Part I/02 - Calm.mp3', size: 4000 },
      { path: '/book/Part I/01 - Intro.mp3', relativePath: 'Part I/01 - Intro.mp3', size: 3000 },
      { path: '/book/Copy/01 - Intro.mp3', relativePath: 'Copy/01 - Intro.mp3', size: 3000 },
      { path: '/book/cover.jpg', relativePath: 'cover.jpg', size: 12000 },
      { path: '/book/Part I/01 - Intro.srt', relativePath: 'Part I/01 - Intro.srt', size: 500 },
    ]);

    expect(analysis.audioTracks.map((t) => t.relativePath)).toEqual([
      'Part I/01 - Intro.mp3',
      'Part I/02 - Calm.mp3',
      'Part II/01 - Storm.mp3',
    ]);
    expect(analysis.duplicates).toHaveLength(1);
    expect(analysis.coverImages).toHaveLength(1);
    expect(analysis.ignored).toHaveLength(3);
    expect(analysis.layoutKind).toBe('sidecar-bundle');
    expect(analysis.sidecars[0]?.matchedAudioPath).toBe('/book/Part I/01 - Intro.mp3');
  });

  test('keeps tracks cut to one length, which look the same in the folder of each chapter', () => {
    const recordings: Record<string, number>[] = [
      {
        'Chapter 1/01.mp3': 3000,
        'Chapter 1/02.mp3': 1200,
        'Chapter 2/01.mp3': 3000,
        'Chapter 2/02.mp3': 3000,
        'Chapter 2/03.mp3': 700,
      },
      // Only the last folder has a shorter track.
      { 'CD1/01.mp3': 3000, 'CD2/01.mp3': 3000, 'CD3/01.mp3': 700 },
      { 'Part One/01.mp3': 3000, 'Part Two/01.mp3': 3000, 'Part Three/01.mp3': 700 },
      { 'CD 1/Chapter 1/01.mp3': 3000, 'CD 1/Chapter 2/01.mp3': 3000 },
    ];
    for (const sizes of recordings) {
      const { audioTracks } = analyzeAudiobookEntries(
        Object.entries(sizes).map(([path, size]) => ({ path, relativePath: path, size })),
      );
      expect(audioTracks.map(({ path }) => path)).toEqual(Object.keys(sizes));
    }
  });

  test('orders chapters whose numbers are words or Roman', () => {
    const order = (names: string[]) =>
      analyzeAudiobookEntries(
        [...names].sort().map((path) => ({ path, relativePath: path })),
      ).audioTracks.map(({ path }) => path);
    const words = ['Chapter One.mp3', 'Chapter Two.mp3', 'Chapter Three.mp3', 'Chapter Four.mp3'];
    expect(order(words)).toEqual(words);
    const roman = ['Chapter V/01.mp3', 'Chapter VIII/01.mp3', 'Chapter IX/01.mp3'];
    expect(order(roman)).toEqual(roman);
  });

  test('takes a recording once that is there as an M4B and as MP3s', () => {
    const lengths = { 'Alice.m4b': 5100, 'Chapter 1.mp3': 2990, 'Chapter 2.mp3': 2090 };
    const kept = (hasEmbeddedChapters: boolean) =>
      analyzeAudiobookEntries(
        Object.keys(lengths).map((path) => ({ path, relativePath: path })),
        {
          trackMetadata: Object.fromEntries(
            Object.entries(lengths).map(([path, duration]) => [
              path,
              { duration, hasEmbeddedChapters: hasEmbeddedChapters && path === 'Alice.m4b' },
            ]),
          ),
        },
      ).audioTracks.map(({ path }) => path);
    expect(kept(true)).toEqual(['Alice.m4b']);
    expect(kept(false)).toEqual(['Chapter 1.mp3', 'Chapter 2.mp3']);
  });

  test('prefers consistent disc/track tags over filename order', () => {
    const analysis = analyzeAudiobookEntries(
      [
        { path: '/b/z_first.mp3', relativePath: 'z_first.mp3', size: 100 },
        { path: '/b/a_second.mp3', relativePath: 'a_second.mp3', size: 200 },
      ],
      {
        trackMetadata: {
          '/b/z_first.mp3': { discNumber: 1, trackNumber: 1 },
          '/b/a_second.mp3': { discNumber: 1, trackNumber: 2 },
        },
      },
    );
    expect(analysis.orderingSource).toBe('tags');
    expect(analysis.audioTracks.map((t) => t.name)).toEqual(['z_first.mp3', 'a_second.mp3']);
  });

  test('honors explicit m3u playlist ordering', () => {
    const order = parseM3uPlaylist('#EXTM3U\n#EXTINF:100,Two\nsecond.mp3\nfirst.mp3\n');
    const analysis = analyzeAudiobookEntries(
      [
        { path: '/b/first.mp3', relativePath: 'first.mp3', size: 100 },
        { path: '/b/second.mp3', relativePath: 'second.mp3', size: 200 },
      ],
      { playlistOrder: order },
    );
    expect(analysis.orderingSource).toBe('playlist');
    expect(analysis.audioTracks.map((t) => t.name)).toEqual(['second.mp3', 'first.mp3']);
  });

  test('parses cue sheets and timestamp/FFMETADATA chapter files', () => {
    const cue = parseCueSheet(
      `FILE "book.m4b" MP4\n  TRACK 01 AUDIO\n    TITLE "Prologue"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE "Chapter 1"\n    INDEX 01 02:30:00\n`,
      'f1',
      600,
    );
    expect(cue.map((c) => [c.label, c.start, c.end])).toEqual([
      ['Prologue', 0, 150],
      ['Chapter 1', 150, 600],
    ]);

    const txt = parseChaptersText('00:00:00 Opening\n00:05:10 - The Gate\n', 'f2', 900);
    expect(txt.map((c) => [c.label, c.start, c.end])).toEqual([
      ['Opening', 0, 310],
      ['The Gate', 310, 900],
    ]);

    const ff = parseChaptersText(
      '[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=5000\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=5000\nEND=12000\ntitle=Two\n',
      'f3',
      20,
    );
    expect(ff.map((c) => [c.label, c.start, c.end])).toEqual([
      ['One', 0, 5],
      ['Two', 5, 12],
    ]);
  });
});

describe('audiobook auto-matcher', () => {
  test('normalizes prefixes and matches chapters skipping opening credits', () => {
    expect(normalizeChapterTitle('02 - Chapter II: The Crossing', 'Dune')).toBe('the crossing');
    expect(extractChapterNumber('Chapter XIV - Arrival')).toBe(14);

    const ebook = [
      { id: 'c1', label: 'Chapter 1: The Beginning', href: 'c1.xhtml' },
      { id: 'c2', label: 'Chapter 2: The Storm', href: 'c2.xhtml' },
      { id: 'c3', label: 'Epilogue', href: 'c3.xhtml' },
    ];
    const audio: AudiobookChapter[] = [
      { id: 'a0', fileId: 'f0', label: 'Opening Credits', start: 0, end: 20 },
      { id: 'a1', fileId: 'f1', label: '01 - The Beginning', start: 0, end: 300 },
      { id: 'a2', fileId: 'f2', label: '02 - The Storm', start: 0, end: 320 },
      { id: 'a3', fileId: 'f3', label: 'Epilogue', start: 0, end: 180 },
    ];

    const result = autoMatchAudiobookChapters(ebook, audio);
    expect(result.mappings).toEqual([
      { ebookChapterId: 'c1', audioChapterId: 'a1' },
      { ebookChapterId: 'c2', audioChapterId: 'a2' },
      { ebookChapterId: 'c3', audioChapterId: 'a3' },
    ]);
    expect(result.confidenceByEbookId['c1']).toBe('high');
    expect(result.confidenceByEbookId['c3']).toBe('high');
  });

  test('finds the chapters past the front matter by numbers in file names', () => {
    // A LibriVox recording and the Gutenberg ebook, whose license comes last.
    const labels = [
      'Alice’s Adventures in Wonderland',
      'THE MILLENNIUM FULCRUM EDITION 3.0',
      'Contents',
      'CHAPTER I. Down the Rabbit-Hole',
      'CHAPTER II. The Pool of Tears',
      'CHAPTER III. A Caucus-Race and a Long Tale',
      'CHAPTER IV. The Rabbit Sends in a Little Bill',
      'THE FULL PROJECT GUTENBERG LICENSE',
    ];
    const ebook = labels.map((label, i) => ({ id: `e${i}`, label, href: `${i}.xhtml` }));
    const audio = [1, 2, 3, 4].map((n) => ({
      id: `a${n}`,
      fileId: `f${n}`,
      label: `wonderland_ch_0${n}`,
      start: 0,
      end: 700,
    }));
    const { mappings, confidenceByEbookId } = autoMatchAudiobookChapters(ebook, audio, {
      bookTitle: 'Alice’s Adventures in Wonderland',
    });
    expect(mappings).toEqual([
      { ebookChapterId: 'e3', audioChapterId: 'a1' },
      { ebookChapterId: 'e4', audioChapterId: 'a2' },
      { ebookChapterId: 'e5', audioChapterId: 'a3' },
      { ebookChapterId: 'e6', audioChapterId: 'a4' },
    ]);
    expect(confidenceByEbookId['e3']).toBe('high');
  });

  test('keeps the title that follows a dot', () => {
    expect(normalizeChapterTitle('CHAPTER I. Down the Rabbit-Hole')).toBe('down the rabbit hole');
    expect(normalizeChapterTitle('01. Down the Rabbit-Hole.mp3')).toBe('down the rabbit hole');
    expect(extractChapterNumber('Ch-07 Mad Tea Party.mp3')).toBe(7);
    expect(extractChapterNumber('Research 3')).toBeNull();
  });

  test.each([
    [
      'tracks that hold a number and no more',
      ['Cover', 'Contents', 'Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4'],
      ['Track 01', 'Track 02', 'Track 03', 'Track 04'],
      [null, null, 0, 1, 2, 3],
    ],
    [
      'recordings that count from 1 again in each part',
      ['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4', 'Chapter 5', 'Chapter 6'],
      ['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 1', 'Chapter 2', 'Chapter 3'],
      [0, 1, 2, 3, 4, 5],
    ],
  ])('matches %s', (_, ebookLabels, audioLabels, expected) => {
    const { mappings } = autoMatchAudiobookChapters(
      ebookLabels.map((label, i) => ({ id: `e${i}`, label, href: `${i}.xhtml` })),
      audioLabels.map((label, i) => ({ id: `a${i}`, fileId: `f${i}`, label, start: 0, end: 700 })),
    );
    const audioOf = new Map(mappings.map((m) => [m.ebookChapterId, m.audioChapterId]));
    expect(ebookLabels.map((_, i) => audioOf.get(`e${i}`) ?? null)).toEqual(
      expected.map((i) => (i === null ? null : `a${i}`)),
    );
  });

  test('reads numbers in words past twenty', () => {
    expect(extractChapterNumber('21 - Chapter Twenty-One.mp3')).toBe(21);
    expect(extractChapterNumber('Chapter Thirty The Long Road')).toBe(30);
  });

  test('takes the chapter over the part it is in', () => {
    expect(extractChapterNumber('part1_ch05.mp3')).toBe(5);
    expect(extractChapterNumber('Section 1 Chapter 12')).toBe(12);
    expect(extractChapterNumber('Part 2')).toBe(2);
  });

  test('falls back to spine sections when book TOC is empty', () => {
    const sections = collectAudiobookTextChaptersWithFallback({
      toc: [],
      sections: [
        { id: 's1', href: 'Text/part1.xhtml' },
        { id: 's2', href: 'Text/part2.xhtml' },
      ] as never,
    });
    expect(sections.map((s) => s.label)).toEqual(['part1', 'part2']);
  });
});

describe('recordings cut differently from the book', () => {
  // About what an hour of speech comes to in a book's files.
  const CHARS_PER_SEC = 16;
  const book = (sizes: number[]) =>
    sizes.map((size, i) => ({
      id: `c${i + 1}`,
      label: i === 0 && size < 500 ? 'Title Page' : `Chapter ${i + 1}`,
      href: `c${i + 1}.xhtml`,
      size,
    }));
  const match = (text: ReturnType<typeof book>, audio: AudiobookChapter[]) =>
    autoMatchAudiobookChapters(text, audio, {
      bookTitle: 'The Book',
      chapterCharCounts: Object.fromEntries(text.map(({ id, size }) => [id, size])),
    }).mappings;
  const files = (names: string[], seconds: number): AudiobookChapter[] =>
    names.map((label, i) => ({
      id: `a${i + 1}`,
      fileId: `f${i + 1}`,
      label,
      start: 0,
      end: seconds,
    }));

  test('one file without chapters is read across the whole book', () => {
    const text = book([200, 16_000, 32_000, 16_000]);
    const audio = files(['The Book'], 64_000 / CHARS_PER_SEC);
    expect(match(text, audio)).toEqual(
      ['c2', 'c3', 'c4'].map((ebookChapterId) => ({ ebookChapterId, audioChapterId: 'a1' })),
    );
  });

  test('pages nobody reads take no time from the chapters', () => {
    const pages = {
      'The Book': 1500,
      'Copyright Page': 9000,
      Contents: 20_000,
      One: 32_000,
      Interlude: 2000,
      Two: 32_000,
      Notes: 90_000,
      Index: 60_000,
      'The Full Project Gutenberg™ License': 20_000,
    };
    const text = book(Object.values(pages)).map((chapter, i) => ({
      ...chapter,
      label: Object.keys(pages)[i]!,
    }));
    const audio = files(['The Book'], 66_000 / CHARS_PER_SEC);
    expect(match(text, audio).map(({ ebookChapterId }) => ebookChapterId)).toEqual([
      'c4',
      'c5',
      'c6',
    ]);
  });

  test('one file that is a single chapter stays with that chapter', () => {
    const text = book([16_000, 16_000, 16_000, 16_000, 16_000, 16_000, 16_000, 16_000]);
    const audio = files(['Chapter 3'], 16_000 / CHARS_PER_SEC);
    expect(match(text, audio)).toEqual([{ ebookChapterId: 'c3', audioChapterId: 'a1' }]);
  });

  test('many short tracks are shared out over the chapters', () => {
    const text = book([48_000, 96_000, 48_000]);
    const audio = files(
      Array.from({ length: 12 }, (_, i) => `Track ${String(i + 1).padStart(3, '0')}`),
      1000,
    );
    expect(match(text, audio)).toEqual([
      { ebookChapterId: 'c1', audioChapterId: 'a1', lastAudioChapterId: 'a3' },
      { ebookChapterId: 'c2', audioChapterId: 'a4', lastAudioChapterId: 'a9' },
      { ebookChapterId: 'c3', audioChapterId: 'a10', lastAudioChapterId: 'a12' },
    ]);
  });

  test('a few long parts are each read across several chapters', () => {
    const text = book(Array.from({ length: 12 }, () => 16_000));
    const audio = files(['Part 1', 'Part 2', 'Part 3'], 4000);
    expect(match(text, audio).map(({ audioChapterId }) => audioChapterId)).toEqual(
      ['a1', 'a2', 'a3'].flatMap((id) => [id, id, id, id]),
    );
  });

  test('a part barely longer than a chapter does not leave the last chapters silent', () => {
    // 5 chapters over 3 parts: 9.3 letters a second one to one, 15.5 over the whole book.
    const text = book(Array.from({ length: 5 }, () => 16_000));
    const audio = files(['Track 1', 'Track 2', 'Track 3'], 1720);
    expect(match(text, audio).map(({ audioChapterId }) => audioChapterId)).toEqual([
      'a1',
      'a1',
      'a2',
      'a3',
      'a3',
    ]);
  });

  test('a recording that stops early keeps its chapters', () => {
    const text = book(Array.from({ length: 5 }, () => 16_000));
    const audio = files(['Chapter 1', 'Chapter 2', 'Chapter 3'], 16_000 / 15);
    expect(match(text, audio).map(({ ebookChapterId }) => ebookChapterId)).toEqual([
      'c1',
      'c2',
      'c3',
    ]);
  });

  test('chapters cut into pieces keep all of their pieces', () => {
    const text = book([48_000, 48_000]).map((chapter, i) => ({
      ...chapter,
      label: ['The Storm', 'The Calm'][i]!,
    }));
    const audio = files(
      ['The Storm', 'The Storm b', 'The Storm c', 'The Calm', 'The Calm b', 'The Calm c'],
      1000,
    );
    expect(match(text, audio)).toEqual([
      { ebookChapterId: 'c1', audioChapterId: 'a1', lastAudioChapterId: 'a3' },
      { ebookChapterId: 'c2', audioChapterId: 'a4', lastAudioChapterId: 'a6' },
    ]);
  });
});

describe('how the files of a recording are organised', () => {
  const chapters = [
    { id: 'c1', title: 'CHAPTER I. Down the Rabbit-Hole', size: 16_000 },
    { id: 'c2', title: 'CHAPTER II. The Pool of Tears', size: 30_000 },
    { id: 'c3', title: 'CHAPTER III. A Caucus-Race and a Long Tale', size: 24_000 },
    { id: 'c4', title: 'CHAPTER IV. Alice’s Evidence', size: 9000 },
  ];
  const plain = chapters.map(({ id, size }, i) => ({ id, size, label: `Chapter ${i + 1}` }));
  const titled = [
    { id: 'title', label: 'Title Page', size: 300 },
    ...chapters.map(({ id, title, size }) => ({ id, size, label: title })),
  ];

  /** Takes files (path: seconds) through the steps of the pairing dialog; gives what each chapter plays. */
  const pair = (
    text: { id: string; label: string; size: number; within?: string[] }[],
    files: Record<string, number>,
    markers: Record<string, { title: string; start: number }[]> = {},
  ) => {
    const entries = Object.keys(files).map((path, i) => ({
      path,
      relativePath: path,
      size: 1000 + i,
    }));
    const sourceOf = (path: string) => markers[path] ?? [];
    const chaptersByPath = new Map(
      analyzeAudiobookEntries(entries).audioTracks.map(({ path, name, chapterFolder }) => [
        path,
        buildAudiobookChapters(path, name, files[path]!, sourceOf(path), undefined, chapterFolder),
      ]),
    );
    const { audioTracks } = analyzeAudiobookEntries(entries, {
      trackMetadata: Object.fromEntries(
        entries.map(({ path }) => [
          path,
          { duration: files[path]!, hasEmbeddedChapters: sourceOf(path).length > 0 },
        ]),
      ),
    });
    const textChapters = text.map(({ size: _, ...chapter }) => ({ ...chapter, href: chapter.id }));
    const audio = sortLikeText(textChapters, audioTracks).flatMap(
      ({ path }) => chaptersByPath.get(path)!,
    );
    const { mappings } = autoMatchAudiobookChapters(textChapters, audio, {
      bookTitle: 'Alice’s Adventures in Wonderland',
      chapterCharCounts: Object.fromEntries(text.map(({ id, size }) => [id, size])),
      fileNames: Object.fromEntries(audioTracks.map(({ path }) => [path, path])),
    });
    const indexOf = (id: string) => audio.findIndex((chapter) => chapter.id === id);
    return Object.fromEntries(
      mappings.map(({ ebookChapterId, audioChapterId, lastAudioChapterId }) => [
        ebookChapterId,
        audio
          .slice(indexOf(audioChapterId), indexOf(lastAudioChapterId ?? audioChapterId) + 1)
          .map(({ label }) => label),
      ]),
    );
  };

  test('one file named after the book is the whole book, though a chapter has the name as well', () => {
    const license = 'THE FULL PROJECT GUTENBERG LICENSE';
    const text = [...titled, { id: 'license', label: license, size: 45_000 }];
    expect(pair(text, { 'alice.m4b': 5100 })).toEqual(
      Object.fromEntries(chapters.map(({ id }) => [id, ['alice']])),
    );
    // The name of a chapter still goes to that chapter.
    expect(pair(text, { 'Chapter 3.mp3': 1550 })).toEqual({ c3: ['Chapter 3'] });
  });

  test('markers with a title alone, after the credits, find chapters that have a number alone', () => {
    const markers = [
      { title: 'Opening Credits', start: 0 },
      { title: 'Down the Rabbit-Hole', start: 30 },
      { title: 'The Pool of Tears', start: 1060 },
      { title: 'A Caucus-Race and a Long Tale', start: 3000 },
      { title: 'Alice’s Evidence', start: 4550 },
    ];
    expect(pair(plain, { 'Alice.m4b': 5130 }, { 'Alice.m4b': markers })).toMatchObject({
      c2: ['The Pool of Tears'],
      c3: ['A Caucus-Race and a Long Tale'],
      c4: ['Alice’s Evidence'],
    });
  });

  test('a folder for each chapter gives it all of its files', () => {
    const files = {
      'Alice/Chapter 1/01.mp3': 900,
      'Alice/Chapter 1/02.mp3': 380,
      'Alice/Chapter 2/01.mp3': 900,
      'Alice/Chapter 2/02.mp3': 900,
      'Alice/Chapter 2/03.mp3': 600,
      'Alice/Chapter 3/01.mp3': 900,
      'Alice/Chapter 3/02.mp3': 900,
      'Alice/Chapter 3/03.mp3': 120,
      'Alice/Chapter 4/01.mp3': 720,
    };
    const expected = {
      c1: ['Chapter 1 - 01', 'Chapter 1 - 02'],
      c2: ['Chapter 2 - 01', 'Chapter 2 - 02', 'Chapter 2 - 03'],
      c3: ['Chapter 3 - 01', 'Chapter 3 - 02', 'Chapter 3 - 03'],
      c4: ['Chapter 4 - 01'],
    };
    expect(pair(titled, files)).toEqual(expected);
    expect(pair(plain, files)).toEqual(expected);
  });

  test('tracks of a disc that are a little shorter than the chapters are all played', () => {
    const files = {
      'CD1/01.mp3': 850,
      'CD1/02.mp3': 850,
      'CD1/03.mp3': 850,
      'CD2/01.mp3': 850,
      'CD2/02.mp3': 850,
      'CD2/03.mp3': 850,
    };
    expect(pair(plain, files)).toEqual({
      c1: ['01'],
      c2: ['02', '03'],
      c3: ['01', '02'],
      c4: ['03'],
    });
  });

  test('long parts named after the book are each read across several chapters', () => {
    const text = Array.from({ length: 12 }, (_, i) => ({
      id: `c${i + 1}`,
      label: `CHAPTER ${i + 1}. Alice and the ${i % 2 ? 'Queen' : 'Rabbit'}`,
      size: 16_000 + i,
    }));
    const parts = [1, 2, 3, 4].map((part) => `Alice - Part ${part} of 4`);
    const files = Object.fromEntries(parts.map((part) => [`${part}.mp3`, 3100]));
    expect(Object.values(pair(text, files))).toEqual(
      parts.flatMap((part) => [[part], [part], [part]]),
    );
  });

  test('long parts are not taken for chapters where a few short entries share a file', () => {
    const sizes = [1372, 1372, 1372, 13_052, 12_427, 11_140, 15_536, 20_177];
    const labels = ['Alice', 'Illustrations', 'Contents', 'I', 'II', 'III', 'IV', 'License'];
    const text = labels.map((name, i) => ({
      id: name,
      label: /^[IV]+$/.test(name) ? `CHAPTER ${name}` : name,
      size: sizes[i]!,
    }));
    const [one, two] = [['Part 1'], ['Part 2']];
    expect(pair(text, { 'Part 1.mp3': 1377, 'Part 2.mp3': 2257 })).toEqual({
      I: one,
      II: one,
      III: two,
      IV: two,
      License: two,
    });
    // As many files as numbered chapters are one each, whatever is read before and after them.
    const files = { '1.mp3': 640, '2.mp3': 736, '3.mp3': 1064, '4.mp3': 1193 };
    const chapters = { I: ['1'], II: ['2'], III: ['3'], IV: ['4'] };
    expect(pair(text, files)).toEqual(chapters);
    expect(pair(text, { '0 - Opening.mp3': 8, ...files, '5 - Closing.mp3': 9 })).toEqual({
      Contents: ['0 - Opening'],
      ...chapters,
      License: ['5 - Closing'],
    });
  });

  test('many tracks that are all named after the book are shared out over the chapters', () => {
    const files = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [`${String(i + 1).padStart(3, '0')} Alice.mp3`, 100]),
    );
    const played = pair(titled, files);
    expect(played['c1']).toHaveLength(10);
    expect(played['c2']).toHaveLength(20);
    expect(played['c3']).toHaveLength(15);
    expect(played['c4']).toHaveLength(6);
  });

  test('a letter after the number is a piece of the chapter', () => {
    const files = {
      'Chapter 01a.mp3': 700,
      'Chapter 01b.mp3': 580,
      'Chapter 02a.mp3': 1300,
      'Chapter 02b.mp3': 1100,
      'Chapter 03.mp3': 1920,
      'Chapter 04.mp3': 720,
    };
    const expected = {
      c1: ['Chapter 01a', 'Chapter 01b'],
      c2: ['Chapter 02a', 'Chapter 02b'],
      c3: ['Chapter 03'],
      c4: ['Chapter 04'],
    };
    expect(pair(titled, files)).toEqual(expected);
    expect(pair(plain, files)).toEqual(expected);
  });

  test('a file before the first one with a known title is the chapter before it', () => {
    const files = {
      '1 - How it begins.mp3': 1060,
      '2 - The Pool of Tears.mp3': 2000,
      '3 - A Caucus-Race and a Long Tale.mp3': 1600,
      '4 - Alice’s Evidence.mp3': 600,
    };
    const untitled = titled.map((chapter) => ({
      ...chapter,
      label: chapter.label.replace(/^CHAPTER \w+\. /, ''),
    }));
    expect(pair(untitled, files)).toMatchObject({
      c1: ['1 - How it begins'],
      c2: ['2 - The Pool of Tears'],
    });
  });

  test('a file named after a chapter is played from its first section to its last', () => {
    const text = chapters.flatMap(({ title, size }) =>
      [title, 'First section', 'Second section'].map((label, i) => ({
        ...{ id: `${title} ${i}`, label, size: size / 3, within: [title] },
      })),
    );
    const files = Object.fromEntries(
      chapters.map(({ title, size }) => [`${title}.mp3`, size / 15]),
    );
    expect(pair(text, files)).toEqual(
      Object.fromEntries(text.map(({ id, within }) => [id, within])),
    );
  });

  test('as many files as chapters are one each, though some are read slower than others', () => {
    const text = Array.from({ length: 10 }, (_, i) => ({
      id: `c${i}`,
      label: `In which ${'abcdefghij'[i]} happens`,
      size: 9000 + i,
    }));
    const files = Object.fromEntries(text.map((_, i) => [`${100 + i}.mp3`, i < 5 ? 700 : 500]));
    expect(pair([{ id: 'title', label: 'Title Page', size: 300 }, ...text], files)).toEqual(
      Object.fromEntries(text.map(({ id }, i) => [id, [`${100 + i}`]])),
    );
  });

  describe('several books in one', () => {
    const books = {
      'The Time Machine': [
        ['Introduction', 19_000],
        ['The Machine', 9000],
        ['The Time Traveller Returns', 14_000],
        ['Time Travelling', 21_000],
      ],
      'The Island of Doctor Moreau': [
        ['In the Dingey of the Lady Vain', 8000],
        ['The Man Who Was Going Nowhere', 11_000],
        ['The Strange Face', 14_000],
      ],
      'The Invisible Man': [
        ['The Strange Man’s Arrival', 13_000],
        ['Mr. Teddy Henfrey’s First Impressions', 9000],
        ['The Thousand and One Bottles', 16_000],
      ],
    } satisfies Record<string, [title: string, size: number][]>;
    const read = Object.entries(books).flatMap(([book, titles], b) =>
      titles.map(([title, size], c) => ({
        ...{ id: `${b}.${c}`, book, title, size, seconds: size / 15 },
        number: c + 1,
      })),
    );
    type Chapter = (typeof read)[number];
    const NUMBERS = ['ONE', 'TWO', 'THREE', 'FOUR'];
    const styles: ((chapter: Chapter) => string)[] = [
      ({ number, title }) => `CHAPTER ${NUMBERS[number - 1]}: ${title}`,
      ({ title }) => title,
      ({ number }) => `Chapter ${number}`,
    ];
    /** The chapters of a table of contents that has a page for each novel, with its chapters in it. */
    const collect = (label: (chapter: Chapter) => string) => {
      const toc = Object.keys(books).map((book, id) => ({
        ...{ id, label: book, href: book, index: 0 },
        subitems: read
          .filter((chapter) => chapter.book === book)
          .map((chapter) => ({ id, label: label(chapter), href: chapter.id, index: 0 })),
      }));
      const sizes = new Map(read.map(({ id, size }) => [id, size]));
      return collectAudiobookTextChapters(toc).map(({ id, label, within }) => ({
        ...{ id, label, within, size: sizes.get(id) ?? 300 },
      }));
    };
    const plays = (audio: (chapter: Chapter) => string) =>
      Object.fromEntries(read.map((chapter) => [chapter.id, [audio(chapter)]]));

    test.each<[string, (chapter: Chapter) => string]>([
      ['the book and a number', ({ book, number }) => `${book} - 0${number}`],
      ['the book, a number and the title', (c) => `${c.book} - 0${c.number} - ${c.title}`],
      ['a folder for each book', ({ book, number }) => `${book}/Track 0${number}`],
      ['numbers alone', (chapter) => `${101 + read.indexOf(chapter)}`],
    ])('finds the files of each one by %s', (_, name) => {
      const files = Object.fromEntries(read.map((c) => [`${name(c)}.mp3`, c.seconds]));
      const expected = plays((chapter) => name(chapter).replace('/', ' - '));
      for (const style of styles) expect(pair(collect(style), files)).toEqual(expected);
      // Without levels, numbers that start again tell the books apart.
      const flat = collect(styles[2]!).map(({ id, label, size }) => ({ id, label, size }));
      expect(pair(flat, files)).toMatchObject(expected);
    });

    test('puts files that are named after the chapters alone in the order of the text', () => {
      const name = ({ number, title }: Chapter) => `0${number} - ${title.replace('’', '')}`;
      const files = Object.fromEntries(read.map((c) => [`${name(c)}.mp3`, c.seconds]));
      for (const style of styles.slice(0, 2)) {
        expect(pair(collect(style), files)).toEqual(plays(name));
      }
    });

    test('gives each one the file with its name, and the chapters marked in it', () => {
      const names = Object.keys(books);
      const lengthOf = (book: string) =>
        read.reduce((sum, chapter) => sum + (chapter.book === book ? chapter.seconds : 0), 0);
      const files = (extension: string) =>
        Object.fromEntries(names.map((book) => [`${book}.${extension}`, lengthOf(book)]));
      const markers = Object.fromEntries(
        names.map((book) => {
          let start = 0;
          const marked = read
            .filter((chapter) => chapter.book === book)
            .map(({ title, seconds }) => ({ title, start: (start += seconds) - seconds }));
          return [`${book}.m4b`, marked];
        }),
      );
      for (const style of styles) {
        const text = collect(style);
        expect(pair(text, files('mp3'))).toEqual(plays(({ book }) => book));
        expect(pair(text, files('m4b'), markers)).toEqual(plays(({ title }) => title));
      }
    });
  });
});
