/**
 * Word timings for narrated chunks (§9.4 word-level read-along).
 *
 * The Worker recognizes each chunk's generated audio once (Workers AI
 * Whisper) and stores the raw word timestamps in D1. This module fetches
 * them for the chunks around the playhead, caches the raw words locally
 * (Dexie — so alignment can improve without refetching), aligns them to the
 * chunk text with the shared aligner, and keeps the aligned result in memory
 * for the highlight loop and tap seeks to read synchronously.
 *
 * Separate from the TTS generation queue on purpose: it never calls
 * OpenRouter, never uses a generation slot, and never counts toward the TTS
 * quotas. Requests are lazy (playhead + prefetch window only), so the
 * recognizer's free daily allowance tracks listening, not bulk generation.
 * When the allowance is used up the queue pauses until it resets, and
 * highlighting falls back to estimates meanwhile.
 */

import { alignWords, type ChunkWordTimings, type WordAlignment } from '@readerfriend/shared';
import { api, ApiError } from '../api/client';
import { db } from '../db/dexie';

/** Below this share of matched words the timings are not trusted. */
export const MIN_MATCH_RATIO = 0.6;
const MAX_CONCURRENT = 2;
const MAX_CACHED = 300;
/** Fresh renders reach R2 in the background; the first request can beat it. */
const NO_AUDIO_RETRY_MS = 5_000;
const NO_AUDIO_MAX_ATTEMPTS = 8;
const RETRY_BASE_MS = 15_000;
const MAX_ATTEMPTS = 4;

export interface TimingTarget {
  bookId: string;
  chapterIdx: number;
  chunk: { chunkIdx: number; text: string };
  /** Size of the local audio; timings recognized from different bytes are stale. */
  audioBytes?: number;
  /** Exact audio length, bounding interpolation of trailing unrecognized words. */
  durationMs?: number;
}

interface Job extends TimingTarget {
  key: string;
  attempts: number;
  notBefore: number;
}

const aligned = new Map<string, WordAlignment | null>();
const queue: Job[] = [];
const queuedKeys = new Set<string>();
const inFlightKeys = new Set<string>();
let pausedUntil = 0;
let disabled = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function keyOf(bookId: string, chapterIdx: number, chunkIdx: number): string {
  return `${bookId}:${chapterIdx}:${chunkIdx}`;
}

/**
 * Aligned timings for a chunk, if they have arrived and are trustworthy.
 * Synchronous — safe to call every animation frame.
 */
export function getAlignedWordTimings(bookId: string, chapterIdx: number, chunkIdx: number): WordAlignment | null {
  return aligned.get(keyOf(bookId, chapterIdx, chunkIdx)) ?? null;
}

/**
 * Make sure timings for these chunks are on their way. Already aligned,
 * queued or in-flight chunks are skipped; `front` moves the targets ahead of
 * other waiting work (the playhead chunk).
 */
export function requestWordTimings(targets: TimingTarget[], opts: { front?: boolean } = {}): void {
  const fresh: Job[] = [];
  for (const t of targets) {
    const key = keyOf(t.bookId, t.chapterIdx, t.chunk.chunkIdx);
    if (aligned.has(key) || inFlightKeys.has(key)) continue;
    if (queuedKeys.has(key)) {
      if (opts.front) {
        const idx = queue.findIndex((j) => j.key === key);
        if (idx > 0) fresh.push(...queue.splice(idx, 1));
      }
      continue;
    }
    queuedKeys.add(key);
    fresh.push({ ...t, key, attempts: 0, notBefore: 0 });
  }
  if (fresh.length === 0) return;
  if (opts.front) queue.unshift(...fresh);
  else queue.push(...fresh);
  pump();
}

/** Drop waiting requests (a narration session ended). In-flight ones still land in the cache. */
export function cancelPendingWordTimings(): void {
  for (const j of queue) queuedKeys.delete(j.key);
  queue.length = 0;
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
}

/** Test hook: forget everything, including the quota pause and disabled state. */
export function resetWordTimingsForTests(): void {
  cancelPendingWordTimings();
  aligned.clear();
  inFlightKeys.clear();
  pausedUntil = 0;
  disabled = false;
}

