/**
 * Speed reading holds playback for word timings (§9.5), end to end below the
 * UI: the real narration store, word-timings store and ping-pong player
 * (happy-dom audio stubs), with the timings endpoint answering when a test
 * lets it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from './fetch-mock';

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

// Capture the player's audio elements so a test can end a chunk.
const audios: HTMLAudioElement[] = [];
const RealAudio = globalThis.Audio;
(globalThis as unknown as { Audio: unknown }).Audio = function () {
  const el = new RealAudio();
  audios.push(el);
  return el;
};

const { useNarration, getPlaybackClock } = await import('../src/state/narration');
const { getAlignedWordTimings, resetWordTimingsForTests } = await import('../src/audio/wordTimings');
const { __cache } = (await import('../src/audio/audioStore')) as unknown as { __cache: Map<string, Blob> };

const T0 = 'Alpha bravo charlie. Delta echo.';
const T1 = 'Foxtrot golf hotel. India juliet.';
const chunks = [
  { chunkIdx: 0, charStart: 0, charEnd: T0.length, text: T0 },
  { chunkIdx: 1, charStart: T0.length, charEnd: T0.length + T1.length, text: T1 },
];
const AUDIO = [new Blob(['chunk-zero']), new Blob(['chunk-one!!'])]; // 10 and 11 bytes
const timingsBody = (text: string, audioBytes: number) => ({
  timings: {
    v: 1,
    model: 'm',
    audioBytes,
    words: text.split(' ').map((w, i) => [w, i * 400, i * 400 + 300]),
    createdAt: 1,
  },
});
const ok = (chunkIdx: number) => jsonResponse(200, timingsBody(chunkIdx === 0 ? T0 : T1, AUDIO[chunkIdx]!.size));

/** A promise a test resolves by hand. */
function gate(): { wait: Promise<void>; open(): void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

/** How the timings endpoint answers, per chunk. */
let answer: (chunkIdx: number) => Response | Promise<Response> = ok;
const realFetch = globalThis.fetch;
const n = () => useNarration.getState();

beforeAll(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockReturnValue(undefined);
  if (typeof URL.createObjectURL !== 'function') {
    let i = 0;
    Object.defineProperty(URL, 'createObjectURL', { value: () => `blob:test-${i++}`, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: () => undefined, writable: true });
  }
});

beforeEach(() => {
  resetWordTimingsForTests();
  answer = ok;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const m = /\/chunks\/(\d+)\/timings/.exec(String(input));
    return m ? answer(Number(m[1])) : jsonResponse(200);
  }) as typeof fetch;
});

afterEach(() => {
  n().stop();
  n().setRequireWordTimings(false);
  globalThis.fetch = realFetch;
  resetWordTimingsForTests();
});

async function start(bookId: string, speedReading = true): Promise<void> {
  __cache.set(`${bookId}:0:0`, AUDIO[0]!);
  __cache.set(`${bookId}:0:1`, AUDIO[1]!);
  n().setRequireWordTimings(speedReading);
  await n().start(bookId, 0, 'Chapter', chunks, 0);
}

