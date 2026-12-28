import type { BookDoc } from '@/libs/document';
import type { AudiobookChapter, AudiobookChapterMapping } from '@/types/book';
import { getBaseFilename } from '@/utils/path';
import { AUDIO_EXTENSIONS, parseFlexibleNumber } from './analyzer';
import {
  type AudiobookTextChapter,
  buildSequentialAudiobookMappings,
  collectAudiobookTextChapters,
} from './mapping';

export type MatchConfidence = 'high' | 'medium' | 'low';

export interface AutoMatchResult {
  mappings: AudiobookChapterMapping[];
  confidenceByEbookId: Record<string, MatchConfidence>;
  anchor: { ebookChapterId: string; audioChapterId: string } | null;
  warnings: string[];
}

const CHAPTER_LABEL_PREFIX_RE =
  /^(?:\d+[\s._-]*)+|(?:^(?:book|part|vol(?:ume)?|disc|disk|cd|track|episode|ep|chapter|chap|ch|section|sec)\.?\s*(?:[ivxlcdm]+|\d+|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twenty|thirty|forty|fifty)(?:[\s-](?:one|two|three|four|five|six|seven|eight|nine))?)\b)?[\s.:_-]*)/i;

const CHAPTER_NUMBER_RE =
  /\b(chapter|chap|ch|part|section|track|episode|ep)\.?\s*([ivxlcdm]+|\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|(?:twenty|thirty|forty|fifty)(?:[\s-][a-z]+)?)\b/gi;

const LEADING_NUMBER_RE = /^\s*(\d{1,4})\b/;

const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'to', 'for', 'on', 'at']);

/**
 * Fallback section collector for TOC-less EPUBs and non-EPUB reflowable books.
 */
export const collectAudiobookTextChaptersWithFallback = (
  bookDoc: Pick<BookDoc, 'toc' | 'sections'> | null | undefined,
): AudiobookTextChapter[] => {
  if (!bookDoc) return [];
  const fromToc = collectAudiobookTextChapters(bookDoc.toc ?? []);
  if (fromToc.length > 0) return fromToc;
  return (bookDoc.sections ?? []).map((section, index) => {
    const href = section.href || section.id || String(index);
    return {
      id: href,
      label: section.href ? getBaseFilename(section.href) : `Section ${index + 1}`,
      href,
    };
  });
};

/**
 * A label without the extension of a file it is named after, and without the letter of a piece:
 * "Chapter 01b" is in chapter 1. A title can hold dots of its own.
 */
const stemOf = (label: string): string => {
  const extension = /\.(\w+)$/.exec(label)?.[1]?.toLowerCase() ?? '';
  const isFile = AUDIO_EXTENSIONS.has(extension) || /^x?html?$/.test(extension);
  return (isFile ? getBaseFilename(label) : label).replace(/(\d)[a-z]\b/gi, '$1');
};

/** Lower case words with a space between them. File names often leave out apostrophes. */
const splitWords = (text: string): string =>
  text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export const normalizeChapterTitle = (raw: string, bookTitle?: string): string => {
  let value = stemOf(raw).replace(/[_]+/g, ' ').trim();
  if (bookTitle) {
    const trimmedBook = bookTitle.trim();
    if (trimmedBook.length >= 4 && value.toLowerCase().startsWith(trimmedBook.toLowerCase())) {
      value = value.slice(trimmedBook.length).replace(/^[\s.:_-]+/, '');
    }
  }
  // Strip repeated leading track / "Chapter N -" prefixes.
  for (let i = 0; i < 3; i += 1) {
    const next = value.replace(CHAPTER_LABEL_PREFIX_RE, '').trim();
    if (next === value) break;
    value = next;
  }
  return splitWords(value);
};

