/**
 * Narration orchestrator (§9.2, §9.3): owns the play session for one chapter.
 * Resolves chunk audio (local blob → server cache → generation queue with
 * user-priority for the playhead), drives the ping-pong player, prefetches
 * generation ahead of the playhead (§9.2: stay ≥5 chunks in front), persists
 * listening progress every few seconds, and wires MediaSession. While speed
 * reading is on screen it holds playback until each chunk's word timings are
 * in (§9.5).
 */

import { create } from 'zustand';
import { msForOffset, snapSpeed, type Chunk } from '@readerfriend/shared';
import { db } from '../db/dexie';
import { useSettingsStore } from './settings';
import { generationQueue } from '../audio/generationQueue';
import { ChunkNotGeneratedError, getCachedChunkAudio, resolveChunkAudio } from '../audio/audioStore';
import { PingPongPlayer, type PlayerEvent } from '../audio/player';
import { measureAudioDurationMs } from '../audio/duration';
import {
  cancelPendingWordTimings,
  getAlignedWordTimings,
  getWordTimingsStatus,
  requestWordTimings,
  waitForWordTimings,
} from '../audio/wordTimings';
import { blobStore } from '../adapters/blobStore.dexie';

/** §9.2 prefetch: keep at least this many chunks (~10 min audio at 1×) ahead. */
const AHEAD_CHUNKS = 5;
/** Ceiling for the speed-scaled prefetch window (see aheadChunks). */
const MAX_AHEAD_CHUNKS = 12;
const PROGRESS_INTERVAL_MS = 5_000;
/** Start word-timed seeks slightly early so the first syllable is not clipped. */
const SEEK_LEAD_MS = 100;
/** How long a seek to a text position waits for timings already on the device. */
const CACHED_TIMINGS_WAIT_MS = 400;
/**
 * Longest a speed-reading hold waits for word timings before playing anyway.
 * Failed requests normally give up well before this (the chunk then reads as
 * unavailable and plays); this only bounds a request that never settles.
 */
const HOLD_MAX_MS = 180_000;

/** The plan fields narration needs — local StoredChunk rows satisfy this. */
export type NarratableChunk = Pick<Chunk, 'chunkIdx' | 'charStart' | 'charEnd' | 'text'> & {
  /** Exact audio length when measured earlier on this device. */
  durationMs?: number | null;
};

/** Where playback starts within the first chunk: ms, or a chapter text offset. */
export type StartAt = number | { offset: number };

/** Live playback position, read straight from the audio element. */
export interface PlaybackClock {
  bookId: string;
  chapterIdx: number;
  chunkIdx: number;
  positionMs: number;
  /** Exact (decoded) length when measured, else the element's estimate; 0 if unknown. */
  durationMs: number;
}

interface NarrationState {
  active: boolean;
  bookId: string | null;
  chapterIdx: number | null;
  chapterTitle: string | null;
  chunkIdx: number | null;
  totalChunks: number;
  positionMs: number;
  durationMs: number;
  playing: boolean;
  rate: number;
  /** True while the playhead chunk is being generated (spinner). */
  waiting: boolean;
  /**
   * Speed reading is on screen (§9.5): playback needs each chunk's word
   * timings, and holds until they arrive.
   */
  requireWordTimings: boolean;
  /** True while playback is held for the playhead chunk's word timings. */
  syncing: boolean;
  error: string | null;

  start(bookId: string, chapterIdx: number, chapterTitle: string, chunks: NarratableChunk[], startChunkIdx?: number, startAt?: StartAt): Promise<void>;
  stop(): void;
  toggle(): void;
  play(): void;
  pause(): void;
  nextChunk(): void;
  prevChunk(): void;
  /** Jump playback to a chunk of the active session (§9.4 tap-to-play). */
  seekToChunk(chunkIdx: number): void;
  /** Jump to a position within a chunk of the active session. */
  seekToChunkPosition(chunkIdx: number, positionMs: number): void;
  /**
   * Jump to where a chapter text offset is spoken (sentence taps, §9.4):
   * exact with word timings, else by fraction of the chunk's real duration.
   * A jump into another chunk starts playing unless `autoplay` is false
   * (speed reading keeps a pause paused, §9.5).
   */
  seekToChunkOffset(chunkIdx: number, charOffset: number, opts?: { autoplay?: boolean }): void;
  skip(seconds: number): void;
  setRate(rate: number): void;
  /** Speed reading shown/hidden: hold playback for word timings while shown (§9.5). */
  setRequireWordTimings(on: boolean): void;
}

