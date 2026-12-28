import type { BookDoc, TOCItem } from '@/libs/document';
import { collectAudiobookTextChaptersWithFallback } from '@/services/audiobook/autoMatch';
import { buildMediaOverlaySectionFromAlignment } from '@/services/audiobook/align/tokenAligner';
import type { AlignmentFile } from '@/services/audiobook/sidecars/types';
import type { AudiobookChapter, AudiobookFile, PairedAudiobook } from '@/types/book';
import { MediaOverlaySection, type NarrationPar } from './mediaOverlay/MediaOverlaySection';

interface PairedChapterEntry {
  tocItems: TOCItem[];
  sectionIndex: number;
  audioChapter: AudiobookChapter;
  audioFile: AudiobookFile;
  clipBegin: number;
  clipEnd: number;
  /** The share of the text read in this file, for a chapter that spans files. */
  textBegin: number;
  textEnd: number;
}

interface PairedChapterCandidate {
  tocItem: TOCItem;
  sectionIndex: number;
  audioChapter: AudiobookChapter;
  orderIndex: number;
}

/** A stretch of the recording, in seconds from the start of its first file. */
interface RecordingSpan {
  start: number;
  end: number;
}

/** Where each file starts in the recording, by its path. */
const fileOffsets = ({ files, chapters }: PairedAudiobook): Map<string, number> => {
  let offset = 0;
  return new Map(
    files.map(({ id, path, duration }) => {
      const entry: [string, number] = [path, offset];
      // Its chapters can reach past the length it was read to have.
      const ends = chapters.filter(({ fileId }) => fileId === id).map(({ end }) => end);
      offset += Math.max(duration || 0, ...ends);
      return entry;
    }),
  );
};

interface TextPoint {
  node: Text;
  offset: number;
}

const sectionIndexForHref = (book: BookDoc, href: string): number => {
  const [sectionId] = book.splitTOCHref(href) as [string | undefined];
  if (!sectionId) {
    return book.sections.findIndex((section) => section.id === href || section.href === href);
  }
  return book.sections.findIndex(
    (section) => section.id === sectionId || section.href === sectionId,
  );
};

/** What a spine section's text timings are kept under. */
export const getSectionKey = (book: Pick<BookDoc, 'sections'>, sectionIndex: number): string => {
  const section = book.sections[sectionIndex];
  return section?.href || section?.id || String(sectionIndex);
};

// The recording a mapped audio chapter owns: its own span plus the unmapped
// chapters that follow it in the same file, up to the next mapped chapter.
// Audiobook chapter lists are routinely finer than the EPUB's TOC (1, 1.1,
// 1.2, 2 ...), and a sub-chapter nobody could map is still part of the chapter
// it follows; without this the recording skipped straight over it (#5863).
// Chapters before the first mapped one in a file have nothing to attach to and
// stay unplayed, as do gaps between chapters. Another file is only part of it
// when the mapping says so.
const mappedAudioSpans = (
  association: PairedAudiobook,
  offsets: Map<string, number>,
): Map<string, RecordingSpan> => {
  const mapped = new Set(association.mappings.map((mapping) => mapping.audioChapterId));
  const offsetById = new Map(association.files.map(({ id, path }) => [id, offsets.get(path)!]));
  const spans = new Map<string, RecordingSpan>();
  const ownerByFile = new Map<string, RecordingSpan>();
  const endById = new Map<string, number>();
  for (const chapter of association.chapters) {
    const offset = offsetById.get(chapter.fileId) ?? 0;
    const end = offset + chapter.end;
    endById.set(chapter.id, end);
    if (mapped.has(chapter.id)) {
      const span = { start: offset + chapter.start, end };
      spans.set(chapter.id, span);
      ownerByFile.set(chapter.fileId, span);
      continue;
    }
    const owner = ownerByFile.get(chapter.fileId);
    if (owner) owner.end = Math.max(owner.end, end);
  }
  for (const { audioChapterId, lastAudioChapterId } of association.mappings) {
    const span = spans.get(audioChapterId);
    const end = endById.get(lastAudioChapterId ?? '');
    if (span && end) span.end = Math.max(span.end, end);
  }
  return spans;
};

