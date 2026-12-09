/**
 * Word timings store (§9.4 word level): server fetch, local cache, alignment,
 * the quota/unconfigured behaviour that keeps it from hammering the API, fast
 * retries for the playing chunk, and the status the player reports.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChunkWordTimings } from '@readerfriend/shared';
import { db } from '../src/db/dexie';
import {
  getAlignedWordTimings,
  getWordTimingsStatus,
  requestWordTimings,
  resetWordTimingsForTests,
  subscribeWordTimings,
  waitForWordTimings,
} from '../src/audio/wordTimings';
import { installFetchMock, jsonResponse, restoreFetch, type FetchMock } from './fetch-mock';

const TEXT = 'Hello brave new world.';

function timings(overrides: Partial<ChunkWordTimings> = {}): ChunkWordTimings {
  return {
    v: 1,
    model: '@cf/openai/whisper',
    audioBytes: 100,
    words: [
      ['Hello', 0, 300],
      ['brave', 350, 700],
      ['new', 750, 900],
      ['world.', 950, 1300],
    ],
    createdAt: 1,
    ...overrides,
  };
}

function target(chunkIdx = 0, text = TEXT) {
  return { bookId: 'b', chapterIdx: 0, chunk: { chunkIdx, text }, audioBytes: 100 };
}

const recognitionFailed = () => jsonResponse(502, { error: 'Speech recognition failed', code: 'stt_failed' });

/** Let IndexedDB (fake-indexeddb runs on setImmediate, which stays real) and fetch settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise<void>((r) => setImmediate(r));
}

/** Fake only timers and the clock: the retry schedule, not the database. */
function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
}

let mock: FetchMock;

beforeEach(() => {
  resetWordTimingsForTests();
  mock = installFetchMock();
});

afterEach(() => {
  vi.useRealTimers();
  resetWordTimingsForTests();
  restoreFetch();
});