export const useNarration = create<NarrationState>()((set, get) => ({
  active: false,
  bookId: null,
  chapterIdx: null,
  chapterTitle: null,
  chunkIdx: null,
  totalChunks: 0,
  positionMs: 0,
  durationMs: 0,
  playing: false,
  rate: snapSpeed(useSettingsStore.getState().settings.speed),
  waiting: false,
  requireWordTimings: false,
  syncing: false,
  error: null,

  async start(bookId, chapterIdx, chapterTitle, chunks, startChunkIdx, startAt) {
    get().stop();
    const byIdx = new Map<number, NarratableChunk>();
    const durations = new Map<number, number>();
    for (const c of chunks) {
      byIdx.set(c.chunkIdx, c);
      if (c.durationMs) durations.set(c.chunkIdx, c.durationMs);
    }
    holdOverride = null;
    session = {
      bookId,
      chapterIdx,
      chapterTitle,
      chunks,
      byIdx,
      order: chunks.map((c) => c.chunkIdx),
      durations,
      measuring: new Set(),
      audioBytes: new Map(),
    };

    const first = startChunkIdx ?? chunks[0]?.chunkIdx;
    if (first === undefined) {
      session = null;
      set({ error: 'This chapter has no narration chunks.' });
      return;
    }

    // The speed setting may have changed while nothing played (Settings
    // screen, another device via sync) — start at the current one.
    const rate = snapSpeed(useSettingsStore.getState().settings.speed);
    player = new PingPongPlayer();
    player.on(handlePlayerEvent);
    player.setRate(rate);
    set({
      rate,
      active: true,
      bookId,
      chapterIdx,
      chapterTitle,
      chunkIdx: first,
      totalChunks: chunks.length,
      positionMs: 0,
      durationMs: 0,
      playing: false,
      waiting: false,
      syncing: false,
      error: null,
    });

    void setupMediaSession();
    queueUnsub = generationQueue.subscribe(() => void refreshAhead());
    progressTimer = setInterval(() => void persistProgress(), PROGRESS_INTERVAL_MS);

    await playChunk(first, {
      autoplay: true,
      ...(typeof startAt === 'number' ? { startMs: startAt } : startAt ? { startOffset: startAt.offset } : {}),
    });
  },

  stop() {
    const wasActive = get().active;
    const posMs = player?.positionMs ?? get().positionMs;
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = undefined;
    }
    if (queueUnsub) {
      queueUnsub();
      queueUnsub = undefined;
    }
    teardownMediaSession();
    cancelHold();
    holdOverride = null;
    cancelPendingWordTimings();
    if (wasActive) void persistProgress(posMs);
    player?.destroy();
    player = null;
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
    inflight.clear();
    session = null;
    set({
      active: false,
      bookId: null,
      chapterIdx: null,
      chapterTitle: null,
      chunkIdx: null,
      totalChunks: 0,
      positionMs: 0,
      durationMs: 0,
      playing: false,
      waiting: false,
      syncing: false,
    });
  },

  toggle() {
    if (get().playing) get().pause();
    else get().play();
  },

  play() {
    if (!player || !session) return;
    const chunkIdx = player.currentChunkIdx;
    if (get().syncing) {
      // "Play anyway": pressing play during a hold plays the chunk without
      // its words rather than waiting on.
      cancelHold();
      holdOverride = chunkIdx;
      player.play();
      set({ playing: true });
      return;
    }
    playOrHold(session, chunkIdx);
  },

  pause() {
    if (!player) return;
    cancelHold(); // a paused hold must not resume by itself
    player.pause();
    set({ playing: false });
    void persistProgress();
  },

  nextChunk() {
    void playChunk(nextOrderIdx(1), { autoplay: true });
  },

  prevChunk() {
    if (get().positionMs > 3000) {
      clockFloor = null;
      player?.seek(0);
      set({ positionMs: 0 });
      return;
    }
    void playChunk(nextOrderIdx(-1), { autoplay: true });
  },

  seekToChunk(chunkIdx) {
    if (!session || !session.byIdx.has(chunkIdx)) return;
    if (session.order.indexOf(chunkIdx) === -1) return;
    void playChunk(chunkIdx, { autoplay: true });
  },

  seekToChunkPosition(chunkIdx, positionMs) {
    if (!session || !session.byIdx.has(chunkIdx)) return;
    // A pending cross-chunk wait hasn't updated chunkIdx yet — a same-chunk
    // seek then would touch the old element and later lose to the wait.
    // Route through playChunk instead, which owns the wait.
    if (get().chunkIdx === chunkIdx && !get().waiting) {
      const ms = Math.max(0, positionMs);
      clockFloor = null;
      player?.seek(ms);
      set({ positionMs: ms });
      return;
    }
    void playChunk(chunkIdx, { autoplay: true, startMs: positionMs > 0 ? positionMs : undefined });
  },

  seekToChunkOffset(chunkIdx, charOffset, opts) {
    const sess = session;
    const chunk = sess?.byIdx.get(chunkIdx);
    if (!sess || !chunk) return;
    // Same rule as seekToChunkPosition: a pending cross-chunk wait owns the
    // player, so route through playChunk unless this chunk is loaded.
    if (get().chunkIdx === chunkIdx && !get().waiting && player) {
      const target = seekTargetForOffset(sess, chunk, charOffset);
      holdClockAt(chunkIdx, target?.wordMs);
      if (target) {
        player.seek(target.ms);
        set({ positionMs: target.ms });
      } else {
        player.seekFraction(fractionOf(chunk, charOffset));
        set({ positionMs: player.positionMs });
      }
      return;
    }
    void playChunk(chunkIdx, { autoplay: opts?.autoplay ?? true, startOffset: charOffset });
  },

  skip(seconds) {
    if (!player) return;
    const target = get().positionMs + seconds * 1000;
    const duration = get().durationMs;
    if (duration > 0 && target >= duration) {
      get().nextChunk();
      return;
    }
    clockFloor = null;
    player.seek(Math.max(0, target));
    set({ positionMs: Math.max(0, target) });
  },

  setRate(requested) {
    const rate = snapSpeed(requested);
    set({ rate });
    player?.setRate(rate);
    // Speed is a synced setting (§6.1); local write now, server sync in the
    // sync task.
    useSettingsStore.getState().update({ speed: rate });
    void refreshAhead(); // the prefetch window grows with the speed
  },

  setRequireWordTimings(on) {
    if (get().requireWordTimings === on) return;
    set({ requireWordTimings: on });
    if (!session || !player) return;
    if (on) {
      // Turned on mid-chunk: hold now if this chunk's words are not in yet.
      if (get().playing) playOrHold(session, player.currentChunkIdx);
    } else if (get().syncing) {
      // Speed reading closed during a hold: carry on playing.
      cancelHold();
      player.play();
      set({ playing: true });
    }
  },
}));