const collectFallbackTocItems = (book: BookDoc): Map<string, TOCItem> => {
  const rawTocByHref = new Map<string, TOCItem>();
  const visit = (items: TOCItem[]) => {
    for (const item of items) {
      if (item.href && !rawTocByHref.has(item.href)) rawTocByHref.set(item.href, item);
      if (item.subitems?.length) visit(item.subitems);
    }
  };
  visit(book.toc ?? []);
  if (rawTocByHref.size > 0) return rawTocByHref;

  for (const [index, chapter] of collectAudiobookTextChaptersWithFallback(book).entries()) {
    rawTocByHref.set(chapter.href, {
      id: index,
      index,
      label: chapter.label,
      href: chapter.href,
    });
  }
  return rawTocByHref;
};

const alignedSpan = (
  book: BookDoc,
  association: PairedAudiobook,
  sectionIndex: number,
  offsets: Map<string, number>,
): RecordingSpan | null => {
  const spans = association.alignments?.[getSectionKey(book, sectionIndex)]?.spans ?? [];
  const known = spans.filter(({ audioHref }) => offsets.has(audioHref));
  if (!known.length) return null;
  return {
    start: Math.min(...known.map(({ audioHref, begin }) => offsets.get(audioHref)! + begin)),
    end: Math.max(...known.map(({ audioHref, end }) => offsets.get(audioHref)! + end)),
  };
};

/**
 * Where each chapter of a run that shares one audio chapter starts, and where
 * the last one ends. The chapters whose text is timed are where they are; the
 * others divide what is left by the length of their text, so that a run can
 * cross spine documents without replaying the whole recording at each one.
 */
const sliceSpan = (
  book: BookDoc,
  association: PairedAudiobook,
  run: PairedChapterCandidate[],
  span: RecordingSpan,
  offsets: Map<string, number>,
): number[] => {
  const inSection = (index: number) =>
    run.filter(({ sectionIndex }) => sectionIndex === index).length;
  const sizes = run.map(({ sectionIndex }) => {
    const size = book.sections[sectionIndex]?.size;
    return size && size > 0 ? size / inSection(sectionIndex) : 1;
  });
  const fixed = new Map([
    [0, span.start],
    [run.length, span.end],
  ]);
  for (const [i, { sectionIndex }] of run.entries()) {
    const exact = alignedSpan(book, association, sectionIndex, offsets);
    if (!exact || exact.start < span.start || exact.end > span.end + 1) continue;
    if (run[i - 1]?.sectionIndex !== sectionIndex) fixed.set(i, exact.start);
    if (run[i + 1]?.sectionIndex !== sectionIndex) fixed.set(i + 1, exact.end);
  }
  const bounds: number[] = [];
  let left = 0;
  for (const right of [...fixed.keys()].sort((a, b) => a - b).slice(1)) {
    const [from, to] = [fixed.get(left)!, Math.max(fixed.get(left)!, fixed.get(right)!)];
    const total = sizes.slice(left, right).reduce((sum, size) => sum + size, 0);
    let before = 0;
    for (let i = left; i < right; i += 1) {
      bounds[i] = from + ((to - from) * before) / total;
      before += sizes[i]!;
    }
    bounds[right] = to;
    left = right;
  }
  return bounds;
};