/** The number after "Chapter", "ch_", "Part" and the like, and whether it counts chapters. */
const extractNamedNumber = (raw: string): { num: number; isChapter: boolean } | null => {
  const text = stemOf(raw)
    .replace(/_+/g, ' ')
    .replace(/-(?=\d)/g, ' ');
  const all = [...text.matchAll(CHAPTER_NUMBER_RE)].map(([, word, number]) => ({
    num: parseFlexibleNumber(number!),
    isChapter: /^ch/i.test(word!),
  }));
  // "Part 1 Chapter 5" is chapter 5.
  const { num, isChapter } = all.find((named) => named.isChapter) ?? all[0] ?? { num: null };
  return num === null ? null : { num, isChapter: !!isChapter };
};

export const extractChapterNumber = (raw: string): number | null => {
  const named = extractNamedNumber(raw);
  if (named) return named.num;
  const stem = stemOf(raw);
  const leading = LEADING_NUMBER_RE.exec(stem);
  if (leading) {
    const num = Number.parseInt(leading[1]!, 10);
    // Treat `00` as front matter rather than Chapter 0.
    return num > 0 ? num : null;
  }
  return null;
};

const tokenize = (normalized: string): string[] =>
  normalized.split(' ').filter((token) => token.length > 0 && !STOP_WORDS.has(token));

const tokenJaccard = (a: string, b: string): number => {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (!ta.size || !tb.size) return 0;
  let intersection = 0;
  for (const token of ta) {
    if (tb.has(token)) intersection += 1;
  }
  return intersection / (ta.size + tb.size - intersection);
};

const editSimilarity = (a: string, b: string): number => {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen > 120) return tokenJaccard(a, b);
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const temp = dp[j]!;
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!);
      prev = temp;
    }
  }
  return 1 - dp[b.length]! / maxLen;
};

const scorePair = (
  ebook: AudiobookTextChapter,
  audio: AudiobookChapter,
  bookTitle?: string,
): number => {
  const eNorm = normalizeChapterTitle(ebook.label, bookTitle);
  const aNorm = normalizeChapterTitle(audio.label, bookTitle);
  const eNum = extractChapterNumber(ebook.label);
  const aNum = extractChapterNumber(audio.label);

  let score = 0;
  if (eNorm && aNorm) {
    if (eNorm === aNorm) score = Math.max(score, 0.95);
    else if (eNorm.includes(aNorm) || aNorm.includes(eNorm)) {
      const ratio = Math.min(eNorm.length, aNorm.length) / Math.max(eNorm.length, aNorm.length);
      score = Math.max(score, 0.65 + 0.25 * ratio);
    } else {
      score = Math.max(
        score,
        tokenJaccard(eNorm, aNorm) * 0.85,
        editSimilarity(eNorm, aNorm) * 0.7,
      );
    }
  }

  if (eNum !== null && aNum !== null) {
    if (eNum === aNum) {
      score = Math.min(1, score + 0.55);
      // The file name may say no more than that: enough, if both count chapters.
      if (
        extractNamedNumber(ebook.label)?.isChapter &&
        extractNamedNumber(audio.label)?.isChapter
      ) {
        score = Math.max(score, 0.85);
      }
    } else if (!eNorm || !aNorm) score *= 0.2;
  }

  return Math.min(1, score);
};

const toConfidence = (score: number): MatchConfidence =>
  score >= 0.75 ? 'high' : score >= 0.45 ? 'medium' : 'low';

export interface AutoMatchOptions {
  bookTitle?: string;
  /** How long each chapter's text is, by `ebookChapterId`; the unit is a byte or so. */
  chapterCharCounts?: Record<string, number>;
  /** What each audio file is called, with its folders, by `fileId`: it can say which book it is of. */
  fileNames?: Record<string, string>;
}

