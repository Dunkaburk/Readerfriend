/**
 * Narration seek behaviour (§9.4): a tap into a chunk that has no audio yet
 * must play that chunk once generation lands (it used to be discarded — the
 * "user moved on" guard compared against state.chunkIdx, which only updates
 * once audio resolves), and a newer seek must supersede an older in-flight
 * wait.
 *
 * The generation queue is a controllable fake mirroring the real queue's
 * emit semantics (including the no-op-enqueue emit suppression) — the real
 * singleton's rate gate and cross-test clock state would make the waits
 * nondeterministic. The tests drive a job to completion the way the real
 * queue does: run generateAndCache, then emit.
 */

import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/audio/generationQueue', () => {
  class GenerationQueue {
    private listeners = new Set<(s: unknown) => void>();
    private queued = new Set<string>();
    private emit(): void {
      for (const cb of [...this.listeners]) cb({});
    }
    prioritize(b: string, c: number, i: number): void {
      // Mirrors the real queue: an in-flight/queued job is kept, a missing
      // one is added as user-priority.
      this.queued.add(`${b}:${c}:${i}`);
      this.emit();
    }
    isQueued(b: string, c: number, i: number): boolean {
      return this.queued.has(`${b}:${c}:${i}`);
    }
    enqueue(b: string, c: number, idxs: number[]): void {
      let added = 0;
      for (const i of idxs) {
        const k = `${b}:${c}:${i}`;
        if (!this.queued.has(k)) {
          this.queued.add(k);
          added++;
        }
      }
      if (added === 0) return; // no-op enqueues must not emit (see real queue)
      this.emit();
    }
    subscribe(cb: (s: unknown) => void): () => void {
      this.listeners.add(cb);
      cb({});
      return () => this.listeners.delete(cb);
    }
    cancelAll(): void {
      this.queued.clear();
    }
    cancelBulk(): void {
      this.queued.clear();
    }
    /** Test hook: a job settles — like the real queue, it stops being tracked, then emits. */
    __settle(b: string, c: number, i: number): void {
      this.queued.delete(`${b}:${c}:${i}`);
      this.emit();
    }
  }
  return { generationQueue: new GenerationQueue() };
});

vi.mock('../src/audio/audioStore', () => {
  class ChunkNotGeneratedError extends Error {
    constructor() {
      super('Chunk has no audio yet');
      this.name = 'ChunkNotGeneratedError';
    }
  }
  const cache = new Map<string, Blob>();
  const key = (bookId: string, chapterIdx: number, chunkIdx: number): string =>
    `${bookId}:${chapterIdx}:${chunkIdx}`;
  return {
    ChunkNotGeneratedError,
    __cache: cache,
    getCachedChunkAudio: vi.fn(async (b: string, c: number, i: number) => cache.get(key(b, c, i)) ?? null),
    resolveChunkAudio: vi.fn(async (b: string, c: number, i: number) => {
      const blob = cache.get(key(b, c, i));
      if (!blob) throw new ChunkNotGeneratedError();
      return { blob, fromCache: true as const };
    }),
    generateAndCache: vi.fn(async (b: string, c: number, i: number) => {
      cache.set(key(b, c, i), new Blob(['x']));
    }),
  };
});

// Word timings and duration measurement are unit-tested on their own; here
// they are controllable stand-ins (no network, no Web Audio in happy-dom).
vi.mock('../src/audio/wordTimings', () => {
  const aligned = new Map<string, unknown>();
  return {
    __aligned: aligned,
    requestWordTimings: vi.fn(),
    cancelPendingWordTimings: vi.fn(),
    waitForWordTimings: vi.fn(async () => undefined),
    getAlignedWordTimings: vi.fn((b: string, c: number, i: number) => aligned.get(`${b}:${c}:${i}`) ?? null),
  };
});
vi.mock('../src/audio/duration', () => ({ measureAudioDurationMs: vi.fn(async () => null) }));

const { useNarration, getPlaybackClock } = await import('../src/state/narration');
const wordTimingsModule = await import('../src/audio/wordTimings');
const alignedTimings = (wordTimingsModule as unknown as { __aligned: Map<string, unknown> }).__aligned;
const requestTimings = wordTimingsModule.requestWordTimings as ReturnType<typeof vi.fn>;
const waitTimings = wordTimingsModule.waitForWordTimings as ReturnType<typeof vi.fn>;
const { generateAndCache, getCachedChunkAudio, __cache } = await import('../src/audio/audioStore');
const { generationQueue } = await import('../src/audio/generationQueue');
const { PingPongPlayer } = await import('../src/audio/player');