// ---------------------------------------------------------------------------
// Session plumbing (module scope: one narration session at a time)

interface Session {
  bookId: string;
  chapterIdx: number;
  chapterTitle: string;
  /** The chapter's chunks in reading order, as passed to start(). */
  chunks: NarratableChunk[];
  byIdx: Map<number, NarratableChunk>;
  order: number[];
  /** chunkIdx → exact audio length (decoded), filled as chunks resolve. */
  durations: Map<number, number>;
  /** Chunks whose duration is being measured right now. */
  measuring: Set<number>;
  /** chunkIdx → size of the local audio (word timings from other bytes are stale). */
  audioBytes: Map<number, number>;
}

let session: Session | null = null;
let player: PingPongPlayer | null = null;
/** Bumped at every playChunk request. A wait that resolves after a newer
 *  request (another tap, skip, chapter change) must not touch the player —
 *  but it can't detect that via state.chunkIdx, which only updates once
 *  audio resolves, so the stale comparison silently discarded every
 *  cross-chunk wait's result and left the spinner stuck. */
let playRequestSeq = 0;
/**
 * A word-timed seek starts the audio SEEK_LEAD_MS early. Until playback
 * reaches the target word, the highlight clock reads that word's start, so
 * the word (or sentence) before it never flashes up.
 */