const pairedChapterEntries = (
  book: BookDoc,
  association: PairedAudiobook,
): PairedChapterEntry[] => {
  const textChapters = collectAudiobookTextChaptersWithFallback(book);
  const rawTocByHref = collectFallbackTocItems(book);

  const chapterById = new Map(association.chapters.map((chapter) => [chapter.id, chapter]));
  const offsets = fileOffsets(association);
  const spans = mappedAudioSpans(association, offsets);
  const mappingByEbook = new Map(
    association.mappings.map((mapping) => [mapping.ebookChapterId, mapping.audioChapterId]),
  );
  const candidates: PairedChapterCandidate[] = [];

  for (const [orderIndex, { href }] of textChapters.entries()) {
    const audioChapterId = mappingByEbook.get(href);
    if (!audioChapterId) continue;
    const audioChapter = chapterById.get(audioChapterId);
    const tocItem = rawTocByHref.get(href);
    const sectionIndex = sectionIndexForHref(book, href);
    if (!audioChapter || !tocItem || sectionIndex < 0) continue;

    candidates.push({ tocItem, sectionIndex, audioChapter, orderIndex });
  }

  const entries: (Pick<PairedChapterEntry, 'tocItems' | 'sectionIndex' | 'audioChapter'> &
    RecordingSpan)[] = [];
  for (let index = 0; index < candidates.length; ) {
    const first = candidates[index]!;
    let end = index + 1;
    while (
      end < candidates.length &&
      candidates[end]!.audioChapter.id === first.audioChapter.id &&
      candidates[end]!.orderIndex === candidates[end - 1]!.orderIndex + 1
    ) {
      end += 1;
    }

    const run = candidates.slice(index, end);
    const span = spans.get(first.audioChapter.id)!;
    const bounds = sliceSpan(book, association, run, span, offsets);
    for (const [runIndex, candidate] of run.entries()) {
      const start = bounds[runIndex]!;
      const end = bounds[runIndex + 1]!;
      const previous = entries.at(-1);
      if (
        previous?.audioChapter.id === candidate.audioChapter.id &&
        previous.sectionIndex === candidate.sectionIndex &&
        runIndex > 0
      ) {
        previous.tocItems.push(candidate.tocItem);
        previous.end = end;
      } else {
        entries.push({
          tocItems: [candidate.tocItem],
          sectionIndex: candidate.sectionIndex,
          audioChapter: candidate.audioChapter,
          start,
          end,
        });
      }
    }
    index = end;
  }
  return entries
    .flatMap((entry) => splitByFile(association.files, offsets, entry))
    .filter((entry) => !isReadElsewhere(book, association, entry));
};

const splitByFile = (
  files: AudiobookFile[],
  offsets: Map<string, number>,
  {
    start,
    end,
    ...entry
  }: Pick<PairedChapterEntry, 'tocItems' | 'sectionIndex' | 'audioChapter'> & RecordingSpan,
): PairedChapterEntry[] =>
  files.flatMap((audioFile, i) => {
    const offset = offsets.get(audioFile.path)!;
    const isOwnFile = audioFile.id === entry.audioChapter.fileId;
    const from = Math.max(start, offset);
    const to = Math.min(end, offsets.get(files[i + 1]?.path ?? '') ?? end);
    if (to <= from && !(isOwnFile && start === end)) return [];
    const share = (at: number) => (end > start ? (at - start) / (end - start) : 1);
    return [
      {
        ...entry,
        audioFile,
        clipBegin: from - offset,
        clipEnd: to - offset,
        textBegin: from === start ? 0 : share(from),
        textEnd: share(to),
      },
    ];
  });

/**
 * Whether a chapter mapped to this audio is not what is read in it: most of it
 * is known to be another section's (a title page paired with the first track).
 */
const isReadElsewhere = (
  book: BookDoc,
  association: PairedAudiobook,
  { sectionIndex, audioFile, clipBegin, clipEnd }: PairedChapterEntry,
): boolean => {
  const alignments = association.alignments ?? {};
  if (alignments[getSectionKey(book, sectionIndex)]) return false;
  const taken = Object.values(alignments)
    .flatMap(({ spans }) => spans)
    .filter(({ audioHref }) => audioHref === audioFile.path)
    .reduce(
      (sum, { begin, end }) =>
        sum + Math.max(0, Math.min(end, clipEnd) - Math.max(begin, clipBegin)),
      0,
    );
  return taken >= (clipEnd - clipBegin) / 2;
};

interface NarratedSpan {
  sectionIndex: number;
  audioHref: string;
  begin: number;
  end: number;
}

/** What each section plays: its timed text where there is one, else its mapped audio. */
const narratedSpans = (book: BookDoc, association: PairedAudiobook): NarratedSpan[] => {
  const spans: NarratedSpan[] = [];
  for (const sectionIndex of book.sections.keys()) {
    const alignment = association.alignments?.[getSectionKey(book, sectionIndex)];
    for (const span of alignment?.spans ?? []) spans.push({ sectionIndex, ...span });
  }
  const timed = new Set(spans.map(({ sectionIndex }) => sectionIndex));
  for (const entry of pairedChapterEntries(book, association)) {
    if (timed.has(entry.sectionIndex)) continue;
    spans.push({
      sectionIndex: entry.sectionIndex,
      audioHref: entry.audioFile.path,
      begin: entry.clipBegin,
      end: entry.clipEnd,
    });
  }
  return spans;
};