/** The length of each chapter's text, as the book lists it, without opening it. */
export const measureTextChapters = (
  bookDoc: Pick<BookDoc, 'sections' | 'splitTOCHref'>,
  chapters: AudiobookTextChapter[],
): Record<string, number> => {
  const sectionOf = ({ href }: AudiobookTextChapter) => {
    const id = (bookDoc.splitTOCHref(href) as [string | undefined])[0] ?? href;
    return bookDoc.sections.find((section) => section.id === id || section.href === id);
  };
  const sections = chapters.map(sectionOf);
  return Object.fromEntries(
    chapters.map(({ id }, i) => {
      const sharing = sections.filter((section) => section === sections[i]).length;
      return [id, (sections[i]?.size ?? 0) / sharing];
    }),
  );
};

// Text read per second, markup included.
const SPEECH_RATE = 15;

const UNREAD_PAGE_RE =
  /^(?:cover|(?:half[\s-]?)?title(?:\s?page)?|copyright\b.*|(?:table of )?contents|toc|(?:also|(?:other )?books) by\b.*|(?:advance )?praise\b.*|(?:end\s?|foot\s?)?notes|bibliography|index|about the (?:author|publisher)s?|.*\bproject gutenberg\b.*)$/i;

/**
 * The chapters without the pages between them: those nobody reads, and those
 * much shorter than a chapter, which hardly take time if somebody does.
 */
const leaveOutPages = (
  chapters: AudiobookTextChapter[],
  sizeOf: (chapter: AudiobookTextChapter) => number,
): AudiobookTextChapter[] => {
  const usual = chapters.map(sizeOf).sort((a, b) => a - b)[Math.floor(chapters.length / 2)]!;
  return chapters.filter(
    (chapter) => sizeOf(chapter) > usual / 5 && !UNREAD_PAGE_RE.test(chapter.label.trim()),
  );
};

/** The chapters without the pages before and after them. */
const trimPages = (
  chapters: AudiobookTextChapter[],
  sizeOf: (chapter: AudiobookTextChapter) => number,
): AudiobookTextChapter[] => {
  const read = leaveOutPages(chapters, sizeOf);
  return read.length
    ? chapters.slice(chapters.indexOf(read[0]!), chapters.indexOf(read.at(-1)!) + 1)
    : chapters;
};

/**
 * Pairs chapters by where they are in the book and in the recording: for a
 * recording cut by length, into parts, or not at all, whose names say nothing.
 */
const distributeByLength = (
  allChapters: AudiobookTextChapter[],
  audioChapters: AudiobookChapter[],
  sizeOf: (chapter: AudiobookTextChapter) => number,
): AudiobookChapterMapping[] => {
  const ebookChapters = trimPages(allChapters, sizeOf);
  const sizes = ebookChapters.map(sizeOf);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const starts: number[] = [];
  let duration = 0;
  for (const { start, end } of audioChapters) {
    starts.push(duration);
    duration += Math.max(0, end - start);
  }
  const at = (seconds: number) =>
    Math.max(
      0,
      starts.findLastIndex((start) => start <= seconds),
    );
  const nearestStart = (seconds: number) => {
    const index = at(seconds);
    const next = starts[index + 1] ?? duration;
    return next - seconds < seconds - starts[index]! ? index + 1 : index;
  };
  let before = 0;
  return ebookChapters.map(({ id }, i) => {
    const begin = (before / total) * duration;
    before += sizes[i]!;
    const end = (before / total) * duration;
    const first = nearestStart(begin);
    const last = nearestStart(end) - 1;
    if (audioChapters.length <= ebookChapters.length || last < first) {
      return { ebookChapterId: id, audioChapterId: audioChapters[at((begin + end) / 2)]!.id };
    }
    return {
      ebookChapterId: id,
      audioChapterId: audioChapters[first]!.id,
      ...(last > first ? { lastAudioChapterId: audioChapters[last]!.id } : {}),
    };
  });
};