let clockFloor: { chunkIdx: number; ms: number } | null = null;
/** Bumped to cancel a speed-reading hold (§9.5) still waiting for timings. */
let holdSeq = 0;
/** The chunk the user chose to play without its words ("Play anyway"). */
let holdOverride: number | null = null;

let progressTimer: ReturnType<typeof setInterval> | undefined;
let queueUnsub: (() => void) | undefined;
/** chunkIdx → object URL for the current session. */
const urls = new Map<number, string>();
/** chunkIdx → in-flight audio resolution (dedupes concurrent refreshes). */
const inflight = new Map<number, Promise<Blob | null>>();

function nextOrderIdx(delta: number): number | undefined {
  if (!session) return undefined;
  const cur = useNarration.getState().chunkIdx;
  const pos = cur === null ? -1 : session.order.indexOf(cur);
  return session.order[pos + delta];
}

/** Resolve audio for one chunk and point the player at it. */
async function playChunk(
  chunkIdx: number | undefined,
  opts: { autoplay: boolean; startMs?: number; startOffset?: number } = { autoplay: true },
): Promise<void> {
  if (!session || !player || chunkIdx === undefined) return;
  const sess = session;
  const seq = ++playRequestSeq;
  const chunk = sess.byIdx.get(chunkIdx);
  if (!chunk) return;
  cancelHold(); // this request supersedes any hold in progress

  let blob = await getCachedChunkAudio(sess.bookId, sess.chapterIdx, chunkIdx);
  // Superseded while the cache read was in flight — a newer tap/skip or a
  // session restart (stop + start). Without this the stale request loads its
  // chunk into whatever player exists by then, hijacking the new session.
  if (session !== sess || seq !== playRequestSeq) return;
  if (!blob) {
    // §9.3: pause, show the spinner, resume when the chunk arrives. The
    // playhead chunk generates with user priority through the rate-limited
    // queue (never a bypass).
    useNarration.setState({ waiting: true, playing: false });
    generationQueue.prioritize(sess.bookId, sess.chapterIdx, chunkIdx);
    blob = await waitForChunk(chunkIdx);
    // Superseded by a newer playChunk request (another tap/skip), or the
    // session ended (stop() nulls it). The newer request owns the flags.
    if (session !== sess || seq !== playRequestSeq) return; // user moved on
    if (!blob) {
      useNarration.setState({
        waiting: false,
        error: 'This chunk could not be generated. Check your connection and try again.',
      });
      return;
    }
  }

  // Reuse the chunk's live object URL when one exists (a seek back into
  // already-resolved territory) — a fresh URL per seek just leaks the old one.
  const existing = urls.get(chunkIdx);
  const url = existing ?? URL.createObjectURL(blob);
  if (!existing) urls.set(chunkIdx, url);
  noteChunkAudio(sess, chunkIdx, blob, true);
  if (opts.startOffset !== undefined && !getAlignedWordTimings(sess.bookId, sess.chapterIdx, chunkIdx)) {
    // Saved timings load in tens of milliseconds — worth a brief wait so a
    // tap lands on the exact word instead of a position estimated from the
    // character count.
    await waitForWordTimings(sess.bookId, sess.chapterIdx, chunkIdx, CACHED_TIMINGS_WAIT_MS);
    if (session !== sess || seq !== playRequestSeq || !player) return;
  }
  // Paused first, so the load's chunkChange event is not mistaken for
  // playback rolling into the next chunk; playOrHold below decides.
  player.pause();
  player.loadQueue([{ url, chunkIdx }], 0);
  let startMs = opts.startMs;
  clockFloor = null;
  if (opts.startOffset !== undefined) {
    const target = seekTargetForOffset(sess, chunk, opts.startOffset);
    holdClockAt(chunkIdx, target?.wordMs);
    if (target) startMs = target.ms;
    // No timings or measured duration yet: seek by fraction once the
    // element knows its duration (never against a guessed one).
    else player.seekFraction(fractionOf(chunk, opts.startOffset));
  }
  if (startMs) player.seek(startMs);
  useNarration.setState({
    chunkIdx,
    positionMs: startMs ?? 0,
    waiting: false,
    error: null,
    playing: false,
  });
  if (opts.autoplay) playOrHold(sess, chunkIdx);
  void refreshAhead();
}

