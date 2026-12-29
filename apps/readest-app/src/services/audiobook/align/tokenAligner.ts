import {
  blockAncestor,
  MediaOverlaySection,
  type NarrationPar,
} from '@/services/tts/mediaOverlay/MediaOverlaySection';
import type { AlignmentFile } from '../sidecars/types';

export interface IndexedToken {
  text: string;
  norm: string;
  startOffset: number;
  endOffset: number;
}

export interface TextNodeSpan {
  node: Text;
  startOffset: number;
  endOffset: number;
}

const ABBREVIATIONS: Record<string, string> = {
  dr: 'doctor',
  mr: 'mister',
  mrs: 'missus',
  ms: 'miss',
  st: 'saint',
  prof: 'professor',
  sr: 'senior',
  jr: 'junior',
  vs: 'versus',
  etc: 'etcetera',
  chap: 'chapter',
  ch: 'chapter',
  vol: 'volume',
  no: 'number',
};

const SMALL_NUMBERS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

const intToWords = (num: number): string => {
  if (num < 20) return SMALL_NUMBERS[num] ?? String(num);
  if (num < 100) {
    const t = TENS[Math.floor(num / 10)]!;
    const r = num % 10;
    return r ? `${t}${SMALL_NUMBERS[r]}` : t;
  }
  return String(num);
};

const cleanToken = (token: string): string =>
  token
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]s\b/g, 's')
    .replace(/[^\p{L}\p{N}]+/gu, '');

export const normalizeToken = (raw: string): string => {
  const lower = raw.toLowerCase();
  // Most words are plain, and a book has a million of them.
  const cleaned = /^[a-z]+$/.test(lower) ? lower : cleanToken(lower);
  if (!cleaned) return '';
  if (cleaned in ABBREVIATIONS) return ABBREVIATIONS[cleaned]!;
  if (/^\d{1,2}$/.test(cleaned)) return intToWords(Number.parseInt(cleaned, 10));
  return cleaned;
};

// Scripts written without spaces are matched character by character.
const UNSPACED = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
const LETTER = `(?![${UNSPACED}])[\\p{L}\\p{N}\\p{M}]`;
const TOKEN_RE = new RegExp(`[${UNSPACED}]|(?:${LETTER})+(?:['’](?:${LETTER})+)*`, 'gu');

export const tokenizeTextWithOffsets = (text: string): IndexedToken[] => {
  const tokens: IndexedToken[] = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const startOffset = match.index ?? 0;
    const raw = match[0];
    const norm = normalizeToken(raw);
    if (!norm) continue;
    tokens.push({ text: raw, norm, startOffset, endOffset: startOffset + raw.length });
  }
  return tokens;
};

const NOT_NARRATED = 'rt, rp, rtc, script, style';

/** Stands between two paragraphs, which no sentence runs across. */
const PARAGRAPH_BREAK = '\u2029';

/**
 * Extracts readable section text along with a character-offset index back to
 * live DOM text nodes for exact Range creation.
 */
export const extractSectionTextMap = (doc: Document): { text: string; spans: TextNodeSpan[] } => {
  const body = doc.body ?? doc.documentElement;
  if (!body) return { text: '', spans: [] };
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const spans: TextNodeSpan[] = [];
  let text = '';
  let block: Element | null = null;

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const textNode = node as Text;
    const parent = textNode.parentElement;
    if (!parent || !textNode.data.trim() || parent.closest(NOT_NARRATED)) {
      // White space can still be all that parts two words.
      if (textNode.data && !textNode.data.trim()) text += ' ';
      continue;
    }
    const ownBlock = blockAncestor(parent);
    if (block && ownBlock !== block) text += PARAGRAPH_BREAK;
    block = ownBlock;
    const startOffset = text.length;
    text += textNode.data;
    spans.push({ node: textNode, startOffset, endOffset: text.length });
  }
  return { text, spans };
};

const rangeForOffsets = (
  doc: Document,
  spans: TextNodeSpan[],
  startOffset: number,
  endOffset: number,
): Range | null => {
  if (endOffset <= startOffset || !spans.length) return null;
  let startNode: Text | null = null;
  let startLocal = 0;
  let endNode: Text | null = null;
  let endLocal = 0;

  for (const span of spans) {
    if (!startNode && startOffset < span.endOffset) {
      startNode = span.node;
      startLocal = Math.max(0, startOffset - span.startOffset);
    }
    if (endOffset <= span.endOffset) {
      endNode = span.node;
      endLocal = Math.min(span.node.data.length, Math.max(0, endOffset - span.startOffset));
      break;
    }
  }
  if (!startNode || !endNode) return null;
  const range = doc.createRange();
  try {
    range.setStart(startNode, startLocal);
    range.setEnd(endNode, endLocal);
    return range.collapsed ? null : range;
  } catch {
    return null;
  }
};