describe('word timings store', () => {
  it('fetches timings, caches them locally, and aligns them to the text', async () => {
    mock.queue.push(() => jsonResponse(200, { timings: timings() }));
    requestWordTimings([target()]);

    await vi.waitFor(() => expect(getAlignedWordTimings('b', 0, 0)).not.toBeNull());
    const aligned = getAlignedWordTimings('b', 0, 0)!;
    expect(aligned.words.map((w) => TEXT.slice(w.start, w.end))).toEqual(['Hello', 'brave', 'new', 'world']);
    expect(aligned.words.map((w) => w.startMs)).toEqual([0, 350, 750, 950]);

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]!.method).toBe('POST');
    expect(mock.requests[0]!.url).toMatch(/\/api\/books\/b\/chapters\/0\/chunks\/0\/timings$/);
    expect(await db.wordTimings.get(['b', 0, 0])).toBeDefined();
  });

  it('serves a later session from the local cache without the network', async () => {
    await db.wordTimings.put({ bookId: 'b', chapterIdx: 0, chunkIdx: 0, timings: timings() });
    requestWordTimings([target()]);
    await vi.waitFor(() => expect(getAlignedWordTimings('b', 0, 0)).not.toBeNull());
    expect(mock.requests).toHaveLength(0);
  });

  it('refetches when the cached timings are for different audio', async () => {
    await db.wordTimings.put({ bookId: 'b', chapterIdx: 0, chunkIdx: 0, timings: timings({ audioBytes: 55 }) });
    mock.queue.push(() => jsonResponse(200, { timings: timings() }));
    requestWordTimings([target()]);
    await vi.waitFor(() => expect(getAlignedWordTimings('b', 0, 0)).not.toBeNull());
    expect(mock.requests).toHaveLength(1);
  });

  it('pauses while the daily allowance is used up, then resumes', async () => {
    mock.queue.push(
      () =>
        new Response(JSON.stringify({ error: 'used up', code: 'stt_quota' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '0.3' },
        }),
    );
    requestWordTimings([target(0)]);
    await vi.waitFor(() => expect(mock.requests).toHaveLength(1));

    // During the pause, new requests wait instead of hitting the server.
    requestWordTimings([target(1)]);
    await new Promise((r) => setTimeout(r, 100));
    expect(mock.requests).toHaveLength(1);

    mock.queue.push(() => jsonResponse(200, { timings: timings() }));
    mock.queue.push(() => jsonResponse(200, { timings: timings() }));
    await vi.waitFor(() => {
      expect(getAlignedWordTimings('b', 0, 0)).not.toBeNull();
      expect(getAlignedWordTimings('b', 0, 1)).not.toBeNull();
    });
    expect(mock.requests).toHaveLength(3);
  });

  it('stops asking once the server says word timing is not configured', async () => {
    mock.queue.push(() => jsonResponse(503, { error: 'not configured', code: 'stt_unconfigured' }));
    requestWordTimings([target(0)]);
    await vi.waitFor(() => expect(mock.requests).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));

    requestWordTimings([target(1)]);
    await new Promise((r) => setTimeout(r, 50));
    expect(mock.requests).toHaveLength(1);
    expect(getAlignedWordTimings('b', 0, 1)).toBeNull();
  });

  it('does not trust timings that barely match the text, and does not refetch them', async () => {
    mock.queue.push(() =>
      jsonResponse(200, {
        timings: timings({ words: [['Completely', 0, 300], ['unrelated', 350, 700], ['speech', 750, 900], ['here', 950, 1300]] }),
      }),
    );
    requestWordTimings([target()]);
    await vi.waitFor(() => expect(mock.requests).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(getAlignedWordTimings('b', 0, 0)).toBeNull();
    expect(getWordTimingsStatus('b', 0, 0)).toBe('unavailable');

    requestWordTimings([target()]);
    await new Promise((r) => setTimeout(r, 20));
    expect(mock.requests).toHaveLength(1);
  });

  it('reports a chunk as pending until its timings arrive, and tells subscribers', async () => {
    let notified = 0;
    subscribeWordTimings(() => notified++);
    // Not asked about yet: its audio is still resolving.
    expect(getWordTimingsStatus('b', 0, 0)).toBe('pending');

    mock.queue.push(() => jsonResponse(200, { timings: timings() }));
    requestWordTimings([target()]);
    expect(getWordTimingsStatus('b', 0, 0)).toBe('pending');
    await vi.waitFor(() => expect(getWordTimingsStatus('b', 0, 0)).toBe('ready'));
    expect(notified).toBeGreaterThan(0);
  });

  it('waits for timings until they settle, or until the timeout', async () => {
    await db.wordTimings.put({ bookId: 'b', chapterIdx: 0, chunkIdx: 0, timings: timings() });
    requestWordTimings([target(0)], { front: true });
    await waitForWordTimings('b', 0, 0, 5_000);
    expect(getWordTimingsStatus('b', 0, 0)).toBe('ready');

    // Never requested, so never settles: the timeout ends the wait.
    const started = Date.now();
    await waitForWordTimings('b', 0, 9, 50);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(getWordTimingsStatus('b', 0, 9)).toBe('pending');
  });

  it('retries the playing chunk after 3, 6 and 12 seconds, gives up, and asks again when requested', async () => {
    useFakeClock();
    mock.queue.push(recognitionFailed, recognitionFailed, recognitionFailed, recognitionFailed);
    requestWordTimings([target()], { front: true });
    await flush();
    expect(mock.requests).toHaveLength(1);

    // Retries 3 s, then 6 s and 12 s after each failure: at 3, 9 and 21 s.
    let elapsed = 0;
    const advanceTo = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms - elapsed);
      elapsed = ms;
      await flush();
    };
    for (const [atMs, total] of [
      [3_000, 2],
      [9_000, 3],
      [21_000, 4],
    ] as const) {
      await advanceTo(atMs - 200);
      expect(mock.requests).toHaveLength(total - 1);
      await advanceTo(atMs + 200);
      expect(mock.requests).toHaveLength(total);
    }
    expect(getWordTimingsStatus('b', 0, 0)).toBe('unavailable');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await flush();
    expect(mock.requests).toHaveLength(4);

    // The chunk starts playing again (or a seek lands on it): asked again.
    mock.queue.push(() => jsonResponse(200, { timings: timings() }));
    requestWordTimings([target()], { front: true });
    await flush();
    expect(mock.requests).toHaveLength(5);
    expect(getWordTimingsStatus('b', 0, 0)).toBe('ready');
  });

  it('starts the playing chunk at once even while prefetch requests fill every slot', async () => {
    const hold: Array<() => void> = [];
    const slow = () =>
      new Promise<Response>((resolve) => hold.push(() => resolve(jsonResponse(200, { timings: timings() }))));
    mock.queue.push(slow, slow);
    requestWordTimings([target(1), target(2)]);
    await vi.waitFor(() => expect(mock.requests).toHaveLength(2));

    mock.queue.push(() => jsonResponse(200, { timings: timings() }));
    requestWordTimings([target(0)], { front: true });
    await vi.waitFor(() => expect(getWordTimingsStatus('b', 0, 0)).toBe('ready'));
    expect(mock.requests).toHaveLength(3);

    // A prefetch request still waits for a regular slot.
    mock.queue.push(() => jsonResponse(200, { timings: timings() }));
    requestWordTimings([target(3)]);
    await new Promise((r) => setTimeout(r, 30));
    expect(mock.requests).toHaveLength(3);
    for (const release of hold) release();
    await vi.waitFor(() => expect(getWordTimingsStatus('b', 0, 3)).toBe('ready'));
  });

  it('retries a backed-off prefetch request at once when its chunk starts playing', async () => {
    useFakeClock();
    mock.queue.push(recognitionFailed);
    requestWordTimings([target()]);
    await flush();
    expect(mock.requests).toHaveLength(1);

    // Prefetch work backs off for 15 seconds…
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(mock.requests).toHaveLength(1);

    // …but not once the chunk is the playhead.
    mock.queue.push(() => jsonResponse(200, { timings: timings() }));
    requestWordTimings([target()], { front: true });
    await flush();
    expect(mock.requests).toHaveLength(2);
    expect(getWordTimingsStatus('b', 0, 0)).toBe('ready');
  });
});