/**
 * Speed reading (§9.5) cannot show a chunk without its word timings, so
 * while it is on screen a chunk whose timings are still on their way does
 * not play: playback holds ("Syncing words…") and starts once they arrive.
 * Timings that will not come (poor match, over quota, offline) never hold.
 */
function needsHold(sess: Session, chunkIdx: number): boolean {
  if (!useNarration.getState().requireWordTimings) return false;
  if (holdOverride === chunkIdx) return false;
  return getWordTimingsStatus(sess.bookId, sess.chapterIdx, chunkIdx) === 'pending';
}

/** Play the loaded chunk now, or hold until its word timings are in (§9.5). */
function playOrHold(sess: Session, chunkIdx: number): void {
  const p = player;
  if (!p || session !== sess) return;
  if (!needsHold(sess, chunkIdx)) {
    cancelHold();
    p.play();
    useNarration.setState({ playing: true });
    return;
  }
  p.pause();
  const hold = ++holdSeq;
  useNarration.setState({ playing: false, syncing: true });
  requestTimings(sess, chunkIdx, true);
  void waitForWordTimings(sess.bookId, sess.chapterIdx, chunkIdx, HOLD_MAX_MS).then(() => {
    // Superseded: another chunk was asked for, the user paused or chose
    // "Play anyway", speed reading closed, or the session ended.
    if (hold !== holdSeq || session !== sess || player !== p) return;
    useNarration.setState({ syncing: false });
    if (p.currentChunkIdx !== chunkIdx) return;
    p.play();
    useNarration.setState({ playing: true });
  });
}

/** Drop a waiting hold without starting playback. */
function cancelHold(): void {
  holdSeq++;
  if (useNarration.getState().syncing) useNarration.setState({ syncing: false });
}

/**
 * Wait for a chunk's audio to appear in the local cache (the generation
 * queue writes it there). Resolves null when the job disappears without
 * producing audio (dropped after retries, or the session ended).
 */
function waitForChunk(chunkIdx: number): Promise<Blob | null> {
  const existing = inflight.get(chunkIdx);
  if (existing) return existing;
  let resolveP: (b: Blob | null) => void = () => undefined;
  const p = new Promise<Blob | null>((resolve) => {
    resolveP = resolve;
  });
  inflight.set(chunkIdx, p);

  const sess = session;
  let unsub: (() => void) | undefined;
  const check = async () => {
    if (!sess) {
      finish(null);
      return;
    }
    const local = await getCachedChunkAudio(sess.bookId, sess.chapterIdx, chunkIdx);
    if (local) {
      finish(local);
      return;
    }
    if (!generationQueue.isQueued(sess.bookId, sess.chapterIdx, chunkIdx)) {
      finish(null);
    }
  };
  const finish = (b: Blob | null) => {
    unsub?.();
    if (inflight.get(chunkIdx) === p) inflight.delete(chunkIdx);
    resolveP(b);
  };
  void check();
  if (inflight.get(chunkIdx) === p) unsub = generationQueue.subscribe(() => void check());
  return p;
}