const tokensMatch = (a: string, b: string): boolean => {
  if (a === b) return true;
  if (a.length < 4 || b.length < 4) return false;
  if (Math.abs(a.length - b.length) > 2) return false;
  // Fast bounded edit distance <= 1 for length 4-6, <= 2 for length >= 7.
  const maxEdits = Math.max(a.length, b.length) >= 7 ? 2 : 1;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > maxEdits) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  edits += a.length - i + (b.length - j);
  return edits <= maxEdits;
};

type TokenPair = [book: number, heard: number];

// Below this many cells the exact alignment is cheap.
const MAX_GAP_CELLS = 250_000;

/** Where each run of `size` tokens found once in `[from, to)` starts. */
const uniqueGrams = (norms: string[], from: number, to: number, size: number) => {
  const grams = new Map<string, number>();
  for (let i = from; i + size <= to; i += 1) {
    const key = norms.slice(i, i + size).join(' ');
    grams.set(key, grams.has(key) ? -1 : i);
  }
  return grams;
};

/** The longest run of pairs that moves forward in both texts. */
export const longestForwardChain = (pairs: TokenPair[]): TokenPair[] => {
  const tails: number[] = [];
  const previous = new Int32Array(pairs.length).fill(-1);
  for (const [i, [, heard]] of pairs.entries()) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (pairs[tails[mid]!]![1] < heard) low = mid + 1;
      else high = mid;
    }
    if (low > 0) previous[i] = tails[low - 1]!;
    tails[low] = i;
  }
  const chain: TokenPair[] = [];
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]!) chain.push(pairs[i]!);
  return chain.reverse();
};

/**
 * Maps each token of the book onto the token of the transcript it was heard as,
 * or -1: phrases found once in both are pinned first, and what is left between
 * them is aligned word by word.
 */
export const alignTokens = (book: string[], heard: string[]): Int32Array => {
  const mapping = new Int32Array(book.length).fill(-1);
  const align = (bStart: number, bEnd: number, tStart: number, tEnd: number): void => {
    if ((bEnd - bStart) * (tEnd - tStart) > MAX_GAP_CELLS) {
      for (const size of [5, 3]) {
        const inTranscript = uniqueGrams(heard, tStart, tEnd, size);
        const pairs: TokenPair[] = [];
        for (const [key, at] of uniqueGrams(book, bStart, bEnd, size)) {
          const t = at < 0 ? -1 : (inTranscript.get(key) ?? -1);
          if (t >= 0) pairs.push([at, t]);
        }
        const chain = longestForwardChain(pairs);
        if (!chain.length) continue;
        let [b, t] = [bStart, tStart];
        for (const [bAt, tAt] of chain) {
          align(b, bAt, t, tAt);
          mapping[bAt] = tAt;
          [b, t] = [bAt + 1, tAt + 1];
        }
        align(b, bEnd, t, tEnd);
        return;
      }
    }
    alignGap(book, heard, bStart, bEnd, tStart, tEnd, mapping);
  };
  align(0, book.length, 0, heard.length);
  return mapping;
};

