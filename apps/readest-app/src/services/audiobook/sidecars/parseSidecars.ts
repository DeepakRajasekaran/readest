import { parseSmil, type SmilPar } from '@/services/tts/mediaOverlay/parseSmil';
import type { TimedSegment, TimedWord } from './types';

const TAG_RE = /<[^>]+>/g;
const INLINE_VTT_TIME_RE = /<(\d{1,2}:)?(\d{2}):(\d{2})\.(\d{3})>/g;
const INLINE_LRC_TIME_RE = /<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>/g;

const parseTimestamp = (raw: string): number | null => {
  const cleaned = raw.trim().replace(',', '.');
  const parts = cleaned.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
  return null;
};

const stripTags = (text: string): string =>
  text
    .replace(TAG_RE, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

const parseInlineTimedWords = (rawText: string, cueStart: number, cueEnd: number): TimedWord[] => {
  const matches = [...rawText.matchAll(INLINE_VTT_TIME_RE)];
  if (!matches.length) return [];
  const words: TimedWord[] = [];
  let cursor = 0;
  let lastTime = cueStart;
  for (const match of matches) {
    const chunk = stripTags(rawText.slice(cursor, match.index));
    const ts =
      (match[1] ? Number(match[1].replace(':', '')) * 3600 : 0) +
      Number(match[2]) * 60 +
      Number(match[3]) +
      Number(match[4]) / 1000;
    if (chunk) {
      words.push({ text: chunk, start: lastTime, end: Math.max(lastTime, ts) });
    }
    lastTime = ts;
    cursor = (match.index ?? 0) + match[0].length;
  }
  const tail = stripTags(rawText.slice(cursor));
  if (tail) words.push({ text: tail, start: lastTime, end: Math.max(lastTime, cueEnd) });
  return words;
};

/**
 * Parses `.srt` subtitles into timed text segments.
 */
export const parseSrtToSegments = (content: string): TimedSegment[] => {
  const blocks = content.replace(/^\uFEFF/, '').split(/\r?\n\r?\n+/);
  const segments: TimedSegment[] = [];
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const arrowIndex = lines.findIndex((line) => line.includes('-->'));
    if (arrowIndex < 0) continue;
    const [rawStart, rawEnd] = lines[arrowIndex]!.split('-->').map(
      (s) => s.trim().split(/\s+/)[0]!,
    );
    const start = parseTimestamp(rawStart ?? '');
    const end = parseTimestamp(rawEnd ?? '');
    if (start === null || end === null || end <= start) continue;
    const text = stripTags(lines.slice(arrowIndex + 1).join(' '));
    if (!text) continue;
    segments.push({ text, start, end });
  }
  return segments;
};

/**
 * Parses `.vtt` WebVTT subtitles (including optional inline word timestamps).
 */
export const parseVttToSegments = (content: string): TimedSegment[] => {
  const cleaned = content.replace(/^\uFEFF/, '').replace(/^WEBVTT[^\n]*\n?/i, '');
  const blocks = cleaned.split(/\r?\n\r?\n+/);
  const segments: TimedSegment[] = [];
  for (const block of blocks) {
    const trimmed = block.trim();
    if (
      !trimmed ||
      trimmed.startsWith('NOTE') ||
      trimmed.startsWith('STYLE') ||
      trimmed.startsWith('REGION')
    ) {
      continue;
    }
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const arrowIndex = lines.findIndex((line) => line.includes('-->'));
    if (arrowIndex < 0) continue;
    const [rawStart, rawEnd] = lines[arrowIndex]!.split('-->').map(
      (s) => s.trim().split(/\s+/)[0]!,
    );
    const start = parseTimestamp(rawStart ?? '');
    const end = parseTimestamp(rawEnd ?? '');
    if (start === null || end === null || end <= start) continue;
    const rawBody = lines.slice(arrowIndex + 1).join(' ');
    const words = parseInlineTimedWords(rawBody, start, end);
    const text = stripTags(rawBody);
    if (!text) continue;
    segments.push({ text, start, end, ...(words.length ? { words } : {}) });
  }
  return segments;
};

