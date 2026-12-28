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
} from '@/services/audiobook/autoMatch';
import type { AudiobookChapter } from '@/types/book';

describe('audiobook analyzer', () => {
  test('parses Arabic, Roman, and spelled numbers', () => {
    expect(parseFlexibleNumber('12')).toBe(12);
    expect(parseFlexibleNumber('XIV')).toBe(14);
    expect(parseFlexibleNumber('Three')).toBe(3);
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
    expect(match(text, audio).map(({ audioChapterId }) => audioChapterId)).toEqual([
      'a1',
      'a1',
      'a1',
      'a1',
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
