/**
 * Speed reading (RSVP, §9.5): the narrated chapter as a stream of single
 * words, one in focus at a time. Pure helpers — the stage component
 * (audio/RsvpStage.tsx) renders what these compute.
 *
 * Words come from the same segmentation the aligner uses (`segmentWords`),
 * so any chunk's words can be shown before its timings arrive, and a timed
 * word maps back to its display word by text offset.
 */

import { segmentWords, wordIndexAt, type WordTiming } from '@readerfriend/shared';

/** One display word. Offsets are into the chunk text. */
export interface RsvpWord {
  /** The word with the punctuation that clings to it (`said,` `“Hello`). */
  text: string;
  /** Index into `text` of the letter the eye fixes on (the pivot). */
  pivot: number;
  /** Offsets of the word itself, without the punctuation. */
  start: number;
  end: number;
}

export interface RsvpChunk {
  chunkIdx: number;
  charStart: number;
  text: string;
}

const wordCache = new WeakMap<object, RsvpWord[]>();

/**
 * A chunk's display words, memoized per chunk object (the stage asks every
 * time the focus moves, and chunk rows are stable for a session).
 */
export function rsvpWordsOf(chunk: { text: string }): RsvpWord[] {
  let words = wordCache.get(chunk);
  if (!words) {
    words = rsvpWords(chunk.text);
    wordCache.set(chunk, words);
  }
  return words;
}

/**
 * Split `text` into display words. Punctuation between two words is split at
 * the last whitespace in the gap: what comes before it trails the previous
 * word (`said,`), what comes after leads the next one (`“Hello`). A gap with
 * no whitespace (`well-known`) trails the previous word.
 */
export function rsvpWords(text: string): RsvpWord[] {
  const tokens = segmentWords(text);
  return tokens.map((t, k) => {
    const prevEnd = k > 0 ? tokens[k - 1]!.end : 0;
    const nextStart = k + 1 < tokens.length ? tokens[k + 1]!.start : text.length;
    const lead = leadingPart(text.slice(prevEnd, t.start), k === 0);
    const trail = trailingPart(text.slice(t.end, nextStart), k + 1 === tokens.length);
    return {
      text: lead + text.slice(t.start, t.end) + trail,
      pivot: lead.length + pivotOffset(t.end - t.start),
      start: t.start,
      end: t.end,
    };
  });
}

/** The part of the gap before a word that belongs to it. */
function leadingPart(gap: string, first: boolean): string {
  const ws = lastWhitespace(gap);
  if (ws === -1) return first ? gap : ''; // no break: the previous word keeps it
  return gap.slice(ws + 1);
}

/** The part of the gap after a word that belongs to it. */
function trailingPart(gap: string, last: boolean): string {
  if (last) return gap.trim();
  const ws = lastWhitespace(gap);
  return (ws === -1 ? gap : gap.slice(0, ws)).trim();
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

/** A word's place in the chapter: position in the chunk list, word in that chunk. */
export interface WordPos {
  pos: number;
  word: number;
}

/** What the stage shows at the playback position. */
export interface RsvpFocus extends WordPos {
  /** From real word timings; false while the chunk's timings are missing. */
  synced: boolean;
  /** How long the focused word lasts in the audio (ms at 1×), if known. */
  wordMs: number | null;
}

/**
 * The word in focus at `positionMs` of chunk `chunkIdx`. With timings: the
 * word being spoken, held through the pause after it; before a chunk's first
 * word, the previous chunk's last word stays in focus. Without timings the
 * focus waits on the chunk's first word, unsynced — never an estimate.
 */
export function focusAt(
  chunks: readonly RsvpChunk[],
  chunkIdx: number,
  positionMs: number,
  timings: WordTiming[] | null,
): RsvpFocus | null {
  const pos = chunks.findIndex((c) => c.chunkIdx === chunkIdx);
  if (pos === -1) return null;
  const words = rsvpWordsOf(chunks[pos]!);
  if (!timings || timings.length === 0) {
    const at = words.length > 0 ? { pos, word: 0 } : step(chunks, { pos, word: 0 }, 1);
    return at ? { ...at, synced: false, wordMs: null } : null;
  }
  const i = wordIndexAt(timings, positionMs);
  if (i < 0) {
    const before = step(chunks, { pos, word: 0 }, -1);
    if (before) return { ...before, synced: true, wordMs: null };
    return words.length > 0 ? { pos, word: 0, synced: true, wordMs: null } : null;
  }
  const timed = timings[i]!;
  const word = wordAtOffset(words, timed.start);
  if (word === -1) return null;
  const next = timings[i + 1];
  const wordMs = next ? next.startMs - timed.startMs : timed.endMs - timed.startMs;
  return { pos, word, synced: true, wordMs: wordMs > 0 ? wordMs : null };
}

/** Index of the display word containing chunk offset `offset` (last starting at or before it). */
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

/**
 * The word `dir` (+1 / −1) words away, crossing into neighbouring chunks
 * (skipping any without words). Null past either end of the chapter.
 */
export function step(chunks: readonly RsvpChunk[], at: WordPos, dir: 1 | -1): WordPos | null {
  let { pos, word } = at;
  word += dir;
  for (;;) {
    const chunk = chunks[pos];
    if (!chunk) return null;
    const n = rsvpWordsOf(chunk).length;
    if (word >= 0 && word < n) return { pos, word };
    pos += dir;
    const next = chunks[pos];
    if (!next) return null;
    word = dir === 1 ? 0 : rsvpWordsOf(next).length - 1;
  }
}

/** One row of the stage: a word and its distance from the focus. */
export interface RsvpRow {
  /** Stable across focus moves, so rows slide instead of re-mounting. */
  key: string;
  /** 0 = focus, +n = n words ahead (shown above), −n = n words back (below). */
  rel: number;
  chunk: RsvpChunk;
  word: RsvpWord;
}

/** The focus word plus up to `back` words before it and `ahead` after it. */
export function wordWindow(chunks: readonly RsvpChunk[], focus: WordPos, back: number, ahead: number): RsvpRow[] {
  const rowAt = (at: WordPos, rel: number): RsvpRow => {
    const chunk = chunks[at.pos]!;
    return { key: `${chunk.chunkIdx}:${at.word}`, rel, chunk, word: rsvpWordsOf(chunk)[at.word]! };
  };
  if (!chunks[focus.pos] || !rsvpWordsOf(chunks[focus.pos]!)[focus.word]) return [];
  const rows: RsvpRow[] = [rowAt(focus, 0)];
  let at: WordPos | null = focus;
  for (let rel = 1; rel <= ahead && at; rel++) {
    at = step(chunks, at, 1);
    if (at) rows.push(rowAt(at, rel));
  }
  at = focus;
  for (let rel = -1; rel >= -back && at; rel--) {
    at = step(chunks, at, -1);
    if (at) rows.push(rowAt(at, rel));
  }
  return rows;
}