/** Gives the chapters between two paired ones to the one before them, on both sides. */
const fillGaps = (
  mappings: AudiobookChapterMapping[],
  ebookChapters: AudiobookTextChapter[],
  audioChapters: AudiobookChapter[],
): AudiobookChapterMapping[] => {
  const audioIndex = new Map(audioChapters.map(({ id }, i) => [id, i]));
  const byEbook = new Map(mappings.map((mapping) => [mapping.ebookChapterId, mapping]));
  const filled: AudiobookChapterMapping[] = [];
  for (const { id } of ebookChapters) {
    const mapping = byEbook.get(id) ?? filled.at(-1);
    if (mapping) filled.push({ ...mapping, ebookChapterId: id });
  }
  return filled.map((mapping, i) => {
    const next = filled
      .slice(i + 1)
      .find(({ audioChapterId }) => audioChapterId !== mapping.audioChapterId);
    const last = next ? audioIndex.get(next.audioChapterId)! - 1 : audioChapters.length - 1;
    return last > audioIndex.get(mapping.audioChapterId)!
      ? { ...mapping, lastAudioChapterId: audioChapters[last]!.id }
      : mapping;
  });
};

/**
 * Corrects a mapping by names where the chapters are too long or short for it: names can count
 * the files instead, or say no more than the title of the book. A trusted one has to be far off.
 */
const checkByLength = (
  mappings: AudiobookChapterMapping[],
  ebookChapters: AudiobookTextChapter[],
  audioChapters: AudiobookChapter[],
  sizes: Record<string, number>,
  isTrusted: boolean,
): AudiobookChapterMapping[] => {
  const index = new Map(audioChapters.map(({ id }, i) => [id, i]));
  /** 0 if each chapter's audio is as long as its text takes to read, 1 if nothing fits. */
  const misfitOf = (candidate: AudiobookChapterMapping[]) => {
    const runs = audioChapters.map(() => ({ text: 0, audio: 0, last: -1 }));
    const silent = { text: 0, audio: 0, last: -1 };
    const byEbook = new Map(candidate.map((mapping) => [mapping.ebookChapterId, mapping]));
    for (const { id } of ebookChapters) {
      const { audioChapterId = '', lastAudioChapterId } = byEbook.get(id) ?? {};
      const first = index.get(audioChapterId);
      const run = runs[first ?? -1] ?? silent;
      run.text += sizes[id]! / SPEECH_RATE;
      run.last = index.get(lastAudioChapterId ?? '') ?? first ?? -1;
    }
    let first = 0;
    for (const [i, { fileId, start, end }] of audioChapters.entries()) {
      const { last } = runs[first]!;
      // Playback adds the unmapped chapters that follow in the same file.
      const isHeard = i <= last || (last >= 0 && fileId === audioChapters[first]!.fileId);
      if (runs[i]!.last >= 0 || !isHeard) first = i;
      runs[first]!.audio += end - start;
    }
    let misfit = 0;
    let total = 0;
    for (const { text, audio } of [...runs, silent]) {
      misfit += (text + audio) * Math.min(1, Math.abs(Math.log((text + 10) / (audio + 10))));
      total += text + audio;
    }
    return misfit / total;
  };
  const filled = fillGaps(mappings, ebookChapters, audioChapters);
  const named = misfitOf(filled) < misfitOf(mappings) ? filled : mappings;
  const sizeOf = ({ id }: AudiobookTextChapter) => sizes[id]!;
  let measured = distributeByLength(ebookChapters, audioChapters, sizeOf);
  // As many files as chapters are one each, though lengths alone can place some a chapter off.
  const read = leaveOutPages(ebookChapters, sizeOf);
  if (read.length === audioChapters.length) {
    const counted = read.map(({ id }, i) => ({
      ebookChapterId: id,
      audioChapterId: audioChapters[i]!.id,
    }));
    if (misfitOf(counted) < misfitOf(measured) + 0.1) measured = counted;
  }
  return misfitOf(measured) + (isTrusted ? 0.25 : 0) < misfitOf(named) ? measured : named;
};

/** A book of a collection, or a part of a book. */
interface TextVolume {
  label: string;
  chapters: AudiobookTextChapter[];
}