/**
 * Parses `.lrc` lyrics / enhanced word-timed LRC files.
 */
export const parseLrcToSegments = (content: string): TimedSegment[] => {
  const entries: { start: number; raw: string }[] = [];
  for (const line of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\](.*)$/.exec(line.trim());
    if (!match) continue;
    const frac = match[3] ? Number(match[3].padEnd(3, '0')) / 1000 : 0;
    const start = Number(match[1]) * 60 + Number(match[2]) + frac;
    const raw = match[4]!.trim();
    if (raw) entries.push({ start, raw });
  }
  entries.sort((a, b) => a.start - b.start);
  const segments: TimedSegment[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const end = entries[i + 1]?.start ?? entry.start + 5;
    if (end <= entry.start) continue;
    const inlineMatches = [...entry.raw.matchAll(INLINE_LRC_TIME_RE)];
    const words: TimedWord[] = [];
    if (inlineMatches.length) {
      let lastTime = entry.start;
      for (let m = 0; m < inlineMatches.length; m += 1) {
        const cur = inlineMatches[m]!;
        const frac = cur[3] ? Number(cur[3].padEnd(3, '0')) / 1000 : 0;
        const ts = Number(cur[1]) * 60 + Number(cur[2]) + frac;
        const nextIdx = inlineMatches[m + 1]?.index ?? entry.raw.length;
        const wordText = entry.raw.slice((cur.index ?? 0) + cur[0].length, nextIdx).trim();
        if (wordText) {
          const nextTime = inlineMatches[m + 1]
            ? Number(inlineMatches[m + 1]![1]) * 60 +
              Number(inlineMatches[m + 1]![2]) +
              (inlineMatches[m + 1]![3]
                ? Number(inlineMatches[m + 1]![3]!.padEnd(3, '0')) / 1000
                : 0)
            : end;
          words.push({ text: wordText, start: ts, end: Math.max(ts, nextTime) });
        }
        lastTime = ts;
      }
      void lastTime;
    }
    const text = stripTags(entry.raw.replace(INLINE_LRC_TIME_RE, ' '));
    if (!text) continue;
    segments.push({ text, start: entry.start, end, ...(words.length ? { words } : {}) });
  }
  return segments;
};

const toNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value)
    ? value
    : typeof value === 'string' && value.trim() && Number.isFinite(Number(value))
      ? Number(value)
      : null;

/**
 * Parses Whisper (`verbose_json`), `whisper.cpp`, WhisperX, or Aeneas syncmap JSON
 * into unified {@link TimedSegment}s with word-level timings when available.
 */