const alignGap = (
  bookNorms: string[],
  transNorms: string[],
  bStart: number,
  bEnd: number,
  tStart: number,
  tEnd: number,
  outMap: Int32Array,
): void => {
  const bLen = bEnd - bStart;
  const tLen = tEnd - tStart;
  if (bLen <= 0 || tLen <= 0) return;

  // No phrase in common over this much text: only look a few words ahead.
  if (bLen * tLen > MAX_GAP_CELLS) {
    let tCursor = tStart;
    for (let b = bStart; b < bEnd && tCursor < tEnd; b += 1) {
      const limit = Math.min(tEnd, tCursor + 8);
      for (let t = tCursor; t < limit; t += 1) {
        if (tokensMatch(bookNorms[b]!, transNorms[t]!)) {
          outMap[b] = t;
          tCursor = t + 1;
          break;
        }
      }
    }
    return;
  }

  const dp = Array.from({ length: bLen + 1 }, () => new Int32Array(tLen + 1));
  const bt = Array.from({ length: bLen + 1 }, () => new Uint8Array(tLen + 1));
  for (let i = 1; i <= bLen; i += 1) {
    for (let j = 1; j <= tLen; j += 1) {
      const isMatch = tokensMatch(bookNorms[bStart + i - 1]!, transNorms[tStart + j - 1]!);
      const diag = dp[i - 1]![j - 1]! + (isMatch ? 3 : -1);
      const up = dp[i - 1]![j]! - 1;
      const left = dp[i]![j - 1]! - 1;
      if (diag >= up && diag >= left) {
        dp[i]![j] = diag;
        bt[i]![j] = isMatch ? 1 : 2;
      } else if (up >= left) {
        dp[i]![j] = up;
        bt[i]![j] = 3;
      } else {
        dp[i]![j] = left;
        bt[i]![j] = 4;
      }
    }
  }
  let i = bLen;
  let j = tLen;
  while (i > 0 && j > 0) {
    const move = bt[i]![j]!;
    if (move === 1) {
      outMap[bStart + i - 1] = tStart + j - 1;
      i -= 1;
      j -= 1;
    } else if (move === 2) {
      i -= 1;
      j -= 1;
    } else if (move === 3) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
};

const NON_BREAKING_ABBREV = new Set([
  'dr',
  'mr',
  'mrs',
  'ms',
  'st',
  'prof',
  'sr',
  'jr',
  'vs',
  'etc',
  'chap',
  'ch',
  'vol',
  'no',
]);

export const sentenceBoundaries = (text: string, tokens: IndexedToken[]): [number, number][] => {
  const ranges: [number, number][] = [];
  let startToken = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const between = text.slice(tok.endOffset, tokens[i + 1]?.startOffset ?? text.length);
    const isAbbrevDot =
      /^\.(?:\s|$)/.test(between) &&
      (NON_BREAKING_ABBREV.has(tok.text.toLowerCase()) ||
        (tok.text.length === 1 && /[A-Za-z]/.test(tok.text)));
    const hasSentencePunct = !isAbbrevDot && /[.!?…]["'”’)\]]*(?:\s|$)|[。！？]/.test(between);
    const endsParagraph = between.includes(PARAGRAPH_BREAK);
    const tooLong = i - startToken + 1 >= 36;
    if (hasSentencePunct || endsParagraph || tooLong || i === tokens.length - 1) {
      ranges.push([startToken, i]);
      startToken = i + 1;
    }
  }
  return ranges;
};

/** The sentence's closing punctuation is highlighted with it. */
export const sentenceEnd = (text: string, end: number): number =>
  end + (/^[.!?。！？…,;:]*["'”’»」』)\]]*/.exec(text.slice(end, end + 8))?.[0].length ?? 0);

/** The letters and digits of a text, and where each one is in it. */
const lettersOf = (text: string): { letters: string; offsets: number[] } => {
  let letters = '';
  const offsets: number[] = [];
  for (const { 0: letter, index } of text.matchAll(/[\p{L}\p{N}]/gu)) {
    for (let i = 0; i < letter.length; i += 1) offsets.push(index + i);
    letters += letter;
  }
  return { letters, offsets };
};

// A short sentence missing from the page is not looked for further on than this
// many letters, where another one like it would be taken for it.
const SHORT_SENTENCE = 24;
const SEARCH_AHEAD = 5000;

/**
 * Compiles an {@link AlignmentFile} into a {@link MediaOverlaySection}, so
 * highlighting, lyrics, the scrubber and jumping work as for embedded EPUB 3
 * narration.
 *
 * Sentences are found by their letters, not by offset: the page as shown can
 * differ from the one that was aligned in white space, punctuation and what the
 * reader added to it.
 */
export const buildMediaOverlaySectionFromAlignment = (
  alignment: AlignmentFile,
  doc: Document,
  lang: string,
): MediaOverlaySection | null => {
  const { text, spans } = extractSectionTextMap(doc);
  const { letters, offsets } = lettersOf(text);

  const pars: NarrationPar[] = [];
  let cursor = 0;
  let block: Element | null = null;
  let blockIndex = -1;
  for (const segment of alignment.segments) {
    const wanted = lettersOf(segment.text).letters;
    if (!wanted || segment.clipEnd <= segment.clipBegin) continue;
    const at = letters.indexOf(wanted, cursor);
    if (at < 0 || (wanted.length < SHORT_SENTENCE && at - cursor > SEARCH_AHEAD)) continue;
    cursor = at + wanted.length;
    const end = sentenceEnd(text, offsets[cursor - 1]! + 1);
    const range = rangeForOffsets(doc, spans, offsets[at]!, end);
    if (!range) continue;
    const ownBlock = blockAncestor(range.startContainer.parentElement!);
    if (ownBlock !== block) blockIndex += 1;
    block = ownBlock;
    pars.push({
      markName: String(pars.length),
      blockIndex,
      range,
      text: segment.text,
      audioHref: segment.audioHref,
      clipBegin: segment.clipBegin,
      clipEnd: segment.clipEnd,
      ...(segment.isGuess ? { isGuess: true as const } : {}),
    });
  }

  return pars.length ? new MediaOverlaySection(pars, lang, 'exact') : null;
};