const cache = __cache as Map<string, Blob>;
const generate = generateAndCache as ReturnType<typeof vi.fn>;
const getCached = getCachedChunkAudio as ReturnType<typeof vi.fn>;
const queue = generationQueue as ReturnType<typeof vi.fn> & {
  isQueued(b: string, c: number, i: number): boolean;
  __settle(b: string, c: number, i: number): void;
};

const chunks = [
  { chunkIdx: 0, charStart: 0, charEnd: 100, text: 'a'.repeat(100) },
  { chunkIdx: 1, charStart: 100, charEnd: 200, text: 'b'.repeat(100) },
  { chunkIdx: 2, charStart: 200, charEnd: 300, text: 'c'.repeat(100) },
];

beforeAll(() => {
  // happy-dom's media elements are stubs; narration only needs the calls not
  // to throw.
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockReturnValue(undefined);
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:test', writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: () => undefined, writable: true });
  }
});

beforeEach(() => {
  cache.clear();
  cache.set('b:0:0', new Blob(['chunk0']));
  generate.mockReset();
  // Default: generating seeds the local cache, like the real audioStore.
  generate.mockImplementation(async (b: string, c: number, i: number) => {
    cache.set(`${b}:${c}:${i}`, new Blob(['x']));
  });
  queue.cancelAll();
  alignedTimings.clear();
  requestTimings.mockClear();
  useNarration.getState().stop();
});

afterEach(() => {
  // start() arms progress/player intervals for the session; an active
  // session keeps the worker's event loop alive and the run never finishes.
  useNarration.getState().stop();
  queue.cancelAll();
});

/** Settle the "generation" of one chunk the way the queue would. */
async function settleChunk(bookId: string, chapterIdx: number, chunkIdx: number): Promise<void> {
  await generate(bookId, chapterIdx, chunkIdx);
  queue.__settle(bookId, chapterIdx, chunkIdx);
}

describe('prefetch window (§9.2)', () => {
  const five = [0, 1, 2, 3, 4].map((i) => ({
    chunkIdx: i,
    charStart: i * 100,
    charEnd: i * 100 + 100,
    text: String.fromCharCode(97 + i).repeat(100),
  }));

  it('enqueues every missing chunk in the window, not just the first, and keeps the player queue contiguous', async () => {
    cache.set('b:0:2', new Blob(['chunk2'])); // 0 and 2 have audio; 1, 3, 4 do not
    const extend = vi.spyOn(PingPongPlayer.prototype, 'extendQueue');
    try {
      await useNarration.getState().start('b', 0, 'Chapter 1', five, 0);
      await vi.waitFor(() => expect(queue.isQueued('b', 0, 4)).toBe(true));
      expect(queue.isQueued('b', 0, 1)).toBe(true);
      expect(queue.isQueued('b', 0, 3)).toBe(true);
      expect(queue.isQueued('b', 0, 2)).toBe(false); // has audio: nothing to generate…
      // …and its word timings are requested now, well before the playhead arrives.
      expect(requestTimings.mock.calls.some(([targets]) => targets[0].chunk.chunkIdx === 2)).toBe(true);
      // Chunk 2 must not join the player queue across the gap at chunk 1.
      expect(extend.mock.calls.flatMap(([items]) => items.map((t) => t.chunkIdx))).not.toContain(2);

      // Once chunk 1 lands, the queue continues 1 → 2 in order.
      await settleChunk('b', 0, 1);
      await vi.waitFor(() =>
        expect(extend.mock.calls.flatMap(([items]) => items.map((t) => t.chunkIdx))).toEqual([1, 2]),
      );
    } finally {
      extend.mockRestore();
    }
  });
});

describe('word timings at a chunk change', () => {
  it("asks for the new playhead chunk's timings ahead of everything else", async () => {
    cache.set('b:0:1', new Blob(['chunk1!'])); // 7 bytes
    const on = vi.spyOn(PingPongPlayer.prototype, 'on');
    try {
      await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 0);
      await vi.waitFor(() =>
        expect(requestTimings.mock.calls.some(([targets]) => targets[0].chunk.chunkIdx === 1)).toBe(true),
      );
      requestTimings.mockClear();

      const emit = on.mock.calls.at(-1)![0];
      emit({ type: 'chunkChange', chunkIdx: 1 });
      expect(requestTimings).toHaveBeenCalledWith(
        [expect.objectContaining({ chunk: expect.objectContaining({ chunkIdx: 1 }), audioBytes: 7 })],
        { front: true },
      );
    } finally {
      on.mockRestore();
    }
  });
});

