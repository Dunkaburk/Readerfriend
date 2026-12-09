/**
 * Interpolated sentence windows (§9.4 enhancement). The TTS audio carries no
 * word timings, so within a chunk we assume a roughly constant speech rate:
 *
 *   sentenceStartMs ≈ chunkDurationMs * (sentenceCharStart / chunkCharLength)
 *
 * and highlight the sentence whose window contains the playback position.
 * Drift stays bounded because chunks are only ~2,000 characters and the
 * estimate resets at every chunk boundary.
 *
 * This estimate is the fallback. Once a chunk's word timings arrive
 * (speech-to-text over its audio, audio/wordTimings.ts), liveHighlightAt
 * follows them instead.
 */

import { segmentSentences, wordIndexAt, type WordTiming } from '@readerfriend/shared';

/**
 * Sentence boundaries per chunk object, memoized: the live highlight asks
 * every animation frame, and chunk rows are stable for a chapter's lifetime.
 */
const sentenceCache = new WeakMap<object, Array<{ start: number; end: number }>>();

function sentencesOf(chunk: { text: string }): Array<{ start: number; end: number }> {
  let sentences = sentenceCache.get(chunk);
  if (!sentences) {
    sentences = segmentSentences(chunk.text);
    sentenceCache.set(chunk, sentences);
  }
  return sentences;
}

/** Absolute plain-text offsets of the sentence at the playback position. */
export function sentenceWindowAt(
  chunk: { charStart: number; charEnd: number; text: string },
  positionMs: number,
  durationMs: number,
): { start: number; end: number } | null {
  const len = chunk.charEnd - chunk.charStart;
  if (len <= 0) return null;
  const frac = durationMs > 0 ? Math.max(0, Math.min(1, positionMs / durationMs)) : 0;
  const charPos = chunk.charStart + frac * len;
  for (const s of sentencesOf(chunk)) {
    const start = chunk.charStart + s.start;
    const end = chunk.charStart + s.end;
    if (charPos < end || (s.end === chunk.text.length && charPos <= end)) {
      return { start, end };
    }
  }
  return null;
}

/**
 * Absolute plain-text offset of the start of the sentence containing
 * `charOffset` (sentence-level tap-to-play, §9.4). Offsets past the last
 * sentence resolve to the last sentence's start.
 */
export function sentenceStartForOffset(
  chunk: { charStart: number; text: string },
  charOffset: number,
): number {
  const local = charOffset - chunk.charStart;
  let lastStart = 0;
  for (const s of sentencesOf(chunk)) {
    if (local < s.end) return chunk.charStart + s.start;
    lastStart = s.start;
  }
  return chunk.charStart + lastStart;
}

/** An absolute plain-text range [start, end) in the chapter. */
export interface TextRange {
  start: number;
  end: number;
}

/**
 * What the live highlight shows at `positionMs` (§9.4). With word timings:
 * the word being spoken (held through the pause after it) and the sentence
 * containing it — before the first word, the first sentence and no word.
 * Without timings: the interpolated sentence and no word, rather than a word
 * that is likely wrong.
 */
export function liveHighlightAt(
  chunk: { charStart: number; charEnd: number; text: string },
  positionMs: number,
  durationMs: number,
  words: WordTiming[] | null,
): { sentence: TextRange | null; word: TextRange | null } {
  if (!words || words.length === 0) {
    return { sentence: sentenceWindowAt(chunk, positionMs, durationMs), word: null };
  }
  const i = wordIndexAt(words, positionMs);
  const word = i >= 0 ? words[i]! : null;
  const anchor = word ? word.start : 0;
  let sentence: TextRange | null = null;
  for (const s of sentencesOf(chunk)) {
    if (anchor < s.end) {
      sentence = { start: chunk.charStart + s.start, end: chunk.charStart + s.end };
      break;
    }
  }
  return {
    sentence,
    word: word ? { start: chunk.charStart + word.start, end: chunk.charStart + word.end } : null,
  };
}
