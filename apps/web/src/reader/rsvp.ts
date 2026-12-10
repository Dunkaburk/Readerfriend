/**
 * Speed reading (RSVP, §9.5): the narrated chapter as one word in focus at
 * a time, with the text around it laid out in ordinary lines. Pure helpers;
 * the stage component (audio/RsvpStage.tsx) renders what these compute.
 *
 * Words come from the same segmentation the aligner uses (`segmentWords`),
 * so a timed word maps back to its display word by text offset. All offsets
 * here are into the chapter's plain text — chunk texts are slices of it.
 */

import { segmentWords, wordIndexAt, type WordTiming } from '@readerfriend/shared';

/** One display word of the chapter. */
export interface RsvpWord {
  /** The word with the punctuation that clings to it (`said,` `“Hello`). */
  text: string;
  /** Index into `text` of the letter the eye fixes on (the pivot). */
  pivot: number;
  /** Chapter offsets of the word itself, without the punctuation. */
  start: number;
  end: number;
  /** Paragraph number (a line break in the text starts a new one). */
  para: number;
  /** Whitespace separates it from the word before (not so in `rust-coloured`). */
  spaceBefore: boolean;
}

export interface ChapterWords {
  words: RsvpWord[];
  /** Index of each paragraph's first word. */
  paraFirst: number[];
}

let cached: { text: string; result: ChapterWords } | null = null;

/** The chapter's display words, memoized for the latest chapter text. */
export function chapterWords(text: string): ChapterWords {
  if (cached?.text === text) return cached.result;
  const words = rsvpWords(text);
  const paraFirst: number[] = [];
  words.forEach((w, i) => {
    if (i === 0 || w.para !== words[i - 1]!.para) paraFirst.push(i);
  });
  const result = { words, paraFirst };
  cached = { text, result };
  return result;
}

/**
 * Split `text` into display words. Punctuation between two words is split at
 * the last whitespace in the gap: what comes before it trails the previous
 * word (`said,`), what comes after leads the next one (`“Hello`). A gap with
 * no whitespace (`well-known`) trails the previous word, and the two are
 * marked as written without a space. A gap holding a line break starts a
 * new paragraph.
 */
export function rsvpWords(text: string): RsvpWord[] {
  const tokens = segmentWords(text);
  let para = 0;
  return tokens.map((t, k) => {
    const prevEnd = k > 0 ? tokens[k - 1]!.end : 0;
    const nextStart = k + 1 < tokens.length ? tokens[k + 1]!.start : text.length;
    const before = text.slice(prevEnd, t.start);
    if (k > 0 && before.includes('\n')) para++;
    const lead = leadingPart(before, k === 0);
    const trail = trailingPart(text.slice(t.end, nextStart), k + 1 === tokens.length);
    return {
      text: lead + text.slice(t.start, t.end) + trail,
      pivot: lead.length + pivotOffset(t.end - t.start),
      start: t.start,
      end: t.end,
      para,
      spaceBefore: k > 0 && lastWhitespace(before) !== -1,
    };
  });
}

/** The part of the gap before a word that belongs to it. */
function leadingPart(gap: string, first: boolean): string {
  const ws = lastWhitespace(gap);
  if (ws === -1) return first ? gap : ''; // no break: the previous word keeps it
  return gap.slice(ws + 1);
}

/**
 * The part of the gap after a word that belongs to it, keeping a space it
 * holds (`horizon —`) but none at its end.
 */
function trailingPart(gap: string, last: boolean): string {
  const ws = last ? gap.length : lastWhitespace(gap);
  return (ws === -1 ? gap : gap.slice(0, ws)).replace(/\s+/g, ' ').trimEnd();
}

function lastWhitespace(s: string): number {
  for (let i = s.length - 1; i >= 0; i--) if (/\s/.test(s[i]!)) return i;
  return -1;
}

/**
 * The classic RSVP fixation point: a little left of centre, by word length
 * (1 → 1st letter, 2–5 → 2nd, 6–9 → 3rd, 10–13 → 4th, longer → 5th).
 */
export function pivotOffset(length: number): number {
  if (length <= 1) return 0;
  if (length <= 5) return 1;
  if (length <= 9) return 2;
  if (length <= 13) return 3;
  return 4;
}

/** What the stage shows at the playback position. */
export interface RsvpFocus {
  /** Index into the chapter's words. */
  word: number;
  /** From real word timings; false while the chunk's timings are missing. */
  synced: boolean;
  /** How long the focused word lasts in the audio (ms at 1×), if known. */
  wordMs: number | null;
}

/**
 * The word in focus at `positionMs` of `chunk`. With timings: the word being
 * spoken, held through the pause after it; before the chunk's first word,
 * the word before it stays in focus. Without timings the focus waits on the
 * chunk's first word, unsynced — never an estimate.
 */