/**
 * Returns the primary audio file and `[clipBegin, clipEnd]` span mapped to a
 * spine section, exact or not.
 */
export const getPairedSectionAudioSpan = (
  book: BookDoc,
  association: PairedAudiobook,
  sectionIndex: number,
): { audioFile: AudiobookFile; clipBegin: number; clipEnd: number } | null => {
  const matches = pairedChapterEntries(book, association).filter(
    (entry) => entry.sectionIndex === sectionIndex,
  );
  if (!matches.length) return null;
  const first = matches[0]!;
  const last = matches.at(-1)!;
  return {
    audioFile: first.audioFile,
    clipBegin: first.clipBegin,
    clipEnd: last.audioFile.id === first.audioFile.id ? last.clipEnd : first.clipEnd,
  };
};

/** The section read at a moment of the recording, or -1. */
export const narratedSectionAt = (
  book: BookDoc,
  association: PairedAudiobook,
  audioHref: string,
  seconds: number,
): number =>
  narratedSpans(book, association).find(
    (span) => span.audioHref === audioHref && span.begin <= seconds && seconds < span.end,
  )?.sectionIndex ?? -1;

const readableTextPoints = (root: Node): { first: TextPoint; last: TextPoint } | null => {
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let first: TextPoint | null = null;
  let last: TextPoint | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (!text.data.trim()) continue;
    first ??= { node: text, offset: text.data.length - text.data.trimStart().length };
    last = { node: text, offset: text.data.trimEnd().length };
  }
  return first && last ? { first, last } : null;
};