describe('speed reading holds playback for word timings', () => {
  it('holds the first chunk until its timings arrive, then plays', async () => {
    const g = gate();
    answer = async (i) => {
      if (i === 0) await g.wait;
      return ok(i);
    };
    await start('h1');
    await vi.waitFor(() => expect(n().syncing).toBe(true));
    expect(n().playing).toBe(false);

    g.open();
    await vi.waitFor(() => expect(n().playing).toBe(true));
    expect(n().syncing).toBe(false);
  });

  it("holds at the chunk boundary when the next chunk's words are not in yet", async () => {
    const g = gate();
    answer = async (i) => {
      if (i === 1) await g.wait;
      return ok(i);
    };
    await start('h2');
    await vi.waitFor(() => expect(n().playing).toBe(true));
    expect(n().chunkIdx).toBe(0);

    audios.at(-2)!.dispatchEvent(new Event('ended')); // the active element finishes chunk 0
    await vi.waitFor(() => expect(n().syncing).toBe(true));
    expect(n().chunkIdx).toBe(1);
    expect(n().playing).toBe(false);

    g.open();
    await vi.waitFor(() => expect(n().playing).toBe(true));
    expect(n().syncing).toBe(false);
    expect(getPlaybackClock()?.chunkIdx).toBe(1);
  });

  it('plays once the timings turn out to be unavailable', async () => {
    answer = () => jsonResponse(404, { error: { code: 'not_found', message: 'no chunk' } });
    await start('h3');
    await vi.waitFor(() => expect(n().playing).toBe(true));
    expect(n().syncing).toBe(false);
  });

  it('plays without words when play is pressed during a hold; the late timings change nothing', async () => {
    const g = gate();
    answer = async (i) => {
      if (i === 0) await g.wait;
      return ok(i);
    };
    await start('h4');
    await vi.waitFor(() => expect(n().syncing).toBe(true));

    n().play();
    expect(n().playing).toBe(true);
    expect(n().syncing).toBe(false);

    g.open();
    await vi.waitFor(() => expect(getAlignedWordTimings('h4', 0, 0)).not.toBeNull());
    expect(n().playing).toBe(true);
    expect(n().syncing).toBe(false);
  });

  it('does not resume by itself when paused during a hold', async () => {
    const g = gate();
    answer = async (i) => {
      if (i === 0) await g.wait;
      return ok(i);
    };
    await start('h5');
    await vi.waitFor(() => expect(n().syncing).toBe(true));

    n().pause();
    expect(n().syncing).toBe(false);
    g.open();
    await vi.waitFor(() => expect(getAlignedWordTimings('h5', 0, 0)).not.toBeNull());
    expect(n().playing).toBe(false);
  });

  it('carries on playing when speed reading closes during a hold', async () => {
    const g = gate();
    answer = async (i) => {
      if (i === 0) await g.wait;
      return ok(i);
    };
    await start('h6');
    await vi.waitFor(() => expect(n().syncing).toBe(true));

    n().setRequireWordTimings(false);
    expect(n().playing).toBe(true);
    expect(n().syncing).toBe(false);

    // Let the request finish inside the test rather than after its cleanup.
    g.open();
    await vi.waitFor(() => expect(getAlignedWordTimings('h6', 0, 0)).not.toBeNull());
    expect(n().playing).toBe(true);
  });

  it('holds mid-chunk when speed reading opens on a chunk without words', async () => {
    const g = gate();
    answer = async (i) => {
      if (i === 0) await g.wait;
      return ok(i);
    };
    await start('h7', false);
    await vi.waitFor(() => expect(n().playing).toBe(true));

    n().setRequireWordTimings(true);
    expect(n().syncing).toBe(true);
    expect(n().playing).toBe(false);

    g.open();
    await vi.waitFor(() => expect(n().playing).toBe(true));
  });

  it('lets a newer request supersede a hold', async () => {
    const g = gate();
    answer = async (i) => {
      if (i === 0) await g.wait;
      return ok(i);
    };
    await start('h8');
    await vi.waitFor(() => expect(n().syncing).toBe(true));

    n().nextChunk();
    await vi.waitFor(() => expect(n().playing).toBe(true));
    expect(n().chunkIdx).toBe(1);

    g.open();
    await vi.waitFor(() => expect(getAlignedWordTimings('h8', 0, 0)).not.toBeNull());
    expect(n().chunkIdx).toBe(1);
    expect(n().playing).toBe(true);
    expect(n().syncing).toBe(false);
  });
});

describe('jumping to a word while paused (speed reading, §9.5)', () => {
  it('stays paused when the word is in another chunk and autoplay is off', async () => {
    await start('j1', false);
    await vi.waitFor(() => expect(n().playing).toBe(true));
    n().pause();

    n().seekToChunkOffset(1, chunks[1]!.charStart + 8, { autoplay: false });
    await vi.waitFor(() => expect(n().chunkIdx).toBe(1));
    expect(n().playing).toBe(false);
    expect(getPlaybackClock()?.chunkIdx).toBe(1);
  });

  it('still starts playing by default, as reader taps do', async () => {
    await start('j2', false);
    await vi.waitFor(() => expect(n().playing).toBe(true));
    n().pause();

    n().seekToChunkOffset(1, chunks[1]!.charStart + 8);
    await vi.waitFor(() => expect(n().chunkIdx).toBe(1));
    await vi.waitFor(() => expect(n().playing).toBe(true));
  });
});