describe('narration seek', () => {
  it('plays a cross-chunk seek once the tapped chunk finishes generating', async () => {
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 0);
    expect(useNarration.getState().chunkIdx).toBe(0);
    expect(queue.isQueued('b', 0, 1)).toBe(true); // prefetch enqueued for the gap

    // Tapping the ungenerated chunk: spinner goes up, nothing plays yet.
    useNarration.getState().seekToChunkPosition(1, 1_000);
    await vi.waitFor(() => expect(useNarration.getState().waiting).toBe(true));
    expect(useNarration.getState().playing).toBe(false);

    // Generation lands and the queue emits…
    await settleChunk('b', 0, 1);

    // …and the tapped chunk plays — the wait used to bail here and leave the
    // spinner stuck with nothing playing.
    await vi.waitFor(() => {
      const s = useNarration.getState();
      expect(s.chunkIdx).toBe(1);
      expect(s.waiting).toBe(false);
      expect(s.playing).toBe(true);
      expect(s.positionMs).toBe(1_000);
    });
  });

  it('a newer seek supersedes an in-flight wait', async () => {
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 0);
    useNarration.getState().seekToChunkPosition(1, 1_000);
    await vi.waitFor(() => expect(useNarration.getState().waiting).toBe(true));

    // The user taps back into the current chunk while the wait is pending —
    // it must re-route through playChunk (the stale same-chunk branch would
    // seek the old element and later lose the playhead to the wait).
    useNarration.getState().seekToChunkPosition(0, 2_000);
    await vi.waitFor(() => {
      const s = useNarration.getState();
      expect(s.chunkIdx).toBe(0);
      expect(s.playing).toBe(true);
      expect(s.waiting).toBe(false);
    });

    // The pending generation settles — the stale wait must not hijack
    // playback back to chunk 1.
    await settleChunk('b', 0, 1);
    await new Promise((r) => setTimeout(r, 25));

    const s = useNarration.getState();
    expect(s.chunkIdx).toBe(0);
    expect(s.waiting).toBe(false);
    expect(s.playing).toBe(true);
  });
});

describe('narration queue integrity', () => {
  /** Rebuild the player's queue from recorded loadQueue/extendQueue calls. */
  function trackPlayerQueue(): () => number[] {
    const calls: Array<{ kind: 'load' | 'extend'; idxs: number[] }> = [];
    const realLoad = PingPongPlayer.prototype.loadQueue;
    const realExtend = PingPongPlayer.prototype.extendQueue;
    vi.spyOn(PingPongPlayer.prototype, 'loadQueue').mockImplementation(function (
      this: PingPongPlayer,
      tracks,
      startIndex,
    ) {
      calls.push({ kind: 'load', idxs: tracks.map((t) => t.chunkIdx) });
      return realLoad.call(this, tracks, startIndex);
    });
    vi.spyOn(PingPongPlayer.prototype, 'extendQueue').mockImplementation(function (
      this: PingPongPlayer,
      tracks,
    ) {
      calls.push({ kind: 'extend', idxs: tracks.map((t) => t.chunkIdx) });
      return realExtend.call(this, tracks);
    });
    return () => {
      const lastLoad = calls.map((c) => c.kind).lastIndexOf('load');
      if (lastLoad === -1) return [];
      const base = calls[lastLoad]!.idxs;
      const seen = new Set(base);
      const queue = [...base];
      for (const c of calls.slice(lastLoad + 1)) {
        for (const idx of c.idxs) {
          if (!seen.has(idx)) {
            seen.add(idx);
            queue.push(idx);
          }
        }
      }
      return queue;
    };
  }

  it('re-queues already-resolved chunks after a seek — the queue must stay contiguous', async () => {
    // Eight cached chunks: the first pass prefetches five ahead, so after any
    // seek the refreshed queue runs into already-resolved territory.
    const many = Array.from({ length: 8 }, (_, i) => ({
      chunkIdx: i,
      charStart: i * 100,
      charEnd: (i + 1) * 100,
      text: String.fromCharCode(97 + i).repeat(100),
    }));
    for (const c of many) cache.set(`b:0:${c.chunkIdx}`, new Blob(['x']));

    const queueOf = trackPlayerQueue();
    await useNarration.getState().start('b', 0, 'Chapter 1', many, 0);
    // Let the initial prefetch settle fully, like a real session (IndexedDB
    // reads are ms-scale, so in production the seek below always runs against
    // a completed prefetch — instant mocked reads would otherwise race it).
    await new Promise((r) => setTimeout(r, 25));

    // A seek back into prefetched territory (skip button, ⏮, tap): every
    // playChunk resets the player's queue to one track. refreshAhead used to
    // skip the still-cached chunks instead of re-queueing them, opening a
    // hole — the next chunk boundary then leapt ahead past several chunks.
    useNarration.getState().seekToChunk(1);
    await vi.waitFor(() => {
      // AHEAD_CHUNKS=5 from position 1: [1] + re-queued 2..6, contiguous.
      // (The old bug produced [1, 6] — chunks 2..5 skipped as "already
      // resolved", so the next boundary leapt past four chunks.)
      expect(queueOf()).toEqual([1, 2, 3, 4, 5, 6]);
    });
  });

  it('a superseded cached-path playChunk does not hijack a new session', async () => {
    cache.set('b:0:1', new Blob(['c1']));
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 0);

    // Park chunk 1's cache read mid-flight.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    getCached.mockImplementationOnce(() => gate.then(() => cache.get('b:0:1') ?? null));
    useNarration.getState().seekToChunk(1);
    await new Promise((r) => setTimeout(r, 10)); // let it reach the gated await

    // Restart the session while the stale playChunk is parked.
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 0);
    expect(useNarration.getState().chunkIdx).toBe(0);

    release();
    await new Promise((r) => setTimeout(r, 25));

    // The stale request must not re-point the NEW session's player at chunk 1.
    expect(useNarration.getState().chunkIdx).toBe(0);
  });
});