const fragmentId = (href: string): string | null => {
  const hashIndex = href.indexOf('#');
  if (hashIndex < 0) return null;
  const raw = href.slice(hashIndex + 1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

const chapterStart = (doc: Document, href: string): TextPoint | null => {
  const id = fragmentId(href);
  if (!id) return doc.body ? (readableTextPoints(doc.body)?.first ?? null) : null;

  const root = doc.getElementById(id) ?? doc.getElementsByName(id).item(0);
  if (!root) return null;
  const point = readableTextPoints(root)?.first;
  if (point) return point;

  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (!text.data.trim()) continue;
    if (root.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING) {
      return { node: text, offset: text.data.length - text.data.trimStart().length };
    }
  }
  return null;
};

const chapterRange = (
  doc: Document,
  href: string,
  nextHrefInSection: string | undefined,
): Range | null => {
  const start = chapterStart(doc, href);
  const bodyPoints = doc.body ? readableTextPoints(doc.body) : null;
  if (!start || !bodyPoints) return null;
  const next = nextHrefInSection ? chapterStart(doc, nextHrefInSection) : null;
  const end = next ?? bodyPoints.last;
  const range = doc.createRange();
  try {
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
  } catch {
    return null;
  }
  return range.collapsed ? null : range;
};

/** The stretch of a text that is read between two shares of its length. */
const sliceRange = (range: Range, begin: number, end: number): Range => {
  if (begin <= 0 && end >= 1) return range;
  const doc = range.startContainer.ownerDocument!;
  const walker = doc.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  const texts: { node: Text; from: number; to: number }[] = [];
  for (let node: Node | null = walker.currentNode; node; node = walker.nextNode()) {
    if (node.nodeType !== Node.TEXT_NODE || !range.intersectsNode(node)) continue;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : (node as Text).data.length;
    if (to > from) texts.push({ node: node as Text, from, to });
  }
  const length = texts.reduce((sum, { from, to }) => sum + to - from, 0);
  const pointAt = (share: number): TextPoint => {
    let left = Math.round(length * Math.min(1, share));
    for (const { node, from, to } of texts) {
      if (left <= to - from) return { node, offset: from + left };
      left -= to - from;
    }
    const last = texts.at(-1)!;
    return { node: last.node, offset: last.to };
  };
  if (!length) return range;
  const [first, last] = [pointAt(begin), pointAt(end)];
  const slice = doc.createRange();
  slice.setStart(first.node, first.offset);
  slice.setEnd(last.node, last.offset);
  return slice.collapsed ? range : slice;
};

export interface NarratedAudioChapter {
  chapter: AudiobookChapter;
  // The file holding it, as NarrationPar.audioHref names it.
  audioHref: string;
  // The spine section whose narration plays it.
  sectionIndex: number;
}

// Every audio chapter playback can reach, in recording order. Unmapped
// chapters count when a mapped chapter's span absorbed them; the ones nothing
// owns are left out.
export const narratedAudioChapters = (
  book: BookDoc,
  association: PairedAudiobook,
): NarratedAudioChapter[] => {
  const spans = narratedSpans(book, association).sort((a, b) => a.begin - b.begin);
  const fileById = new Map(association.files.map((file) => [file.id, file]));
  const chapters: NarratedAudioChapter[] = [];
  for (const chapter of association.chapters) {
    const audioHref = fileById.get(chapter.fileId)?.path;
    // The end of the section before can reach a little into the chapter.
    const span = spans.find(
      (candidate) =>
        candidate.audioHref === audioHref &&
        candidate.begin < chapter.end &&
        chapter.start < candidate.end - Math.min(1, (candidate.end - candidate.begin) / 2),
    );
    if (!audioHref || !span) continue;
    chapters.push({ chapter, audioHref, sectionIndex: span.sectionIndex });
  }
  return chapters;
};

// Backward this far into a chapter restarts it rather than leaving it, the
// convention every audiobook player follows.
const CHAPTER_RESTART_SEC = 3;

// Where a chapter skip lands from `seconds` into the file at `audioHref`.
export const adjacentAudioChapter = (
  chapters: NarratedAudioChapter[],
  audioHref: string,
  seconds: number,
  direction: 1 | -1,
): NarratedAudioChapter | null => {
  let current = -1;
  for (const [index, entry] of chapters.entries()) {
    if (entry.audioHref === audioHref && entry.chapter.start <= seconds) current = index;
  }
  if (current < 0) return null;
  if (direction > 0) return chapters[current + 1] ?? null;
  if (seconds - chapters[current]!.chapter.start > CHAPTER_RESTART_SEC) return chapters[current]!;
  return chapters[current - 1] ?? null;
};

export const findPairedAudiobookSection = (
  book: BookDoc,
  association: PairedAudiobook,
  from: number,
  direction: 1 | -1,
): number => {
  const narrated = new Set(
    narratedSpans(book, association).map(({ sectionIndex }) => sectionIndex),
  );
  for (let index = from; index >= 0 && index < book.sections.length; index += direction) {
    if (narrated.has(index)) return index;
  }
  return -1;
};

export const loadPairedAudiobookSection = (
  book: BookDoc,
  association: PairedAudiobook,
  sectionIndex: number,
  doc: Document,
  lang: string,
  loadedAlignment?: AlignmentFile | null,
): MediaOverlaySection | null => {
  // When an exact sidecar/Whisper alignment exists for this section, compile it
  // straight into a MediaOverlaySection('exact') so Readest highlights sentences
  // and words in lockstep with the recording!
  if (loadedAlignment?.segments.length) {
    const exact = buildMediaOverlaySectionFromAlignment(loadedAlignment, doc, lang);
    if (exact) return exact;
  }

  const allToc = collectAudiobookTextChaptersWithFallback(book);
  const tocInSection = allToc.filter(
    (chapter) => sectionIndexForHref(book, chapter.href) === sectionIndex,
  );
  const nextHref = new Map<string, string>();
  for (let index = 0; index < tocInSection.length - 1; index += 1) {
    nextHref.set(tocInSection[index]!.href, tocInSection[index + 1]!.href);
  }

  const pars: NarrationPar[] = [];
  for (const entry of pairedChapterEntries(book, association)) {
    if (entry.sectionIndex !== sectionIndex) continue;
    const firstTocItem = entry.tocItems[0]!;
    const lastTocItem = entry.tocItems.at(-1)!;
    const range = chapterRange(doc, firstTocItem.href, nextHref.get(lastTocItem.href));
    if (!range) continue;
    pars.push({
      markName: String(pars.length),
      blockIndex: pars.length,
      range: sliceRange(range, entry.textBegin, entry.textEnd),
      text: firstTocItem.label.trim() || entry.audioChapter.label,
      audioHref: entry.audioFile.path,
      clipBegin: entry.clipBegin,
      clipEnd: entry.clipEnd,
    });
  }

  return pars.length ? new MediaOverlaySection(pars, lang, 'approximate') : null;
};