export function focusAt(
  cw: ChapterWords,
  chunk: { charStart: number; charEnd: number },
  positionMs: number,
  timings: WordTiming[] | null,
): RsvpFocus | null {
  const first = firstWordFrom(cw.words, chunk.charStart);
  if (first === -1 || cw.words[first]!.start >= chunk.charEnd) return null;
  if (!timings || timings.length === 0) return { word: first, synced: false, wordMs: null };
  const i = wordIndexAt(timings, positionMs);
  if (i < 0) return { word: Math.max(0, first - 1), synced: true, wordMs: null };
  const timed = timings[i]!;
  const word = wordAtOffset(cw.words, chunk.charStart + timed.start);
  if (word === -1) return null;
  const next = timings[i + 1];
  const wordMs = next ? next.startMs - timed.startMs : timed.endMs - timed.startMs;
  return { word, synced: true, wordMs: wordMs > 0 ? wordMs : null };
}

/** Index of the word containing chapter offset `offset` (last starting at or before it). */
export function wordAtOffset(words: RsvpWord[], offset: number): number {
  let lo = 0;
  let hi = words.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid]!.start <= offset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** Index of the first word starting at or after `offset`, or −1. */
function firstWordFrom(words: RsvpWord[], offset: number): number {
  const at = wordAtOffset(words, offset);
  if (at !== -1 && words[at]!.start === offset) return at;
  return at + 1 < words.length ? at + 1 : -1;
}

/** A word placed on a line: chapter word index and left edge, px. */
export interface PlacedWord {
  idx: number;
  x: number;
}

/**
 * Wrap paragraph `para` greedily into lines no wider than `maxWidth`
 * (a word wider than that gets a line of its own). Words written without a
 * space between them stay together, except after a hyphen or dash.
 * `measure` gives a string's width in the stage font.
 */
export function wrapParagraph(
  cw: ChapterWords,
  para: number,
  measure: (text: string) => number,
  maxWidth: number,
): PlacedWord[][] {
  const from = cw.paraFirst[para];
  if (from === undefined) return [];
  const to = cw.paraFirst[para + 1] ?? cw.words.length;
  const space = measure(' ');
  const lines: PlacedWord[][] = [];
  let line: PlacedWord[] = [];
  let end = 0;
  for (let idx = from; idx < to; idx++) {
    const word = cw.words[idx]!;
    const width = measure(word.text);
    const gap = word.spaceBefore ? space : 0;
    const breakable = word.spaceBefore || /[-‐‑–—]$/.test(cw.words[idx - 1]?.text ?? '');
    if (line.length > 0 && breakable && end + gap + width > maxWidth) {
      lines.push(line);
      line = [];
    }
    const x = line.length > 0 ? end + gap : 0;
    line.push({ idx, x });
    end = x + width;
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

/** A line of the stage and its distance from the line holding the focus. */
export interface RsvpLine {
  /** Stable across focus moves (`para:line`), so lines slide instead of re-mounting. */
  key: string;
  words: PlacedWord[];
  /** 0 = the focus word's line, −n = n lines back, +n = n lines ahead. */
  rel: number;
}

/**
 * The focus word's line plus up to `back` lines before it and `ahead` after
 * it, crossing paragraphs. `linesOf` wraps a paragraph (the caller caches).
 */
export function lineWindow(
  cw: ChapterWords,
  focus: number,
  linesOf: (para: number) => PlacedWord[][],
  back: number,
  ahead: number,
): RsvpLine[] {
  const word = cw.words[focus];
  if (!word) return [];
  const para = word.para;
  const lines = linesOf(para);
  const li = lines.findIndex((l) => l.some((w) => w.idx === focus));
  if (li === -1) return [];
  const out: RsvpLine[] = [{ key: `${para}:${li}`, words: lines[li]!, rel: 0 }];

  let p = para;
  let l = li;
  let pLines = lines;
  for (let rel = -1; rel >= -back; rel--) {
    l--;
    while (l < 0) {
      p--;
      if (p < 0) return withAhead();
      pLines = linesOf(p);
      l = pLines.length - 1;
    }
    out.push({ key: `${p}:${l}`, words: pLines[l]!, rel });
  }
  return withAhead();

  function withAhead(): RsvpLine[] {
    let q = para;
    let m = li;
    let qLines = lines;
    for (let rel = 1; rel <= ahead; rel++) {
      m++;
      while (m >= qLines.length) {
        q++;
        if (q >= cw.paraFirst.length) return out;
        qLines = linesOf(q);
        m = 0;
      }
      out.push({ key: `${q}:${m}`, words: qLines[m]!, rel });
    }
    return out;
  }
}
