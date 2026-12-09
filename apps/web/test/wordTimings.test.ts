/**
 * Word timings store (§9.4 word level): server fetch, local cache, alignment,
 * and the quota/unconfigured behaviour that keeps it from hammering the API.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChunkWordTimings } from '@readerfriend/shared';
import { db } from '../src/db/dexie';
import {
  getAlignedWordTimings,
  requestWordTimings,
  resetWordTimingsForTests,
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

let mock: FetchMock;

beforeEach(() => {
  resetWordTimingsForTests();
  mock = installFetchMock();
});

afterEach(() => {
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

    requestWordTimings([target()]);
    await new Promise((r) => setTimeout(r, 20));
    expect(mock.requests).toHaveLength(1);
  });
});