/**
 * Keep the player's queue fed in order (§9.2): resolve the next chunks
 * ahead of the playhead from local/server cache, and enqueue generation for
 * every one in the window that has no audio yet. The player queue stops at
 * the first gap so it stays contiguous — later refreshes fill it as chunks
 * land — but the rest of the window is still resolved and enqueued.
 * Enqueueing only the first missing chunk made generation serial (one
 * ~60s render per chunk), barely ahead of 2× playback; word timings, which
 * need the audio, then landed after their chunk had started, so word mode
 * showed the sentence fallback at the start of nearly every chunk.
 *
 * Chunks resolved earlier must be RE-QUEUED, not skipped: loadQueue resets
 * the queue to a single track on every seek (skip buttons, taps), while
 * their object URLs stay live in `urls` until the playhead moves past them.
 * Skipping a still-live chunk opens a hole in the queue, and the next chunk
 * boundary leaps ahead past several chunks (the "skip ahead" bug).
 */
async function refreshAhead(): Promise<void> {
  const sess = session;
  const p = player;
  if (!sess || !p) return;
  const cur = useNarration.getState().chunkIdx;
  if (cur === null) return;
  const pos = sess.order.indexOf(cur);

  const queued = new Set(p.queuedIdxs());
  let contiguous = true; // no gap yet between the playhead and this chunk
  const ahead = aheadChunks(useNarration.getState().rate);
  for (let k = 1; k <= ahead && pos + k < sess.order.length; k++) {
    // A chapter change or restart while an await is in flight: this refresh
    // belongs to the old session — the new one must feed its own player.
    if (session !== sess || player !== p) return;
    const idx = sess.order[pos + k]!;
    if (queued.has(idx)) continue;
    const existing = urls.get(idx);
    if (existing) {
      if (contiguous) {
        p.extendQueue([{ url: existing, chunkIdx: idx }]);
        queued.add(idx);
      }
      continue;
    }
    // Already queued or rendering: no audio yet, and no need to probe the
    // caches again on every queue event.
    if (generationQueue.isQueued(sess.bookId, sess.chapterIdx, idx)) {
      contiguous = false;
      continue;
    }
    const pending = inflight.get(idx);
    const blob = await (pending ?? resolveChunkAudio(sess.bookId, sess.chapterIdx, idx, { generate: false })
      .then((r) => r.blob)
      .catch((err: unknown) => {
        if (err instanceof ChunkNotGeneratedError) {
          generationQueue.enqueue(sess.bookId, sess.chapterIdx, [idx], 'prefetch');
        }
        return null;
      }));
    if (session !== sess || player !== p) return;
    inflight.delete(idx);
    if (!blob) {
      contiguous = false; // gap: the queue will fill it
      continue;
    }
    const url = URL.createObjectURL(blob);
    urls.set(idx, url);
    noteChunkAudio(sess, idx, blob, false);
    if (contiguous) {
      p.extendQueue([{ url, chunkIdx: idx }]);
      queued.add(idx);
    }
  }
}

/**
 * Chunks to keep resolved ahead of the playhead. Faster playback eats the
 * window faster while generation (25–70 s a chunk) and word timings take as
 * long as ever, so the window grows with the speed — the same ~10 minutes of
 * audio, in wall-clock time, up to a ceiling.
 */
export function aheadChunks(rate: number): number {
  return Math.min(MAX_AHEAD_CHUNKS, Math.ceil(AHEAD_CHUNKS * Math.max(1, rate)));
}

/**
 * Follow-up once a chunk's audio is in hand: request its word timings (the
 * playhead chunk first) and measure its exact duration, persisted on the
 * local chunk row so later sessions start with it (§9.4).
 */