/**
 * The books in a book: what the table of contents has chapters in, for each of its levels, and
 * what starts with chapter 1 again.
 */
const listVolumes = (chapters: AudiobookTextChapter[]): TextVolume[][] => {
  const levels = Math.max(...chapters.map(({ within }) => within?.length ?? 0));
  const nested = Array.from({ length: levels }, (_, level) => {
    const inside = chapters.filter(({ within }) => within?.[level]);
    const groups = Map.groupBy(inside, ({ within }) => within!.slice(0, level + 1).join('\n'));
    return [...groups.values()].map((group) => ({
      label: group[0]!.within![level]!,
      chapters: group,
    }));
  });
  const numbered: TextVolume[] = [];
  let pages: AudiobookTextChapter[] = [];
  for (const chapter of chapters) {
    const number = extractChapterNumber(chapter.label);
    if (number === 1) {
      numbered.push({ label: pages.map(({ label }) => label).join(' '), chapters: [] });
    }
    pages.push(chapter);
    if (number === null) continue;
    numbered.at(-1)?.chapters.push(...pages);
    pages = [];
  }
  numbered.at(-1)?.chapters.push(...pages);
  return [...nested, numbered].filter(({ length }) => length > 1);
};

/** The place of each file, if most have one. Credits and the like go with the file before them. */
const settlePlaces = (places: number[]): number[] | null => {
  if (places.filter((place) => place >= 0).length < places.length * 0.8) return null;
  let last = 0;
  return places.map((place) => (last = place < 0 ? last : place));
};

/**
 * Finds which book of a collection each file is of, by the words that only the title of that book
 * has. Null if the names don't say: files that are only numbered are in order as they are.
 */
const findVolumes = (
  chapters: AudiobookTextChapter[],
  names: string[],
): { volumes: TextVolume[]; volumeOf: number[] } | null => {
  for (const volumes of listVolumes(chapters)) {
    const titles = volumes.map(({ label }) => [...new Set(tokenize(splitWords(label)))]);
    const own = titles.map((title) =>
      title.filter(
        (word) => /\p{L}{2}/u.test(word) && titles.flat().filter((w) => w === word).length < 2,
      ),
    );
    const places = names.map((name) => {
      const words = tokenize(splitWords(name));
      const shares = own.map(
        (title) => title.filter((w) => words.includes(w)).length / title.length,
      );
      const best = Math.max(...shares.filter((share) => share >= 0.5));
      return shares.indexOf(best) === shares.lastIndexOf(best) ? shares.indexOf(best) : -1;
    });
    const volumeOf = settlePlaces(places);
    if (volumeOf) return { volumes, volumeOf };
  }
  return null;
};

/** Which chapter each file is named after: the one with the longest title that its name ends with. */
const findNamedChapters = (chapters: AudiobookTextChapter[], names: string[]): number[] | null => {
  const titles = chapters.map(({ label }) => ` ${normalizeChapterTitle(label)}`);
  const isOwn = titles.map(
    (title) => title !== ' ' && titles.filter((t) => t === title).length < 2,
  );
  return settlePlaces(
    names.map((name) => {
      const own = ` ${normalizeChapterTitle(name)}`;
      let best = -1;
      for (const [i, title] of titles.entries()) {
        if (isOwn[i] && own.endsWith(title) && title.length > (titles[best]?.length ?? 0)) best = i;
      }
      return best;
    }),
  );
};

/**
 * Puts files that are named after the chapters, or after the books of a collection, in the order
 * these have in the text. Their names alone would sort them by the alphabet.
 */
export const sortLikeText = <T extends { relativePath: string }>(
  chapters: AudiobookTextChapter[],
  files: T[],
): T[] => {
  const names = files.map(({ relativePath }) => relativePath);
  const places = findNamedChapters(chapters, names) ?? findVolumes(chapters, names)?.volumeOf;
  if (!places) return files;
  const placeOf = new Map(files.map((file, i) => [file, places[i]!]));
  return [...files].sort((a, b) => placeOf.get(a)! - placeOf.get(b)!);
};

