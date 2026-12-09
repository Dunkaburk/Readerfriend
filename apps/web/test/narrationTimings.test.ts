/**
 * Word timings across a chunk boundary, end to end below the reader: the real
 * narration store, word-timings store and ping-pong player (happy-dom audio
 * stubs). The next chunk's timings arrive while the current one plays; once
 * it ends, the reader's per-frame read (playback clock → aligned timings →
 * live highlight target) must see the new chunk's words straight away.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { installFetchMock, jsonResponse, restoreFetch } from './fetch-mock';

vi.mock('../src/audio/generationQueue', () => {
  const listeners = new Set<(s: unknown) => void>();
  return {
    generationQueue: {
      prioritize: () => undefined,
      isQueued: () => false,
      enqueue: () => undefined,
      subscribe: (cb: (s: unknown) => void) => {
        listeners.add(cb);
        cb({});
        return () => listeners.delete(cb);
      },
      cancelAll: () => undefined,
      cancelBulk: () => undefined,
    },
  };
});
vi.mock('../src/audio/audioStore', () => {
  class ChunkNotGeneratedError extends Error {}
  const cache = new Map<string, Blob>();
  return {
    ChunkNotGeneratedError,
    __cache: cache,
    getCachedChunkAudio: vi.fn(async (b: string, c: number, i: number) => cache.get(`${b}:${c}:${i}`) ?? null),
    resolveChunkAudio: vi.fn(async (b: string, c: number, i: number) => {
      const blob = cache.get(`${b}:${c}:${i}`);
      if (!blob) throw new ChunkNotGeneratedError();
      return { blob, fromCache: true as const };
    }),
    generateAndCache: vi.fn(async () => undefined),
  };
});
vi.mock('../src/audio/duration', () => ({ measureAudioDurationMs: vi.fn(async () => null) }));

// Capture the player's audio elements so the test can end a chunk.
const audios: HTMLAudioElement[] = [];
const RealAudio = globalThis.Audio;
(globalThis as unknown as { Audio: unknown }).Audio = function () {
  const el = new RealAudio();
  audios.push(el);
  return el;
};

const { useNarration, getPlaybackClock } = await import('../src/state/narration');
const { getAlignedWordTimings, resetWordTimingsForTests } = await import('../src/audio/wordTimings');
const { liveHighlightAt } = await import('../src/reader/sentences');
const { __cache } = (await import('../src/audio/audioStore')) as unknown as { __cache: Map<string, Blob> };

const T0 = 'Alpha bravo charlie. Delta echo.';
const T1 = 'Foxtrot golf hotel. India juliet.';
const chunks = [
  { chunkIdx: 0, charStart: 0, charEnd: T0.length, text: T0 },
  { chunkIdx: 1, charStart: T0.length, charEnd: T0.length + T1.length, text: T1 },
];
const wordsOf = (text: string) =>
  text.split(' ').map((w, i) => [w, i * 400, i * 400 + 300] as [string, number, number]);
const timingsBody = (text: string, audioBytes: number) => ({
  timings: { v: 1, model: 'm', audioBytes, words: wordsOf(text), createdAt: 1 },
});

/** What the reader's animation-frame loop computes right now. */
function frame() {
  const clock = getPlaybackClock();
  if (!clock) return null;
  const chunk = chunks.find((c) => c.chunkIdx === clock.chunkIdx)!;
  const timings = getAlignedWordTimings('b', 0, chunk.chunkIdx);
  return {
    chunkIdx: clock.chunkIdx,
    hasTimings: timings !== null,
    word: liveHighlightAt(chunk, clock.positionMs, clock.durationMs, timings?.words ?? null).word,
  };
}

beforeAll(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockReturnValue(undefined);
  if (typeof URL.createObjectURL !== 'function') {
    let n = 0;
    Object.defineProperty(URL, 'createObjectURL', { value: () => `blob:test-${n++}`, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: () => undefined, writable: true });
  }
});

afterEach(() => {
  useNarration.getState().stop();
  restoreFetch();
  resetWordTimingsForTests();
});

describe('word timings across a chunk boundary', () => {
  it("shows the next chunk's words from the first frame after the boundary", async () => {
    resetWordTimingsForTests();
    const mock = installFetchMock();
    __cache.set('b:0:0', new Blob(['chunk-zero'])); // 10 bytes
    __cache.set('b:0:1', new Blob(['chunk-one!!'])); // 11 bytes
    let releaseNext: () => void = () => undefined;
    const nextArrives = new Promise<void>((r) => (releaseNext = r));
    mock.queue.push(() => jsonResponse(200, timingsBody(T0, 10)));
    mock.queue.push(async () => {
      await nextArrives; // chunk 1's timings land mid chunk 0
      return jsonResponse(200, timingsBody(T1, 11));
    });

    await useNarration.getState().start('b', 0, 'Chapter', chunks, 0);
    await vi.waitFor(() => expect(frame()?.hasTimings).toBe(true));
    expect(frame()).toEqual({ chunkIdx: 0, hasTimings: true, word: { start: 0, end: 5 } });

    releaseNext();
    await vi.waitFor(() => expect(getAlignedWordTimings('b', 0, 1)).not.toBeNull());

    const active = audios.find((a) => a.src.startsWith('blob:'))!;
    active.dispatchEvent(new Event('ended'));
    await vi.waitFor(() => expect(useNarration.getState().chunkIdx).toBe(1));
    expect(frame()).toEqual({ chunkIdx: 1, hasTimings: true, word: { start: T0.length, end: T0.length + 7 } });
  });
});