function noteChunkAudio(sess: Session, chunkIdx: number, blob: Blob, isPlayhead: boolean): void {
  if (!sess.byIdx.has(chunkIdx)) return;
  sess.audioBytes.set(chunkIdx, blob.size);
  requestTimings(sess, chunkIdx, isPlayhead);
  if (sess.durations.has(chunkIdx) || sess.measuring.has(chunkIdx)) return;
  sess.measuring.add(chunkIdx);
  void measureAudioDurationMs(blob).then(async (ms) => {
    sess.measuring.delete(chunkIdx);
    if (ms === null) return;
    sess.durations.set(chunkIdx, ms);
    await db.chunks.update([sess.bookId, sess.chapterIdx, chunkIdx], { durationMs: ms }).catch(() => undefined);
  });
}

/** Ask for a chunk's word timings once its audio is known; the playhead goes first. */
function requestTimings(sess: Session, chunkIdx: number, isPlayhead: boolean): void {
  const chunk = sess.byIdx.get(chunkIdx);
  const audioBytes = sess.audioBytes.get(chunkIdx);
  if (!chunk || audioBytes === undefined) return;
  requestWordTimings(
    [{ bookId: sess.bookId, chapterIdx: sess.chapterIdx, chunk, audioBytes, durationMs: sess.durations.get(chunkIdx) }],
    { front: isPlayhead },
  );
}

/** Position of a chapter text offset within its chunk, 0–1, by characters. */
function fractionOf(chunk: NarratableChunk, charOffset: number): number {
  const len = chunk.charEnd - chunk.charStart;
  return len > 0 ? Math.max(0, Math.min(1, (charOffset - chunk.charStart) / len)) : 0;
}

/**
 * Where a chapter text offset is spoken in its chunk: exact from word
 * timings (`wordMs`, the word's own start; `ms` adds the seek lead), else
 * proportional to the measured duration. Null when neither is known yet —
 * the caller then seeks by fraction once metadata loads.
 */
function seekTargetForOffset(
  sess: Session,
  chunk: NarratableChunk,
  charOffset: number,
): { ms: number; wordMs?: number } | null {
  const timings = getAlignedWordTimings(sess.bookId, sess.chapterIdx, chunk.chunkIdx);
  if (timings) {
    const wordMs = msForOffset(timings.words, charOffset - chunk.charStart);
    return { ms: Math.max(0, wordMs - SEEK_LEAD_MS), wordMs };
  }
  const duration = sess.durations.get(chunk.chunkIdx);
  return duration ? { ms: Math.round(fractionOf(chunk, charOffset) * duration) } : null;
}

function holdClockAt(chunkIdx: number, wordMs: number | undefined): void {
  clockFloor = wordMs === undefined ? null : { chunkIdx, ms: wordMs };
}

/** The narrated chapter's chunks in reading order (speed reading, §9.5). */
export function getNarrationChunks(): readonly NarratableChunk[] | null {
  return session?.chunks ?? null;
}

/**
 * The live playback position for the highlight loop (§9.4), read from the
 * audio element on demand — not the 250ms store tick, which is too coarse
 * for words (~300ms each).
 */
export function getPlaybackClock(): PlaybackClock | null {
  const sess = session;
  const p = player;
  if (!sess || !p) return null;
  const chunkIdx = p.currentChunkIdx;
  if (chunkIdx < 0) return null;
  let positionMs = p.positionMs;
  if (clockFloor) {
    if (clockFloor.chunkIdx === chunkIdx && positionMs < clockFloor.ms) positionMs = clockFloor.ms;
    else clockFloor = null; // reached the word, or moved on
  }
  return {
    bookId: sess.bookId,
    chapterIdx: sess.chapterIdx,
    chunkIdx,
    positionMs,
    durationMs: sess.durations.get(chunkIdx) ?? p.durationMs,
  };
}

