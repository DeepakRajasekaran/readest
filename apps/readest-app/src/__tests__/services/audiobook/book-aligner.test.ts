// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import {
  alignBook,
  type BookTextSection,
  PhraseIndex,
  type TranscribedTrack,
} from '@/services/audiobook/align/bookAligner';
import {
  buildMediaOverlaySectionFromAlignment,
  extractSectionTextMap,
} from '@/services/audiobook/align/tokenAligner';
import type { AlignmentFile } from '@/services/audiobook/sidecars/types';

const SECONDS_PER_WORD = 0.4;
const options = { bookHash: 'hash', source: 'whisper-local' as const };

// A small repeatable generator, so a failure is the same on every run.
const createRandom = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

const createBook = (chapters: number, sentencesPerChapter: number, seed = 7) => {
  const random = createRandom(seed);
  const syllables = ['ba', 'ke', 'li', 'mo', 'nu', 'ra', 'se', 'ti', 'vo', 'za', 'pe', 'do'];
  const vocabulary = Array.from({ length: 600 }, () =>
    Array.from(
      { length: 1 + Math.floor(random() * 3) },
      () => syllables[Math.floor(random() * syllables.length)],
    ).join(''),
  );
  const sentence = () => {
    const words = Array.from(
      { length: 6 + Math.floor(random() * 12) },
      () => vocabulary[Math.floor(random() ** 2 * vocabulary.length)]!,
    );
    return `${words.join(' ')}.`;
  };
  return Array.from(
    { length: chapters },
    (_, i): BookTextSection => ({
      key: `ch${i + 1}.xhtml`,
      text: Array.from({ length: sentencesPerChapter }, sentence).join(' '),
    }),
  );
};

/** The words of a text as a recording of it is transcribed, one in ten misheard. */
const read = (texts: string[], errorRate = 0.1) => {
  const random = createRandom(99);
  return texts
    .join(' ')
    .split(' ')
    .map((word, i) => ({
      text: random() < errorRate ? 'xyzzy' : word,
      start: i * SECONDS_PER_WORD,
      end: (i + 1) * SECONDS_PER_WORD,
    }));
};

const createTrack = (audioHref: string, texts: string[]): TranscribedTrack => {
  const words = read(texts);
  const duration = words.length * SECONDS_PER_WORD;
  return { audioHref, words, duration, covered: [[0, duration]] };
};

const wordCount = (text: string) => text.split(' ').length;

describe('PhraseIndex', () => {
  const texts = createBook(20, 60).map(({ text }) => text);
  const page = 'Three more words, and nobody else has them.';
  const createIndex = (...others: string[]) => {
    const index = new PhraseIndex();
    for (const text of [...texts, ...others]) index.add(text);
    return index;
  };

  test('finds the chapters that what was heard is in, but for one word in ten', () => {
    const index = createIndex(page);
    expect(index.find(read([texts[7]!]).slice(200, 400))).toEqual([7]);
    const turn = [...read([texts[7]!]).slice(-100), ...read([texts[8]!]).slice(0, 100)];
    expect(index.find(turn)).toEqual([7, 8]);
    expect(index.find(read([page], 0))).toEqual([texts.length]);
    expect(index.find(read(createBook(1, 60, 8).map(({ text }) => text)))).toEqual([]);
  });

  test('finds a chapter that is there twice, and none by what is said in all of them', () => {
    expect(createIndex(texts[7]!).find(read([texts[7]!]))).toEqual([7, texts.length]);
    const refrain =
      'and so it was that they all went home again before the night came down on them';
    const index = new PhraseIndex();
    for (const text of texts) index.add(`${text} ${refrain}`);
    expect(index.find(read([refrain], 0))).toEqual([]);
  });
});