function pump(): void {
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  const now = Date.now();
  while (inFlightKeys.size < MAX_CONCURRENT) {
    const idx = queue.findIndex((j) => j.notBefore <= now);
    if (idx === -1) break;
    const job = queue.splice(idx, 1)[0]!;
    queuedKeys.delete(job.key);
    inFlightKeys.add(job.key);
    void run(job).finally(() => {
      inFlightKeys.delete(job.key);
      pump();
    });
  }
  if (queue.length > 0 && inFlightKeys.size < MAX_CONCURRENT) {
    const wake = Math.min(...queue.map((j) => j.notBefore));
    timer = setTimeout(pump, Math.max(50, wake - now));
  }
}

function retry(job: Job, delayMs: number, front = false): void {
  if (queuedKeys.has(job.key)) return;
  job.attempts++;
  job.notBefore = Date.now() + delayMs;
  queuedKeys.add(job.key);
  if (front) queue.unshift(job);
  else queue.push(job);
}

async function run(job: Job): Promise<void> {
  const local = await db.wordTimings.get([job.bookId, job.chapterIdx, job.chunk.chunkIdx]).catch(() => undefined);
  if (local && !isStale(job, local.timings)) {
    settle(job, local.timings);
    return;
  }
  if (disabled) return;
  if (Date.now() < pausedUntil) {
    retry(job, pausedUntil - Date.now(), true);
    return;
  }

  try {
    const { timings } = await api.getChunkTimings(job.bookId, job.chapterIdx, job.chunk.chunkIdx);
    await db.wordTimings
      .put({ bookId: job.bookId, chapterIdx: job.chapterIdx, chunkIdx: job.chunk.chunkIdx, timings })
      .catch(() => undefined);
    settle(job, timings);
  } catch (err) {
    if (!(err instanceof ApiError)) {
      // Offline, timed out, or the network dropped — try again later.
      if (job.attempts < MAX_ATTEMPTS) retry(job, RETRY_BASE_MS * 2 ** job.attempts);
      return;
    }
    if (err.status === 429 && err.code === 'stt_quota') {
      pausedUntil = Date.now() + (err.retryAfterMs ?? 60 * 60_000);
      if (import.meta.env.DEV) {
        console.info(`[timings] daily speech-recognition allowance used up; pausing until ${new Date(pausedUntil).toISOString()}`);
      }
      retry(job, pausedUntil - Date.now(), true);
      job.attempts = 0; // waiting out the quota is not a failure
      return;
    }
    if (err.status === 503 && err.code === 'stt_unconfigured') {
      disabled = true;
      if (import.meta.env.DEV) console.info('[timings] not configured on the server; word highlighting disabled');
      cancelPendingWordTimings();
      return;
    }
    if (err.status === 409) {
      if (job.attempts < NO_AUDIO_MAX_ATTEMPTS) retry(job, NO_AUDIO_RETRY_MS);
      return;
    }
    if (err.status === 404) return;
    if (job.attempts < MAX_ATTEMPTS) retry(job, err.retryAfterMs ?? RETRY_BASE_MS * 2 ** job.attempts);
    else if (import.meta.env.DEV) console.warn(`[timings] giving up on chunk ${job.key}: ${err.message}`);
  }
}

/** Timings recognized from audio of a different size than the local copy. */
function isStale(job: Job, timings: ChunkWordTimings): boolean {
  return job.audioBytes !== undefined && timings.audioBytes !== null && timings.audioBytes !== job.audioBytes;
}

function settle(job: Job, timings: ChunkWordTimings): void {
  let result: WordAlignment | null = null;
  if (isStale(job, timings)) {
    if (import.meta.env.DEV) {
      console.warn(`[timings] chunk ${job.key}: timings are for different audio (${timings.audioBytes} vs ${job.audioBytes} bytes)`);
    }
  } else {
    const words = timings.words.map(([word, startMs, endMs]) => ({ word, startMs, endMs }));
    result = alignWords(job.chunk.text, words, { durationMs: job.durationMs });
    if (import.meta.env.DEV) {
      console.info(
        `[timings] chunk ${job.key}: ${result?.words.length ?? 0} words, ${Math.round((result?.matchRatio ?? 0) * 100)}% matched`,
      );
    }
    if (result && result.matchRatio < MIN_MATCH_RATIO) result = null;
  }
  aligned.set(job.key, result);
  // Bounded memory over a long session: drop the oldest entries.
  while (aligned.size > MAX_CACHED) {
    const oldest = aligned.keys().next().value;
    if (oldest === undefined) break;
    aligned.delete(oldest);
  }
}