function handlePlayerEvent(ev: PlayerEvent): void {
  switch (ev.type) {
    case 'position': {
      const measured = player ? session?.durations.get(player.currentChunkIdx) : undefined;
      useNarration.setState({ positionMs: ev.ms, durationMs: measured ?? player?.durationMs ?? 0 });
      break;
    }
    case 'chunkChange': {
      const chunkIdx = ev.chunkIdx;
      useNarration.setState({ chunkIdx, positionMs: 0 });
      // Release object URLs behind the playhead.
      if (session) {
        const pos = session.order.indexOf(chunkIdx);
        for (const idx of session.order.slice(0, Math.max(0, pos - 1))) {
          const url = urls.get(idx);
          if (url) {
            URL.revokeObjectURL(url);
            urls.delete(idx);
          }
        }
      }
      // The new playhead's timings jump the queue (and are asked for again
      // if an earlier request gave up).
      if (session) requestTimings(session, chunkIdx, true);
      // Playback rolled on into this chunk (a load by playChunk happens
      // paused and decides for itself): speed reading holds here until its
      // words are in.
      if (session && player?.playing && needsHold(session, chunkIdx)) playOrHold(session, chunkIdx);
      void persistProgress();
      void refreshAhead();
      break;
    }
    case 'ended': {
      // The queue can run dry mid-chapter while the prefetch fills; keep
      // going if there is a next chunk, otherwise the chapter is done (§9.3).
      const next = nextOrderIdx(1);
      if (next !== undefined) void playChunk(next, { autoplay: true });
      else useNarration.getState().stop();
      break;
    }
    case 'error':
      useNarration.setState({ error: 'Audio playback failed.', playing: false });
      break;
  }
}

async function persistProgress(positionOverrideMs?: number): Promise<void> {
  const s = useNarration.getState();
  if (!s.active || !s.bookId || !session || s.chapterIdx === null) return;
  const chunk = session.byIdx.get(s.chunkIdx ?? -1);
  try {
    await db.progress.put({
      bookId: s.bookId,
      chapterIdx: s.chapterIdx,
      charOffset: chunk?.charStart ?? 0,
      chunkIdx: s.chunkIdx,
      audioPositionMs: positionOverrideMs ?? s.positionMs,
      updatedAt: Date.now(),
    });
  } catch {
    // Progress persistence is best-effort.
  }
}

// ---------------------------------------------------------------------------
// MediaSession (§9.3): OS media controls and lock-screen metadata.

let artworkUrl: string | null = null;

async function setupMediaSession(): Promise<void> {
  if (!('mediaSession' in navigator) || !session) return;
  const sess = session;
  const ms = navigator.mediaSession;
  const book = await db.books.get(sess.bookId);
  if (!sess || session !== sess) return;
  ms.metadata = new MediaMetadata({
    title: sess.chapterTitle ?? book?.title ?? 'Narration',
    artist: book?.author ?? '',
    album: book?.title ?? 'Readerfriend',
    artwork: [],
  });
  if (book?.coverKey && !artworkUrl) {
    const blob = await blobStore.get(book.coverKey);
    if (blob && session === sess) {
      artworkUrl = URL.createObjectURL(blob);
      if (ms.metadata instanceof MediaMetadata) {
        ms.metadata.artwork = [{ src: artworkUrl, sizes: '512x512', type: blob.type || 'image/jpeg' }];
      }
    }
  }
  const n = useNarration.getState();
  const handlers: Array<[MediaSessionAction, (d?: MediaSessionActionDetails) => void]> = [
    ['play', () => n.play()],
    ['pause', () => n.pause()],
    ['previoustrack', () => n.prevChunk()],
    ['nexttrack', () => n.nextChunk()],
    ['seekbackward', () => n.skip(-15)],
    ['seekforward', () => n.skip(15)],
    ['stop', () => n.stop()],
  ];
  for (const [action, handler] of handlers) {
    try {
      ms.setActionHandler(action, handler);
    } catch {
      // Unsupported action on this platform; fine.
    }
  }
}

function teardownMediaSession(): void {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = null;
    for (const action of ['play', 'pause', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward', 'stop'] as MediaSessionAction[]) {
      navigator.mediaSession.setActionHandler(action, null);
    }
  } catch {
    // Ignore.
  }
  if (artworkUrl) {
    URL.revokeObjectURL(artworkUrl);
    artworkUrl = null;
  }
}