/**
 * Automatically maps ebook chapters/sections to audio chapters by combining
 * normalized title similarity, explicit/Roman/word chapter numbers, monotonic
 * anchor selection, and sequential propagation.
 */
export const autoMatchAudiobookChapters = (
  ebookChapters: AudiobookTextChapter[],
  audioChapters: AudiobookChapter[],
  options: AutoMatchOptions = {},
): AutoMatchResult => {
  const warnings: string[] = [];
  if (!ebookChapters.length || !audioChapters.length) {
    return { mappings: [], confidenceByEbookId: {}, anchor: null, warnings };
  }

  const { fileNames, ...rest } = options;
  const fileIds = [...new Set(audioChapters.map(({ fileId }) => fileId))];
  const found =
    fileNames &&
    findVolumes(
      ebookChapters,
      fileIds.map((id) => fileNames[id] ?? ''),
    );
  if (found) {
    // Each book of a collection has a chapter 1: match them one by one.
    const books = found.volumes.map(({ label, chapters }, i) => {
      const audio = audioChapters.filter(
        ({ fileId }) => found.volumeOf[fileIds.indexOf(fileId)] === i,
      );
      return autoMatchAudiobookChapters(
        chapters,
        // One file is the whole book, though a chapter can have its name as well.
        audio.length === 1 ? [{ ...audio[0]!, label: '' }] : audio,
        { ...rest, bookTitle: label },
      );
    });
    return {
      mappings: books.flatMap(({ mappings }) => mappings),
      confidenceByEbookId: Object.assign({}, ...books.map((book) => book.confidenceByEbookId)),
      anchor: books.find(({ anchor }) => anchor)?.anchor ?? null,
      warnings: [...new Set(books.flatMap((book) => book.warnings))],
    };
  }

  // Score every pair and find the highest-confidence monotonic anchor.
  let bestAnchor: { eIdx: number; aIdx: number; score: number } | null = null;
  const scoreMatrix: number[][] = ebookChapters.map((ebook, eIdx) =>
    audioChapters.map((audio, aIdx) => {
      const s = scorePair(ebook, audio, options.bookTitle);
      if (
        s >= 0.5 &&
        (!bestAnchor ||
          s > bestAnchor.score ||
          (s === bestAnchor.score &&
            Math.abs(eIdx - aIdx) < Math.abs(bestAnchor.eIdx - bestAnchor.aIdx)))
      ) {
        bestAnchor = { eIdx, aIdx, score: s };
      }
      return s;
    }),
  );

  // Use monotonic matching if strong individual matches exist across chapters
  // (handles unnumbered/reordered/extra bonus files cleanly!).
  const confidenceByEbookId: Record<string, MatchConfidence> = {};
  const strongThreshold = 0.65;
  const nE = ebookChapters.length;
  const nA = audioChapters.length;

  // Classic DP for highest total score strictly increasing alignment.
  const dp: number[][] = Array.from({ length: nE + 1 }, () => Array<number>(nA + 1).fill(0));
  const choice: number[][] = Array.from({ length: nE + 1 }, () => Array<number>(nA + 1).fill(0));
  for (let i = 1; i <= nE; i += 1) {
    for (let j = 1; j <= nA; j += 1) {
      const skipE = dp[i - 1]![j]!;
      const skipA = dp[i]![j - 1]!;
      const rawScore = scoreMatrix[i - 1]![j - 1]!;
      const match = dp[i - 1]![j - 1]! + (rawScore >= strongThreshold ? rawScore : 0);
      // Of recordings that match equally well, the first: numbers can start again in each part.
      if (match >= skipE && match > skipA && rawScore >= strongThreshold) {
        dp[i]![j] = match;
        choice[i]![j] = 1;
      } else if (skipE >= skipA) {
        dp[i]![j] = skipE;
        choice[i]![j] = 2;
      } else {
        dp[i]![j] = skipA;
        choice[i]![j] = 3;
      }
    }
  }

  const dpPairs: { eIdx: number; aIdx: number; score: number }[] = [];
  let i = nE;
  let j = nA;
  while (i > 0 && j > 0) {
    const c = choice[i]![j]!;
    if (c === 1) {
      dpPairs.push({ eIdx: i - 1, aIdx: j - 1, score: scoreMatrix[i - 1]![j - 1]! });
      i -= 1;
      j -= 1;
    } else if (c === 2) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  dpPairs.reverse();

  let mappings: AudiobookChapterMapping[];
  let anchor: AutoMatchResult['anchor'] = null;

  const isMatchedByName = dpPairs.length >= Math.min(2, nE, nA);
  if (isMatchedByName) {
    // When DP found multiple strong monotonic hits, keep them and fill any gaps sequentially
    // when the audio count between two anchors matches the ebook count between them.
    const mapped = new Map<number, number>();
    for (const pair of dpPairs) {
      mapped.set(pair.eIdx, pair.aIdx);
      confidenceByEbookId[ebookChapters[pair.eIdx]!.id] = toConfidence(pair.score);
    }
    for (let k = 0; k < dpPairs.length - 1; k += 1) {
      const left = dpPairs[k]!;
      const right = dpPairs[k + 1]!;
      const eGap = right.eIdx - left.eIdx - 1;
      const aGap = right.aIdx - left.aIdx - 1;
      if (eGap > 0 && eGap === aGap) {
        for (let step = 1; step <= eGap; step += 1) {
          mapped.set(left.eIdx + step, left.aIdx + step);
          confidenceByEbookId[ebookChapters[left.eIdx + step]!.id] = toConfidence(
            scoreMatrix[left.eIdx + step]![left.aIdx + step]!,
          );
        }
      }
    }
    // What is heard before the first anchor is read in the chapters before it.
    const first = dpPairs[0]!;
    for (let step = 1; step <= Math.min(first.eIdx, first.aIdx); step += 1) {
      const eIdx = first.eIdx - step;
      const aIdx = first.aIdx - step;
      mapped.set(eIdx, aIdx);
      confidenceByEbookId[ebookChapters[eIdx]!.id] = toConfidence(scoreMatrix[eIdx]![aIdx]!);
    }
    // Extend forward past the last anchor if scores stay consistent.
    const last = dpPairs.at(-1)!;
    const remE = nE - 1 - last.eIdx;
    const remA = nA - 1 - last.aIdx;
    if (remE > 0 && remE === remA) {
      for (let step = 1; step <= remE; step += 1) {
        mapped.set(last.eIdx + step, last.aIdx + step);
        confidenceByEbookId[ebookChapters[last.eIdx + step]!.id] = toConfidence(
          Math.max(0.45, scoreMatrix[last.eIdx + step]![last.aIdx + step]!),
        );
      }
    }

    mappings = [...mapped.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([eIdx, aIdx], k, all) => {
        // The files up to the next chapter are pieces of this one. After the last, those that match.
        const end =
          all[k + 1]?.[1] ??
          scoreMatrix[eIdx]!.findIndex((score, a) => a > aIdx && score < strongThreshold);
        const last = audioChapters.at(end < 0 ? -1 : end - 1)!;
        return {
          ebookChapterId: ebookChapters[eIdx]!.id,
          audioChapterId: audioChapters[aIdx]!.id,
          ...(last !== audioChapters[aIdx] ? { lastAudioChapterId: last.id } : {}),
        };
      });
    anchor = {
      ebookChapterId: ebookChapters[dpPairs[0]!.eIdx]!.id,
      audioChapterId: audioChapters[dpPairs[0]!.aIdx]!.id,
    };
  } else {
    // Fall back to sequential propagation from the single best anchor (or 0↔0).
    const chosen = bestAnchor ?? { eIdx: 0, aIdx: 0, score: scoreMatrix[0]![0]! };
    anchor = {
      ebookChapterId: ebookChapters[chosen.eIdx]!.id,
      audioChapterId: audioChapters[chosen.aIdx]!.id,
    };
    mappings = buildSequentialAudiobookMappings(
      ebookChapters.map((c) => c.id),
      audioChapters.map((c) => c.id),
      anchor,
    );
    const eIndex = new Map(ebookChapters.map((c, idx) => [c.id, idx]));
    const aIndex = new Map(audioChapters.map((c, idx) => [c.id, idx]));
    for (const mapping of mappings) {
      const s =
        scoreMatrix[eIndex.get(mapping.ebookChapterId)!]![aIndex.get(mapping.audioChapterId)!]!;
      confidenceByEbookId[mapping.ebookChapterId] = toConfidence(s);
    }
    if (chosen.score < 0.5) {
      warnings.push('No high-confidence title matches found; verify the starting chapter anchor.');
    }
  }

  const sizes = options.chapterCharCounts;
  const isMeasured = !!sizes && ebookChapters.some(({ id }) => sizes[id]! > 0);
  const byName = mappings;
  // One file is the whole book, unless its name is surely that of a chapter.
  if (nA === 1 && scoreMatrix.every(([score]) => toConfidence(score!) !== 'high')) {
    mappings = distributeByLength(ebookChapters, audioChapters, ({ id }) => sizes?.[id] || 1);
  } else if (isMeasured) {
    // Bare numbers are only trusted if every numbered chapter has a file and no file is left, or
    // if most of the text is in chapters that share a file of the book: their lengths are averages.
    const numbered = ebookChapters.filter(({ label }) => extractChapterNumber(label) !== null);
    const lengths = ebookChapters.map(({ id }) => sizes[id]!);
    const isAverage = (size: number) => lengths.indexOf(size) !== lengths.lastIndexOf(size);
    const isTrusted =
      isMatchedByName ||
      lengths.reduce((sum, size) => sum + (isAverage(size) ? size : -size), 0) > 0 ||
      (!!bestAnchor &&
        (numbered.at(-1)?.id ?? '') in confidenceByEbookId &&
        mappings.at(-1)?.audioChapterId === audioChapters.at(-1)!.id);
    mappings = checkByLength(mappings, ebookChapters, audioChapters, sizes, isTrusted);
  }
  if (mappings !== byName) {
    for (const { ebookChapterId } of mappings) confidenceByEbookId[ebookChapterId] ??= 'low';
    anchor = mappings[0] ?? anchor;
  }

  if (mappings === byName && ebookChapters.length !== audioChapters.length) {
    warnings.push(
      `Chapter count differs (${ebookChapters.length} book chapters vs ${audioChapters.length} audio chapters). Review unmapped rows before saving.`,
    );
  }

  // Optional duration-to-character-count sanity check (typical speech: ~10–22 chars/sec).
  if (options.chapterCharCounts) {
    const audioById = new Map(audioChapters.map((c) => [c.id, c]));
    const rates: number[] = [];
    for (const mapping of mappings) {
      const chars = options.chapterCharCounts[mapping.ebookChapterId];
      const audio = audioById.get(mapping.audioChapterId);
      const duration = audio ? audio.end - audio.start : 0;
      if (chars && chars > 200 && duration > 15) {
        rates.push(chars / duration);
      }
    }
    if (rates.length >= 3) {
      const sorted = [...rates].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)]!;
      const outliers = rates.filter((r) => r < median * 0.45 || r > median * 2.2);
      if (outliers.length > 0) {
        warnings.push(
          `${outliers.length} mapped chapter(s) have unusual audio-to-text length ratios (possible shift or abridged recording).`,
        );
      }
    }
  }

  return { mappings, confidenceByEbookId, anchor, warnings };
};