describe('alignBook', () => {
  const book = createBook(5, 40);
  const texts = book.map(({ text }) => text);

  test('times every chapter of a book recorded in one file', () => {
    const alignments = alignBook(book, [createTrack('book.mp3', texts)], options);
    expect(alignments.map(({ sectionKey }) => sectionKey)).toEqual(book.map(({ key }) => key));

    let start = 0;
    for (const [i, { spans, segments, matchedRatio }] of alignments.entries()) {
      const end = start + wordCount(texts[i]!) * SECONDS_PER_WORD;
      expect(matchedRatio).toBeGreaterThan(0.8);
      expect(segments).toHaveLength(40);
      expect(spans).toHaveLength(1);
      expect(Math.abs(spans[0]!.begin - start)).toBeLessThan(1);
      expect(Math.abs(spans[0]!.end - end)).toBeLessThan(1);
      start = end;
    }
  });

  test('puts every sentence at the time it is read', () => {
    const [alignment] = alignBook(book, [createTrack('book.mp3', texts)], options);
    let words = 0;
    for (const { text, clipBegin } of alignment!.segments) {
      expect(Math.abs(clipBegin - words * SECONDS_PER_WORD)).toBeLessThan(1);
      words += wordCount(text);
    }
  });

  test('leaves no gap between sentences, which playback would seek over', () => {
    const [alignment] = alignBook(book, [createTrack('book.mp3', texts)], options);
    const { segments } = alignment!;
    for (let i = 1; i < segments.length; i += 1) {
      expect(segments[i]!.clipBegin).toBeCloseTo(segments[i - 1]!.clipEnd, 5);
    }
  });

  test('finds chapters in files that are in the wrong order', () => {
    const tracks = [3, 0, 4, 1, 2].map((i) => createTrack(`${i + 1}.mp3`, [texts[i]!]));
    const alignments = alignBook(book, tracks, options);
    expect(alignments.map(({ spans }) => spans.map(({ audioHref }) => audioHref))).toEqual([
      ['1.mp3'],
      ['2.mp3'],
      ['3.mp3'],
      ['4.mp3'],
      ['5.mp3'],
    ]);
  });

  test('gives a chapter the heading said before it, also when the one before it is timed', () => {
    const track = createTrack('book.mp3', [texts[0]!, 'here begins the second chapter', texts[1]!]);
    const end = wordCount(texts[0]!) * SECONDS_PER_WORD;
    const timed = [{ audioHref: 'book.mp3', begin: 0, end }];
    const [alignment] = alignBook([book[1]!], [track], { ...options, timed });
    expect(alignment!.spans[0]!.begin).toBe(end);
  });

  test('is not misled by an opening line that is only heard clearly when it is said again', () => {
    const line = 'come and join the dance they sang.';
    const words = texts[0]!.split(' ');
    const text = [line, ...words.slice(0, 80), line, ...words.slice(80)].join(' ');
    const heard = createTrack('book.mp3', [text.replace(line, 'xyzzy '.repeat(7).trim())]);
    const [alignment] = alignBook([{ key: 'ch1', text }], [heard], options);
    expect(alignment!.spans[0]!.begin).toBe(0);
    expect(alignment!.segments.length).toBeGreaterThan(38);
  });

  test('follows a chapter from one file into the next', () => {
    const words = texts.join(' ').split(' ');
    const third = Math.ceil(words.length / 3);
    const tracks = [0, 1, 2].map((i) =>
      createTrack(`part${i + 1}.mp3`, [words.slice(i * third, (i + 1) * third).join(' ')]),
    );
    const alignments = alignBook(book, tracks, options);
    expect(alignments).toHaveLength(5);
    expect(alignments[1]!.spans.map(({ audioHref }) => audioHref)).toEqual([
      'part1.mp3',
      'part2.mp3',
    ]);
  });

  test('leaves out pages nobody reads and audio that is not in the book', () => {
    const [front, credits] = createBook(2, 30, 1234);
    const tracks = [createTrack('book.mp3', [credits!.text, ...texts])];
    const alignments = alignBook([{ ...front!, key: 'copyright.xhtml' }, ...book], tracks, options);
    expect(alignments.map(({ sectionKey }) => sectionKey)).toEqual(book.map(({ key }) => key));
    expect(alignments[0]!.spans[0]!.begin).toBeGreaterThan(
      (wordCount(credits!.text) - 5) * SECONDS_PER_WORD,
    );
  });

  test('gives nothing for a recording of another book', () => {
    const other = createBook(3, 30, 1234);
    expect(
      alignBook(
        book,
        other.map(({ text }, i) => createTrack(`${i}.mp3`, [text])),
        options,
      ),
    ).toEqual([]);
  });

  test('waits for the rest of a chapter while the recording is being transcribed', () => {
    const whole = createTrack('book.mp3', texts);
    const chapterEnds = texts.map(
      (_, i) => wordCount(texts.slice(0, i + 1).join(' ')) * SECONDS_PER_WORD,
    );
    const until = (chapterEnds[1]! + chapterEnds[2]!) / 2;
    const partial = {
      ...whole,
      words: whole.words.filter(({ end }) => end <= until),
      covered: [[0, until]] as [number, number][],
    };
    expect(alignBook(book, [partial], options).map(({ sectionKey }) => sectionKey)).toEqual([
      'ch1.xhtml',
      'ch2.xhtml',
    ]);
  });

  test('waits for the last sentence of a chapter', () => {
    const whole = createTrack('book.mp3', texts);
    const until = wordCount(texts.slice(0, 2).join(' ')) * SECONDS_PER_WORD - 4;
    const partial = {
      ...whole,
      words: whole.words.filter(({ end }) => end <= until),
      covered: [[0, until]] as [number, number][],
    };
    expect(alignBook(book, [partial], options).map(({ sectionKey }) => sectionKey)).toEqual([
      'ch1.xhtml',
    ]);
  });

  test('waits for the next file of a chapter whose last words are said in this one too', () => {
    const words = texts[0]!.split(' ');
    const half = Math.floor(words.length / 2);
    const unheard = createTrack('2.mp3', [words.slice(half).join(' ')]);
    const tracks = [
      createTrack('1.mp3', [[...words.slice(0, half), ...words.slice(-3)].join(' ')]),
      { ...unheard, words: [], covered: [] },
    ];
    expect(alignBook(book, tracks, options)).toEqual([]);
  });

  test.each([
    1, 2, 3, 4, 5, 6,
  ])('leaves out pages nobody reads around a chapter, without waiting for all the audio (%i)', (seed) => {
    const [before, after] = createBook(2, 20, seed);
    const chapter = { ...book[1]!, text: `${before!.text} ${texts[1]!} ${after!.text}` };
    const whole = createTrack('book.mp3', texts);
    const until = whole.duration * 0.9;
    const partial = {
      ...whole,
      words: whole.words.filter(({ end }) => end <= until),
      covered: [[0, until]] as [number, number][],
    };
    const [alignment] = alignBook([chapter], [partial], options);
    const start = wordCount(texts[0]!) * SECONDS_PER_WORD;
    const end = start + wordCount(texts[1]!) * SECONDS_PER_WORD;
    // A sentence next to it can still match by chance.
    expect(Math.abs(alignment!.spans[0]!.begin - start)).toBeLessThan(30);
    expect(Math.abs(alignment!.spans[0]!.end - end)).toBeLessThan(30);
  });

  test('waits for a part missing from the middle of a chapter', () => {
    const whole = createTrack('book.mp3', [texts[0]!]);
    const [from, to] = [whole.duration * 0.4, whole.duration * 0.5];
    const partial = {
      ...whole,
      words: whole.words.filter(({ start, end }) => end <= from || start >= to),
      covered: [
        [0, from],
        [to, whole.duration],
      ] as [number, number][],
    };
    expect(alignBook(book, [partial], options)).toEqual([]);
  });

  describe('a chapter heard in part', () => {
    const [chapter] = createBook(1, 200, 21) as [BookTextSection];
    const whole = createTrack('book.mp3', [chapter.text]);
    const isPartial = true;
    const hear = (...parts: [number, number][]): TranscribedTrack => ({
      ...whole,
      words: whole.words.filter(({ start }) =>
        parts.some(([from, to]) => start >= from && start < to),
      ),
      covered: parts,
    });
    /** How far off each sentence is, by whether it is only guessed. */
    const errors = ({ segments }: AlignmentFile) => {
      let words = 0;
      const all = segments.map(({ text, clipBegin, isGuess }) => {
        const error = Math.abs(clipBegin - words * SECONDS_PER_WORD);
        words += wordCount(text);
        return { error, isGuess: !!isGuess };
      });
      const most = (guess: boolean) =>
        Math.max(...all.filter(({ isGuess }) => isGuess === guess).map(({ error }) => error));
      return { heard: most(false), guessed: most(true), count: all.length };
    };

    test('has the sentences heard at their time, and the others about there', () => {
      const [alignment] = alignBook([chapter], [hear([300, 360])], { ...options, isPartial });
      const { heard, guessed, count } = errors(alignment!);
      expect(count).toBe(200);
      expect(heard).toBeLessThan(1);
      expect(guessed).toBeLessThan(60);
      const { segments, spans, estimate } = alignment!;
      expect(spans).toHaveLength(1);
      for (const [edge, heardTo] of [
        [spans[0]!.begin, 300],
        [spans[0]!.end, 360],
        [estimate![0]!.begin, 0],
        [estimate![0]!.end, whole.duration],
      ] as const) {
        expect(Math.abs(edge - heardTo)).toBeLessThan(edge > 299 && edge < 361 ? 10 : 60);
      }
      for (let i = 1; i < segments.length; i += 1) {
        expect(segments[i]!.clipBegin).toBeCloseTo(segments[i - 1]!.clipEnd, 5);
      }
    });

    test('is guessed to begin and end where its audio does', () => {
      const expected = [{ audioHref: 'book.mp3', begin: 0, end: whole.duration }];
      const heard = [hear([300, 360])];
      const [alignment] = alignBook([chapter], heard, { ...options, isPartial, expected });
      expect(alignment!.estimate).toEqual([
        { audioHref: 'book.mp3', begin: 0, end: expect.closeTo(whole.duration, 5) },
      ]);
      // Nobody reads the whole chapter in the ten seconds this would leave for it.
      const wrong = [{ audioHref: 'book.mp3', begin: 295, end: 365 }];
      const [other] = alignBook([chapter], heard, { ...options, isPartial, expected: wrong });
      expect(other!.estimate![0]!.end).toBeGreaterThan(600);
    });

    test('is not guessed to begin while its credits are read', () => {
      const credits = 30;
      const duration = whole.duration + credits;
      const words = hear([60, 120]).words.map(({ text, start, end }) => ({
        text,
        start: start + credits,
        end: end + credits,
      }));
      const track: TranscribedTrack = {
        audioHref: 'book.mp3',
        duration,
        words,
        covered: [[60 + credits, 120 + credits]],
      };
      const expected = [{ audioHref: 'book.mp3', begin: 0, end: duration }];
      const [alignment] = alignBook([chapter], [track], { ...options, isPartial, expected });
      const [first, second] = alignment!.segments;
      // Whoever goes to the chapter hears all of it.
      expect(first!.clipBegin).toBe(0);
      const start = credits + wordCount(first!.text) * SECONDS_PER_WORD;
      expect(Math.abs(second!.clipBegin - start)).toBeLessThan(20);
      expect(alignment!.segments.at(-1)!.clipEnd).toBeCloseTo(duration, 0);
    });

    describe('of which only a slowly read opening was heard', () => {
      const SLOW = 1.2;
      const opening = wordCount(chapter.text.split('. ').slice(0, 2).join('. '));
      /** The same recording, with something said first and the opening taking its time. */
      const slowly = (said: number) => {
        const words = [...read([createBook(1, 40, 5)[0]!.text]).slice(0, said), ...whole.words];
        let time = 0;
        return words.map(({ text }, i) => {
          const start = time;
          time += i >= said && i < said + opening ? SLOW : SECONDS_PER_WORD;
          return { text, start, end: time };
        });
      };
      const record = (said: number) => {
        const words = slowly(said);
        const heardTo = words[said + opening]!.start;
        const file = { audioHref: 'book.mp3', duration: words.at(-1)!.end };
        const next = { audioHref: 'next.mp3', duration: 3000, words: [], covered: [] };
        const track: TranscribedTrack = {
          ...file,
          words: words.filter(({ start }) => start < heardTo),
          covered: [[0, heardTo]],
        };
        return { words, tracks: [track, next], file };
      };

      test('fills the time its audio takes', () => {
        const { words, tracks, file } = record(30);
        const expected = [{ audioHref: file.audioHref, begin: 0, end: file.duration }];
        const [alignment] = alignBook([chapter], tracks, { ...options, isPartial, expected });
        expect(alignment!.estimate!.map(({ audioHref }) => audioHref)).toEqual(['book.mp3']);
        let word = 30;
        const starts = new Map<string, number>();
        for (const sentence of chapter.text.split(/(?<=\.) /)) {
          starts.set(sentence, words[word]!.start);
          word += wordCount(sentence);
        }
        const errors = alignment!.segments.map(({ text, clipBegin }) =>
          Math.abs(clipBegin - starts.get(text)!),
        );
        expect(errors.length).toBeGreaterThan(190);
        expect(Math.max(...errors)).toBeLessThan(15);
      });

      test('goes on at the pace of all that was said, if nobody knows how long it is', () => {
        const { tracks, file } = record(100);
        const [alignment] = alignBook([chapter], tracks, { ...options, isPartial });
        const [here, there] = alignment!.estimate!;
        expect(here!.audioHref).toBe('book.mp3');
        expect(there?.end ?? 0).toBeLessThan(file.duration / 2);
      });
    });

    test('has every part of it that was heard, however much is missing between them', () => {
      const parts: [number, number][] = [
        [0, 240],
        [700, 760],
      ];
      const [alignment] = alignBook([chapter], [hear(...parts)], { ...options, isPartial });
      const { heard, count } = errors(alignment!);
      expect(count).toBe(200);
      expect(heard).toBeLessThan(1);
      const timed = alignment!.segments.filter(({ isGuess }) => !isGuess);
      expect(timed.some(({ clipBegin }) => clipBegin > 700)).toBe(true);
    });

    test('goes on into the files that were not heard yet', () => {
      const cut = 500;
      const tracks: TranscribedTrack[] = [
        { ...hear([400, 460]), audioHref: '0.mp3', duration: cut },
        { audioHref: '1.mp3', duration: whole.duration - cut, words: [], covered: [] },
      ];
      const [alignment] = alignBook([chapter], tracks, { ...options, isPartial });
      expect(alignment!.spans.map(({ audioHref }) => audioHref)).toEqual(['0.mp3']);
      const [here, there] = alignment!.estimate!;
      expect(there).toMatchObject({ audioHref: '1.mp3', begin: expect.closeTo(0, -1) });
      expect(here!.end).toBeLessThanOrEqual(cut);
    });

    test('is not taken for one that only quotes it', () => {
      const words = chapter.text.split(' ');
      const other = createBook(1, 200, 22)[0]!.text;
      const quoting = `${other} ${words.slice(700, 760).join(' ')} ${other}`;
      for (const part of [
        [240, 420],
        [345, 375],
      ] as const) {
        const heard = [hear([...part])];
        expect(
          alignBook([{ key: 'other', text: quoting }], heard, { ...options, isPartial }),
        ).toEqual([]);
        expect(alignBook([chapter], heard, { ...options, isPartial })).toHaveLength(1);
      }
    });

    test('is whole once all of it is heard', () => {
      const [alignment] = alignBook([chapter], [whole], { ...options, isPartial });
      expect(alignment!.estimate).toBeUndefined();
      expect(alignment!.segments.some(({ isGuess }) => isGuess)).toBe(false);
    });
  });

  test('takes a long book in one section', () => {
    const [long] = createBook(1, 6000);
    const started = performance.now();
    const [alignment] = alignBook([long!], [createTrack('book.mp3', [long!.text])], options);
    expect(alignment!.segments.length).toBeGreaterThan(5900);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 20_000);

  test('times text written without spaces', () => {
    const text = '吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。';
    const words = [
      { text: '吾輩は猫である。', start: 0, end: 2 },
      { text: '名前はまだ無い。', start: 2.5, end: 4 },
      { text: 'どこで生れたかとんと見当がつかぬ。', start: 4.5, end: 8 },
    ];
    const track = { audioHref: 'neko.mp3', duration: 8, words, covered: [[0, 8]] };
    const [alignment] = alignBook([{ key: 'ch1', text }], [track as TranscribedTrack], options);
    expect(alignment!.segments.map(({ text, clipBegin }) => [text, clipBegin])).toEqual([
      ['吾輩は猫である。', 0],
      ['名前はまだ無い。', 2.5],
      ['どこで生れたかとんと見当がつかぬ。', 4.5],
    ]);
  });
});

describe('buildMediaOverlaySectionFromAlignment', () => {
  const parse = (body: string) =>
    new DOMParser().parseFromString(`<html><body>${body}</body></html>`, 'text/html');
  const align = (doc: Document, transcript: string) =>
    alignBook(
      [{ key: 'ch1', text: extractSectionTextMap(doc).text }],
      [createTrack('ch1.mp3', [transcript])],
      options,
    )[0]!;

  const page =
    '<h1>Chapter One</h1><p>Dr. Watson stepped onto the <i>misty</i> platform. He looked around.</p><p>“Nobody is here,” he said to himself.</p>';
  const spoken =
    'chapter one doctor watson stepped onto the misty platform he looked around nobody is here he said to himself';

  test('keeps a heading apart from the paragraph it touches', () => {
    const doc = parse(page);
    const section = buildMediaOverlaySectionFromAlignment(align(doc, spoken), doc, 'en')!;
    expect(section.textTiming).toBe('exact');
    expect(section.pars.map(({ range }) => range.toString())).toEqual([
      'Chapter One',
      'Dr. Watson stepped onto the misty platform.',
      'He looked around.',
      'Nobody is here,” he said to himself.',
    ]);
    expect(section.pars.map(({ blockIndex }) => blockIndex)).toEqual([0, 1, 1, 2]);
  });

  test('finds the sentences on a page shown differently from the one aligned', () => {
    const alignment = align(parse(page), spoken);
    const shown = parse(
      `<a>Skip</a><style>p { color: red }</style>\n${page.replace(/<p>/g, '\n <p>\u3000 ').replace('platform.', 'platform…')}`,
    );
    const section = buildMediaOverlaySectionFromAlignment(alignment, shown, 'en')!;
    expect(section.pars.map(({ range }) => range.toString())).toEqual([
      'Chapter One',
      'Dr. Watson stepped onto the misty platform…',
      'He looked around.',
      'Nobody is here,” he said to himself.',
    ]);
  });
});