describe('narration offset seeks (§9.4 tap-to-play)', () => {
  /** Word timings for chunk 1 (chapter offsets 100–200): word at offset 150 starts at 3000ms. */
  function timeChunk1(): void {
    alignedTimings.set('b:0:1', {
      words: [
        { start: 0, end: 5, startMs: 200, endMs: 600, timed: true },
        { start: 50, end: 55, startMs: 3000, endMs: 3400, timed: true },
      ],
      matched: 2,
      matchRatio: 1,
    });
  }

  it('starts at the tapped sentence from word timings, with a small lead', async () => {
    cache.set('b:0:1', new Blob(['c1']));
    timeChunk1();
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 1, { offset: 150 });
    expect(useNarration.getState().chunkIdx).toBe(1);
    expect(useNarration.getState().positionMs).toBe(2900);
  });

  it('waits briefly for saved timings so a cold tap lands on the exact word', async () => {
    cache.set('b:0:1', new Blob(['c1']));
    // The timings are on the device but not yet in memory: they land while
    // narration waits for them.
    waitTimings.mockImplementationOnce(async () => timeChunk1());
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 1, { offset: 152 });
    expect(waitTimings).toHaveBeenCalledWith('b', 0, 1, expect.any(Number));
    expect(useNarration.getState().positionMs).toBe(2900); // the word at 150–155, with the lead
  });

  it("keeps the highlight on the tapped word through the seek's lead-in", async () => {
    cache.set('b:0:1', new Blob(['c1']));
    timeChunk1();
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 1, { offset: 150 });
    // The audio starts 100ms early (2900ms); the highlight clock reads the word's own start.
    expect(getPlaybackClock()!.positionMs).toBe(3000);

    // Any other seek lets go of it.
    useNarration.getState().seekToChunkPosition(1, 1_000);
    expect(getPlaybackClock()!.positionMs).toBe(1000);
  });

  it('uses the measured duration when the chunk has no timings yet', async () => {
    const measured = chunks.map((c) => ({ ...c, durationMs: 10_000 }));
    await useNarration.getState().start('b', 0, 'Chapter 1', measured, 0, { offset: 50 });
    expect(useNarration.getState().positionMs).toBe(5000);
  });

  it('defers to a fraction seek when neither timings nor duration are known', async () => {
    const seekFraction = vi.spyOn(PingPongPlayer.prototype, 'seekFraction');
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 0, { offset: 25 });
    expect(seekFraction).toHaveBeenCalledWith(0.25);
    seekFraction.mockRestore();
  });

  it('seeks within the playing chunk without reloading it', async () => {
    cache.set('b:0:1', new Blob(['c1']));
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 1);
    timeChunk1();
    // An earlier test's spy may still be installed (spyOn returns it); only
    // calls from here on matter.
    const loadQueue = vi.spyOn(PingPongPlayer.prototype, 'loadQueue');
    loadQueue.mockClear();
    useNarration.getState().seekToChunkOffset(1, 150);
    expect(loadQueue).not.toHaveBeenCalled();
    expect(useNarration.getState().positionMs).toBe(2900);
    loadQueue.mockRestore();
  });

  it('a numeric start position still resumes at that ms', async () => {
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 0, 7_000);
    expect(useNarration.getState().positionMs).toBe(7000);
  });

  it('asks for word timings for the playhead chunk first', async () => {
    await useNarration.getState().start('b', 0, 'Chapter 1', chunks, 0);
    const [targets, opts] = requestTimings.mock.calls[0]!;
    expect(opts).toEqual({ front: true });
    expect(targets[0]).toMatchObject({ bookId: 'b', chapterIdx: 0, chunk: { chunkIdx: 0 } });
    expect(targets[0].audioBytes).toBe('chunk0'.length);
  });
});
