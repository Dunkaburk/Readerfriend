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
 * When the allowance is used up the queue pauses until it resets; word mode
 * shows the sentence meanwhile.
 *
 * The chunk that is playing is urgent: it jumps the queue, gets a slot of
 * its own when prefetch requests fill the others, and a failed request is
 * retried within seconds, where prefetch work backs off for minutes. Listeners hear about every chunk whose status may have changed,
 * so the player can say when words are still syncing.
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
/** Retry delays for the playing chunk: a failed recognition costs seconds, not minutes. */
const PLAYHEAD_RETRY_MS = [3_000, 6_000, 12_000];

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
  /** The playhead chunk (now or earlier): fast retries. */
  urgent: boolean;
}

/** `ready`: aligned timings to highlight; `pending`: on their way; `unavailable`: word mode shows sentences. */
export type WordTimingsStatus = 'ready' | 'pending' | 'unavailable';

const aligned = new Map<string, WordAlignment | null>();
const queue: Job[] = [];
const queuedKeys = new Set<string>();
const inFlight = new Map<string, Job>();
/** Chunks whose requests were given up on; asking again clears the mark. */
const failedKeys = new Set<string>();
const listeners = new Set<() => void>();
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
 * Where a chunk's timings stand, for the player's "syncing words" note.
 * A chunk not asked about yet counts as pending: its audio is still resolving.
 */
export function getWordTimingsStatus(bookId: string, chapterIdx: number, chunkIdx: number): WordTimingsStatus {
  const key = keyOf(bookId, chapterIdx, chunkIdx);
  if (aligned.has(key)) return aligned.get(key) ? 'ready' : 'unavailable';
  if (disabled || failedKeys.has(key) || Date.now() < pausedUntil) return 'unavailable';
  return 'pending';
}

/**
 * Why timings are unavailable across the board, if they are: the daily
 * recognition allowance is used up (until `until`, epoch ms), or the server
 * has no recognizer configured. Null otherwise.
 */
export function wordTimingsBlocked(): { reason: 'quota'; until: number } | { reason: 'disabled' } | null {
  if (disabled) return { reason: 'disabled' };
  if (Date.now() < pausedUntil) return { reason: 'quota', until: pausedUntil };
  return null;
}

/** Be told whenever a chunk's status may have changed. Returns an unsubscribe function. */
export function subscribeWordTimings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Resolves once a chunk's timings are no longer pending, or after
 * `timeoutMs` — whichever comes first. Never rejects.
 */
export function waitForWordTimings(
  bookId: string,
  chapterIdx: number,
  chunkIdx: number,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    const settled = () => getWordTimingsStatus(bookId, chapterIdx, chunkIdx) !== 'pending';
    if (settled()) return resolve();
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    const unsubscribe = subscribeWordTimings(() => {
      if (settled()) done();
    });
  });
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * Make sure timings for these chunks are on their way. Already aligned,
 * queued or in-flight chunks are skipped; `front` marks the targets as the
 * playhead: they move ahead of other waiting work, a request backing off
 * is retried now, and failures are retried within seconds.
 */
export function requestWordTimings(targets: TimingTarget[], opts: { front?: boolean } = {}): void {
  const urgent = opts.front === true;
  const fresh: Job[] = [];
  for (const t of targets) {
    const key = keyOf(t.bookId, t.chapterIdx, t.chunk.chunkIdx);
    if (aligned.has(key)) continue;
    const running = inFlight.get(key);
    if (running) {
      if (urgent) running.urgent = true;
      continue;
    }
    if (queuedKeys.has(key)) {
      if (urgent) {
        const job = queue.splice(queue.findIndex((j) => j.key === key), 1)[0]!;
        if (!job.urgent) {
          job.urgent = true;
          job.attempts = 0;
          job.notBefore = Math.min(job.notBefore, Date.now());
        }
        fresh.push(job);
      }
      continue;
    }
    if (failedKeys.delete(key)) notify();
    queuedKeys.add(key);
    fresh.push({ ...t, key, attempts: 0, notBefore: 0, urgent });
  }
  if (fresh.length === 0) return;
  if (urgent) queue.unshift(...fresh);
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
  inFlight.clear();
  failedKeys.clear();
  listeners.clear();
  pausedUntil = 0;
  disabled = false;
}

/** A free slot, or the playhead's own: it never waits behind prefetch work. */
function canStart(job: Job): boolean {
  if (inFlight.size < MAX_CONCURRENT) return true;
  return job.urgent && ![...inFlight.values()].some((j) => j.urgent);
}

function pump(): void {
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  const now = Date.now();
  for (;;) {
    const idx = queue.findIndex((j) => j.notBefore <= now && canStart(j));
    if (idx === -1) break;
    const job = queue.splice(idx, 1)[0]!;
    queuedKeys.delete(job.key);
    inFlight.set(job.key, job);
    void run(job).finally(() => {
      inFlight.delete(job.key);
      pump();
    });
  }
  // Wake for the next job that could start once it is due; anything else
  // starts when a request finishes (which pumps again).
  const startable = queue.filter(canStart);
  if (startable.length > 0) {
    const wake = Math.min(...startable.map((j) => j.notBefore));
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

/**
 * Back off after a failed attempt: the playhead after 3, 6 and 12 seconds,
 * prefetch work exponentially from 15 seconds (or as the server asks).
 * Gives up once the attempts are spent.
 */
function retryOrGiveUp(job: Job, reason: string, serverDelayMs?: number | null): void {
  if (job.urgent) {
    const delay = PLAYHEAD_RETRY_MS[job.attempts];
    if (delay !== undefined) return retry(job, delay, true);
  } else if (job.attempts < MAX_ATTEMPTS) {
    return retry(job, serverDelayMs ?? RETRY_BASE_MS * 2 ** job.attempts);
  }
  giveUp(job, reason);
}

function giveUp(job: Job, reason: string): void {
  if (import.meta.env.DEV) console.warn(`[timings] giving up on chunk ${job.key}: ${reason}`);
  failedKeys.add(job.key);
  notify();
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
      return retryOrGiveUp(job, err instanceof Error ? err.message : String(err));
    }
    if (err.status === 429 && err.code === 'stt_quota') {
      pausedUntil = Date.now() + (err.retryAfterMs ?? 60 * 60_000);
      if (import.meta.env.DEV) {
        console.info(`[timings] daily speech-recognition allowance used up; pausing until ${new Date(pausedUntil).toISOString()}`);
      }
      retry(job, pausedUntil - Date.now(), true);
      job.attempts = 0; // waiting out the quota is not a failure
      notify();
      return;
    }
    if (err.status === 503 && err.code === 'stt_unconfigured') {
      disabled = true;
      if (import.meta.env.DEV) console.info('[timings] not configured on the server; word highlighting disabled');
      cancelPendingWordTimings();
      notify();
      return;
    }
    if (err.status === 409) {
      if (job.attempts < NO_AUDIO_MAX_ATTEMPTS) return retry(job, NO_AUDIO_RETRY_MS);
      return giveUp(job, 'the server has no copy of this audio');
    }
    if (err.status === 404) return giveUp(job, err.message);
    retryOrGiveUp(job, err.message, err.retryAfterMs);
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
  notify();
}