export const parseTranscriptJsonToSegments = (content: string): TimedSegment[] => {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return [];
  }

  // Aeneas syncmap: `{ fragments: [{ begin, end, lines: [...] }] }`
  if (Array.isArray(data['fragments'])) {
    const out: TimedSegment[] = [];
    for (const frag of data['fragments']) {
      if (!frag || typeof frag !== 'object') continue;
      const f = frag as Record<string, unknown>;
      const start = toNumber(f['begin']);
      const end = toNumber(f['end']);
      const lines = Array.isArray(f['lines'])
        ? f['lines'].map(String).join(' ')
        : String(f['text'] ?? '');
      const text = stripTags(lines);
      if (start === null || end === null || end <= start || !text) continue;
      out.push({ text, start, end });
    }
    return out;
  }

  // OpenAI / faster-whisper / WhisperX: `{ segments: [{ start, end, text, words? }] }`
  if (Array.isArray(data['segments'])) {
    const out: TimedSegment[] = [];
    for (const seg of data['segments']) {
      if (!seg || typeof seg !== 'object') continue;
      const s = seg as Record<string, unknown>;
      const start = toNumber(s['start']);
      const end = toNumber(s['end']);
      const text = stripTags(String(s['text'] ?? ''));
      if (start === null || end === null || end <= start || !text) continue;
      const words: TimedWord[] = [];
      if (Array.isArray(s['words'])) {
        for (const w of s['words']) {
          if (!w || typeof w !== 'object') continue;
          const wr = w as Record<string, unknown>;
          const ws = toNumber(wr['start']);
          const we = toNumber(wr['end']);
          const wt = String(wr['word'] ?? wr['text'] ?? '').trim();
          if (ws === null || we === null || !wt) continue;
          words.push({ text: wt, start: ws, end: Math.max(ws, we) });
        }
      }
      out.push({ text, start, end, ...(words.length ? { words } : {}) });
    }
    // Attach top-level `words` (OpenAI `verbose_json` with timestamp_granularities=['word']).
    if (!out.some((s) => s.words?.length) && Array.isArray(data['words'])) {
      const topWords = parseWordArray(data['words']);
      if (topWords.length) {
        if (!out.length) return groupWordsIntoSegments(topWords);
        for (const seg of out) {
          seg.words = topWords.filter(
            (w) => w.start >= seg.start - 0.15 && w.end <= seg.end + 0.15,
          );
        }
      }
    }
    return out;
  }

  // Bare top-level `words` or `word_segments` (WhisperX / OpenAI word-only output).
  const topWordsRaw = Array.isArray(data['words'])
    ? data['words']
    : Array.isArray(data['word_segments'])
      ? data['word_segments']
      : null;
  if (topWordsRaw) {
    return groupWordsIntoSegments(parseWordArray(topWordsRaw));
  }

  // whisper.cpp JSON: `{ transcription: [{ offsets: { from, to }, text, tokens? }] }`
  if (Array.isArray(data['transcription'])) {
    const out: TimedSegment[] = [];
    for (const entry of data['transcription']) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const offsets = e['offsets'] as Record<string, unknown> | undefined;
      const fromMs = toNumber(offsets?.['from']);
      const toMs = toNumber(offsets?.['to']);
      const text = stripTags(String(e['text'] ?? ''));
      if (fromMs === null || toMs === null || toMs < fromMs || !text) continue;
      out.push({ text, start: fromMs / 1000, end: toMs / 1000 });
    }
    return out;
  }

  return [];
};

const parseWordArray = (raw: unknown[]): TimedWord[] => {
  const words: TimedWord[] = [];
  for (const w of raw) {
    if (!w || typeof w !== 'object') continue;
    const wr = w as Record<string, unknown>;
    const start = toNumber(wr['start']);
    const end = toNumber(wr['end']);
    const text = String(wr['word'] ?? wr['text'] ?? '').trim();
    if (start === null || end === null || !text) continue;
    words.push({ text, start, end: Math.max(start, end) });
  }
  return words;
};

const groupWordsIntoSegments = (words: TimedWord[]): TimedSegment[] => {
  const segments: TimedSegment[] = [];
  let bucket: TimedWord[] = [];
  const flush = () => {
    if (!bucket.length) return;
    segments.push({
      text: bucket.map((w) => w.text).join(' '),
      start: bucket[0]!.start,
      end: bucket.at(-1)!.end,
      words: bucket,
    });
    bucket = [];
  };
  for (const word of words) {
    bucket.push(word);
    if (/[.!?]["'”’)]*$/.test(word.text) || bucket.length >= 24) {
      flush();
    }
  }
  flush();
  return segments;
};

export const flattenSegmentsToWords = (segments: TimedSegment[]): TimedWord[] => {
  const words: TimedWord[] = [];
  for (const seg of segments) {
    if (seg.words?.length) {
      words.push(...seg.words);
      continue;
    }
    const tokens = seg.text.split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const totalChars = tokens.reduce((sum, token) => sum + token.length, 0) || tokens.length;
    let cursor = seg.start;
    const span = seg.end - seg.start;
    for (const token of tokens) {
      const share = (token.length || 1) / totalChars;
      const end = Math.min(seg.end, cursor + span * share);
      words.push({ text: token, start: cursor, end });
      cursor = end;
    }
  }
  return words;
};

export const parseExternalSmilPars = (xml: string, smilHref: string): SmilPar[] =>
  parseSmil(xml, smilHref);
