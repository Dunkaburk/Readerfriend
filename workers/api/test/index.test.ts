/**
 * API integration tests. Requests go through SELF (the real worker) against
 * real D1/R2 via Miniflare; OpenRouter is mocked by stubbing globalThis.fetch.
 * The Cloudflare Vitest plugin isolates storage per test FILE, not per test,
 * so a beforeEach hook wipes D1/R2 between tests and each test seeds the
 * data it needs.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import type {
  Book,
  Chunk,
  ChunkListResponse,
  CreateBookRequest,
  LibraryResponse,
  Progress,
} from '@readerfriend/shared';
import { droppedText, median, paceDistance } from '../src/takes';

const TOKEN = 'test-token-0123456789abcdef';
const API = 'https://internal.test';
const authHeaders = { Authorization: `Bearer ${TOKEN}` };
const jsonHeaders = { ...authHeaders, 'Content-Type': 'application/json' };

const BOOK_ID = '11111111-1111-4111-8111-111111111111';

function createBody(overrides: Partial<CreateBookRequest['book']> = {}): CreateBookRequest {
  return {
    book: {
      id: BOOK_ID,
      title: 'Test Book',
      author: 'Ada Author',
      language: 'en',
      sourceFormat: 'epub',
      coverExt: 'png',
      charCount: 42,
      ...overrides,
    },
    chapters: [
      { idx: 0, title: 'Chapter 1', href: 'ch1.xhtml', charCount: 30 },
      { idx: 1, title: 'Chapter 2', href: 'ch2.xhtml', charCount: 12 },
    ],
    chunks: [
      { chapterIdx: 0, chunkIdx: 0, charStart: 0, charEnd: 20, text: 'First chunk of text.' },
      { chapterIdx: 0, chunkIdx: 1, charStart: 20, charEnd: 30, text: 'Second chunk.' },
      { chapterIdx: 1, chunkIdx: 0, charStart: 0, charEnd: 12, text: 'Chapter two text.' },
    ],
  };
}

async function seedBook(overrides: Partial<CreateBookRequest['book']> = {}): Promise<void> {
  const res = await SELF.fetch(`${API}/api/books`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(createBody(overrides)),
  });
  expect(res.status).toBe(201);
}

async function getLibrary(since = 0): Promise<LibraryResponse> {
  const res = await SELF.fetch(`${API}/api/library?since=${since}`, { headers: authHeaders });
  expect(res.status).toBe(200);
  return (await res.json()) as LibraryResponse;
}

/** Poll until `cond` passes (waitUntil tasks run after the response). */
async function until(cond: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// --- outbound fetch mocking -------------------------------------------------
// Tests share an isolate with the tested worker, so stubbing globalThis.fetch
// intercepts the Worker's calls to OpenRouter. Anything else passes through.

let openRouterCalls = 0;
let openRouterHandler: ((req: Request) => Response) | null = null;
/** Workers AI (speech-to-text) calls, with the audio bytes each one carried. */
let aiCalls: Array<{ url: string; auth: string | null; bytes: Uint8Array }> = [];
let aiHandler: (() => Response) | null = null;
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    if (req.url.startsWith('https://api.cloudflare.com/')) {
      return req.arrayBuffer().then((buf) => {
        aiCalls.push({ url: req.url, auth: req.headers.get('Authorization'), bytes: new Uint8Array(buf) });
        return aiHandler ? aiHandler() : new Response('no Workers AI mock for this test', { status: 599 });
      });
    }
    if (req.url.startsWith('https://openrouter.ai/')) {
      openRouterCalls++;
      return Promise.resolve(
        openRouterHandler
          ? openRouterHandler(req)
          : new Response('no OpenRouter mock for this test', { status: 599 }),
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

afterEach(() => {
  openRouterHandler = null;
  openRouterCalls = 0;
  aiHandler = null;
  aiCalls = [];
});

function assertNoOpenRouterCalls(): void {
  expect(openRouterCalls).toBe(0);
}

// --- storage reset ----------------------------------------------------------
// Children first so foreign-key ordering never bites, then R2 under books/.

beforeEach(async () => {
  await Promise.all([
    env.DB.prepare('DELETE FROM chunks').run(),
    env.DB.prepare('DELETE FROM chapters').run(),
    env.DB.prepare('DELETE FROM progress').run(),
    env.DB.prepare('DELETE FROM settings').run(),
    env.DB.prepare('DELETE FROM books').run(),
  ]);
  let cursor: string | undefined;
  for (;;) {
    const listing = await env.BUCKET.list({ prefix: 'books/', cursor });
    await Promise.all(listing.objects.map((o) => env.BUCKET.delete(o.key)));
    if (!listing.truncated) break;
    cursor = listing.cursor;
  }
});

/** Intercept the TTS speech request (the global stub already counts calls). */
function mockSpeech(status: number, body: Uint8Array | string, extra: Record<string, string> = {}): void {
  openRouterHandler = () =>
    new Response(body, {
      status,
      headers: { 'Content-Type': 'audio/mpeg', ...extra },
    });
}

describe('health & auth', () => {
  it('answers health without a token', async () => {
    const res = await SELF.fetch(`${API}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('rejects missing and wrong tokens on real routes', async () => {
    expect((await SELF.fetch(`${API}/api/library`)).status).toBe(401);
    expect(
      (await SELF.fetch(`${API}/api/library`, { headers: { Authorization: 'Bearer nope' } })).status,
    ).toBe(401);
  });
});

describe('POST /api/books', () => {
  it('creates a book with chapters and chunks', async () => {
    const res = await SELF.fetch(`${API}/api/books`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(createBody()),
    });
    expect(res.status).toBe(201);
    const { book } = (await res.json()) as { book: Book };
    expect(book.id).toBe(BOOK_ID);
    expect(book.sourceKey).toBe(`books/${BOOK_ID}/source.epub`);
    expect(book.coverKey).toBe(`books/${BOOK_ID}/cover.png`);
    expect(book.chapterCount).toBe(2);
    expect(book.deletedAt).toBeNull();
  });

  it('is idempotent: a repeat call returns 200 and does not duplicate', async () => {
    await seedBook();
    const second = await SELF.fetch(`${API}/api/books`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(createBody()),
    });
    expect(second.status).toBe(200);
    expect((await getLibrary()).books.length).toBe(1);
  });

  it('rebuilds a partially-created book on repeat call', async () => {
    await seedBook();
    // Simulate an interrupted create: drop a chunk row behind the API's back.
    await env.DB
      .prepare('DELETE FROM chunks WHERE book_id = ? AND chapter_idx = 1 AND chunk_idx = 0')
      .bind(BOOK_ID)
      .run();
    const second = await SELF.fetch(`${API}/api/books`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(createBody()),
    });
    expect(second.status).toBe(201);
    const res = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/1/chunks`, {
      headers: authHeaders,
    });
    const { chunks } = (await res.json()) as ChunkListResponse;
    expect(chunks.length).toBe(1);
  });

  it('validates the body', async () => {
    const res = await SELF.fetch(`${API}/api/books`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ book: { id: 'x' } }),
    });
    expect(res.status).toBe(400);
  });
});

describe('source & cover blobs', () => {
  it('round-trips the source file with its content type', async () => {
    await seedBook();
    const bytes = 'fake-epub-bytes';
    const put = await SELF.fetch(`${API}/api/books/${BOOK_ID}/source`, {
      method: 'PUT',
      headers: { ...authHeaders, 'Content-Type': 'application/epub+zip' },
      body: bytes,
    });
    expect(put.status).toBe(200);
    const { key, bytes: count } = (await put.json()) as { key: string; bytes: number };
    expect(key).toBe(`books/${BOOK_ID}/source.epub`);
    expect(count).toBe(bytes.length);

    const get = await SELF.fetch(`${API}/api/books/${BOOK_ID}/source`, { headers: authHeaders });
    expect(get.status).toBe(200);
    expect(get.headers.get('Content-Type')).toBe('application/epub+zip');
    expect(await get.text()).toBe(bytes);
  });

  it('derives the ext from ?ext= when the content type is unknown', async () => {
    await seedBook({ sourceFormat: 'txt' });
    const put = await SELF.fetch(`${API}/api/books/${BOOK_ID}/source?ext=txt`, {
      method: 'PUT',
      headers: authHeaders,
      body: 'plain text',
    });
    expect(put.status).toBe(200);
    const { key } = (await put.json()) as { key: string };
    expect(key).toBe(`books/${BOOK_ID}/source.txt`);
  });

  it('404s for unknown books', async () => {
    const res = await SELF.fetch(`${API}/api/books/does-not-exist/source`, {
      method: 'PUT',
      headers: { ...authHeaders, 'Content-Type': 'application/epub+zip' },
      body: 'x',
    });
    expect(res.status).toBe(404);
  });

  it('round-trips the cover and 404s when no cover was uploaded', async () => {
    await seedBook();
    const noCover = await SELF.fetch(`${API}/api/books/${BOOK_ID}/cover`, { headers: authHeaders });
    expect(noCover.status).toBe(404);

    const put = await SELF.fetch(`${API}/api/books/${BOOK_ID}/cover`, {
      method: 'PUT',
      headers: { ...authHeaders, 'Content-Type': 'image/png' },
      body: 'fake-png-bytes',
    });
    expect(put.status).toBe(200);
    const { key } = (await put.json()) as { key: string };
    expect(key).toBe(`books/${BOOK_ID}/cover.png`);

    const get = await SELF.fetch(`${API}/api/books/${BOOK_ID}/cover`, { headers: authHeaders });
    expect(get.status).toBe(200);
    expect(get.headers.get('Content-Type')).toBe('image/png');
    expect(await get.text()).toBe('fake-png-bytes');
  });
});

describe('chunks & deletes', () => {
  it('serves the chunk plan for a chapter', async () => {
    await seedBook();
    const res = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks`, {
      headers: authHeaders,
    });
    expect(res.status).toBe(200);
    const { chunks } = (await res.json()) as ChunkListResponse;
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toMatchObject({
      chapterIdx: 0,
      chunkIdx: 0,
      charStart: 0,
      charEnd: 20,
      text: 'First chunk of text.',
      audioKey: null,
    } satisfies Partial<Chunk>);
  });

  it('syncs library changes with a since watermark', async () => {
    await seedBook();
    const full = await getLibrary();
    expect(full.books.length).toBe(1);
    expect(full.serverTime).toBeGreaterThan(0);
    const later = await getLibrary(full.serverTime + 1);
    expect(later.books.length).toBe(0);
  });

  it('propagates soft deletes and purges R2 objects', async () => {
    await seedBook();
    await SELF.fetch(`${API}/api/books/${BOOK_ID}/source`, {
      method: 'PUT',
      headers: { ...authHeaders, 'Content-Type': 'application/epub+zip' },
      body: 'source-bytes',
    });

    const del = await SELF.fetch(`${API}/api/books/${BOOK_ID}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    expect(del.status).toBe(200);

    const library = await getLibrary();
    expect(library.books[0]?.deletedAt).not.toBeNull();

    await until(async () => {
      const listing = await env.BUCKET.list({ prefix: `books/${BOOK_ID}/` });
      return listing.objects.length === 0;
    }, 'R2 purge');

    const get = await SELF.fetch(`${API}/api/books/${BOOK_ID}/source`, { headers: authHeaders });
    expect(get.status).toBe(404);
  });
});

describe('progress & settings', () => {
  it('stores, returns, and upserts reading progress', async () => {
    const put = (chapterIdx: number, charOffset: number): Promise<Response> =>
      SELF.fetch(`${API}/api/progress/${BOOK_ID}`, {
        method: 'PUT',
        headers: jsonHeaders,
        body: JSON.stringify({ chapterIdx, charOffset, chunkIdx: 2, audioPositionMs: 1200 }),
      });
    expect((await put(0, 10)).status).toBe(200);
    expect((await put(0, 99)).status).toBe(200);

    const library = await getLibrary();
    expect(library.progress.length).toBe(1);
    expect(library.progress[0]).toMatchObject({
      bookId: BOOK_ID,
      chapterIdx: 0,
      charOffset: 99,
      chunkIdx: 2,
    } satisfies Partial<Progress>);
  });

  it('defaults and round-trips settings', async () => {
    const initial = (await (
      await SELF.fetch(`${API}/api/settings`, { headers: authHeaders })
    ).json()) as { settings: Record<string, unknown> };
    expect(initial.settings.theme).toBe('light');
    expect(initial.settings.fontSize).toBe(18);

    await SELF.fetch(`${API}/api/settings`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ model: 'test/tts:free', voice: 'narrator', theme: 'dark' }),
    });
    const after = (await (
      await SELF.fetch(`${API}/api/settings`, { headers: authHeaders })
    ).json()) as { settings: Record<string, unknown> };
    expect(after.settings.theme).toBe('dark');
    expect(after.settings.model).toBe('test/tts:free');
  });
});

describe('TTS audio endpoint', () => {
  const AUDIO = new Uint8Array([0xff, 0xf3, 0x40, 0xc4, 0x00, 0x00, 0x00, 0x77]);

  async function configureModel(): Promise<void> {
    await SELF.fetch(`${API}/api/settings`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ model: 'test/tts:free', voice: 'narrator' }),
    });
  }

  async function chunkAudioKey(): Promise<string | null> {
    const row = await env.DB
      .prepare('SELECT audio_key FROM chunks WHERE book_id = ? AND chapter_idx = 0 AND chunk_idx = 0')
      .bind(BOOK_ID)
      .first<{ audio_key: string | null }>();
    return row?.audio_key ?? null;
  }

  it('generates, stores in R2, then serves cache hits without OpenRouter', async () => {
    await seedBook();
    await configureModel();
    mockSpeech(200, AUDIO, { 'Content-Length': String(AUDIO.length) });

    const gen = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(gen.status).toBe(200);
    expect(gen.headers.get('X-Cache')).toBe('miss');
    expect(gen.headers.get('Content-Type')).toBe('audio/mpeg');
    expect(new Uint8Array(await gen.arrayBuffer())).toEqual(AUDIO);
    const callsAfterGen = openRouterCalls;

    // Stored before the response: no waiting for background work.
    expect(await chunkAudioKey()).toBe(`books/${BOOK_ID}/audio/0/0.mp3`);

    // Second request is served from R2; no OpenRouter interceptor is pending.
    const hit = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(hit.status).toBe(200);
    expect(hit.headers.get('X-Cache')).toBe('hit');
    expect(new Uint8Array(await hit.arrayBuffer())).toEqual(AUDIO);
    expect(openRouterCalls).toBe(callsAfterGen);
  });

  it('persists the audio into R2 at the deterministic key', async () => {
    await seedBook();
    await configureModel();
    mockSpeech(200, AUDIO, { 'Content-Length': String(AUDIO.length) });

    const gen = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    await gen.arrayBuffer();
    expect(await chunkAudioKey()).not.toBeNull();

    const obj = await env.BUCKET.get(`books/${BOOK_ID}/audio/0/0.mp3`);
    expect(obj).not.toBeNull();
    expect(new Uint8Array(await obj!.arrayBuffer())).toEqual(AUDIO);
  });

  it('GET returns 404 before generation and 200 after', async () => {
    await seedBook();
    await configureModel();
    const before = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      headers: authHeaders,
    });
    expect(before.status).toBe(404);

    mockSpeech(200, AUDIO, { 'Content-Length': String(AUDIO.length) });
    const gen = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    await gen.arrayBuffer();
    expect(await chunkAudioKey()).not.toBeNull();

    const after = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      headers: authHeaders,
    });
    expect(after.status).toBe(200);
    expect(new Uint8Array(await after.arrayBuffer())).toEqual(AUDIO);
  });

  it('has stored the audio before the response arrives, even if the body is never read', async () => {
    // Regression: persistence used to run from a tee in waitUntil, which the
    // runtime cuts off ~30s after the handler returns — slow renders were
    // never recorded. Now the audio is in R2 and D1 before we answer.
    await seedBook();
    await configureModel();
    mockSpeech(200, AUDIO); // no Content-Length either

    const gen = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(gen.status).toBe(200);
    expect(gen.headers.get('Content-Length')).toBe(String(AUDIO.length));
    expect(await chunkAudioKey()).toBe(`books/${BOOK_ID}/audio/0/0.mp3`);
    const obj = await env.BUCKET.get(`books/${BOOK_ID}/audio/0/0.mp3`);
    expect(new Uint8Array(await obj!.arrayBuffer())).toEqual(AUDIO);
    const row = await env.DB
      .prepare('SELECT bytes FROM chunks WHERE book_id = ? AND chapter_idx = 0 AND chunk_idx = 0')
      .bind(BOOK_ID)
      .first<{ bytes: number }>();
    expect(row?.bytes).toBe(AUDIO.length);
    await gen.arrayBuffer();
  });

  it('never stores an empty render', async () => {
    await seedBook();
    await configureModel();
    mockSpeech(200, new Uint8Array(0));

    const res = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(res.status).toBe(502);
    expect(await chunkAudioKey()).toBeNull();
  });

  it('never calls OpenRouter for a chunk with no text', async () => {
    await seedBook();
    // Unknown chunk: 404, no OpenRouter interceptor registered at all.
    const res = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/9/chunks/9/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(res.status).toBe(404);
    assertNoOpenRouterCalls();
  });

  it('passes through upstream rate limits with Retry-After', async () => {
    await seedBook();
    await configureModel();
    mockSpeech(429, '{"error":"rate limited"}', { 'Retry-After': '7' });

    const res = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('7');
    expect(await chunkAudioKey()).toBeNull();
  });

  it('maps a vanished model to a clear 502 message', async () => {
    await seedBook();
    await configureModel();
    mockSpeech(404, '{"error":"no such model"}');

    const res = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/not available/i);
    expect(body.error).not.toContain('test-openrouter-key');
  });

  it('rejects requests with no model configured', async () => {
    await seedBook();
    const res = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(res.status).toBe(400);
    assertNoOpenRouterCalls();
  });
});

describe('renders that dropped part of their text (takes.ts)', () => {
  /** 600 characters of chunk text; the voice's usual pace below is 0.1 characters per byte. */
  const TEXT = 'Word '.repeat(120);
  const FULL = new Uint8Array(6000).fill(0xaa); // the usual pace: all of the text
  const SHORT = new Uint8Array(3000).fill(0xbb); // twice too fast: half the text dropped
  const SHORTISH = new Uint8Array(4000).fill(0xcc); // still too fast, but closer

  /** A book whose chunk 0/0 holds TEXT, with `references` finished chunks setting the usual pace. */
  async function seed(references: number): Promise<void> {
    await seedBook();
    await SELF.fetch(`${API}/api/settings`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ model: 'test/tts:free', voice: 'narrator' }),
    });
    await env.DB.prepare('UPDATE chunks SET text = ? WHERE book_id = ? AND chapter_idx = 0 AND chunk_idx = 0')
      .bind(TEXT, BOOK_ID)
      .run();
    for (let i = 1; i <= references; i++) {
      await env.DB.prepare(
        "INSERT INTO chunks (book_id, chapter_idx, chunk_idx, char_start, char_end, text, audio_key, voice, model, bytes, created_at) VALUES (?, 1, ?, 0, 600, ?, 'k', 'narrator', 'test/tts:free', 6000, 0)",
      )
        .bind(BOOK_ID, i, 'x'.repeat(600))
        .run();
    }
  }

  /** OpenRouter answers each speech request with the next take (a number is an error status). */
  function takes(...answers: Array<Uint8Array | number>): void {
    let n = 0;
    openRouterHandler = () => {
      const answer = answers[Math.min(n++, answers.length - 1)]!;
      return typeof answer === 'number'
        ? new Response('{"error":"busy"}', { status: answer })
        : new Response(answer, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    };
  }

  async function generate(): Promise<{ res: Response; body: Uint8Array }> {
    const res = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    return { res, body: new Uint8Array(await res.arrayBuffer()) };
  }

  async function storedBytes(): Promise<number | null> {
    const obj = await env.BUCKET.get(`books/${BOOK_ID}/audio/0/0.mp3`);
    const row = await env.DB.prepare('SELECT bytes FROM chunks WHERE book_id = ? AND chapter_idx = 0 AND chunk_idx = 0')
      .bind(BOOK_ID)
      .first<{ bytes: number | null }>();
    expect(row?.bytes ?? null).toBe(obj?.size ?? null);
    return obj?.size ?? null;
  }

  it('renders again when a take is too short for its text, and keeps the full one', async () => {
    await seed(20);
    takes(SHORT, FULL);
    const { res, body } = await generate();
    expect(res.status).toBe(200);
    expect(openRouterCalls).toBe(2);
    expect(body.length).toBe(FULL.length);
    expect(await storedBytes()).toBe(FULL.length);
  });

  it('accepts a take at the usual pace without rendering again', async () => {
    await seed(20);
    takes(FULL);
    await generate();
    expect(openRouterCalls).toBe(1);
  });

  it('stops after two retakes and keeps the take closest to the usual pace', async () => {
    await seed(20);
    takes(SHORT, SHORTISH, SHORT);
    const { body } = await generate();
    expect(openRouterCalls).toBe(3);
    expect(body.length).toBe(SHORTISH.length);
    expect(await storedBytes()).toBe(SHORTISH.length);
  });

  it('keeps the first take when a retake fails', async () => {
    await seed(20);
    takes(SHORT, 503);
    const { res, body } = await generate();
    expect(res.status).toBe(200);
    expect(openRouterCalls).toBe(2);
    expect(body.length).toBe(SHORT.length);
    expect(await storedBytes()).toBe(SHORT.length);
  });

  it('does not judge a take until the voice has a usual pace', async () => {
    await seed(19);
    takes(SHORT, FULL);
    const { body } = await generate();
    expect(openRouterCalls).toBe(1);
    expect(body.length).toBe(SHORT.length);
  });
});

describe('takes (unit)', () => {
  it('flags a take well past the usual pace, and nothing else', () => {
    expect(droppedText(600, 6000, 0.1)).toBe(false); // the usual pace
    expect(droppedText(600, 5000, 0.1)).toBe(false); // 1.2× — within normal variation
    expect(droppedText(600, 4400, 0.1)).toBe(true); // 1.36× — text dropped
    expect(droppedText(600, 3000, null)).toBe(false); // no usual pace yet
    expect(droppedText(200, 500, 0.1)).toBe(false); // too short to judge
  });

  it('takes the median', () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it('measures how far a pace is from the usual one, either way', () => {
    expect(paceDistance(600, 6000, 0.1)).toBeCloseTo(0);
    expect(paceDistance(600, 3000, 0.1)).toBeCloseTo(paceDistance(600, 12000, 0.1));
  });
});

describe('word timings endpoint', () => {
  const AUDIO = new Uint8Array([0xff, 0xf3, 0x40, 0xc4, 0x01, 0x02, 0x03, 0x04, 0x05]);
  const TIMINGS_URL = `${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/timings`;
  const AUDIO_KEY = `books/${BOOK_ID}/audio/0/0.mp3`;

  /** A book whose chunk 0/0 already has generated audio in R2. */
  async function seedWithAudio(): Promise<void> {
    await seedBook();
    await env.BUCKET.put(AUDIO_KEY, AUDIO, { httpMetadata: { contentType: 'audio/mpeg' } });
    await env.DB.prepare(
      'UPDATE chunks SET audio_key = ?, bytes = ? WHERE book_id = ? AND chapter_idx = 0 AND chunk_idx = 0',
    )
      .bind(AUDIO_KEY, AUDIO.length, BOOK_ID)
      .run();
  }

  async function storedTimings(): Promise<string | null> {
    const row = await env.DB.prepare(
      'SELECT word_timings FROM chunks WHERE book_id = ? AND chapter_idx = 0 AND chunk_idx = 0',
    )
      .bind(BOOK_ID)
      .first<{ word_timings: string | null }>();
    return row?.word_timings ?? null;
  }

  function mockWhisper(status: number, body: unknown): void {
    aiHandler = () =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  it('409s while the chunk has no audio and 404s for unknown chunks', async () => {
    await seedBook();
    const noAudio = await SELF.fetch(TIMINGS_URL, { method: 'POST', headers: authHeaders });
    expect(noAudio.status).toBe(409);
    expect(((await noAudio.json()) as { code: string }).code).toBe('no_audio');

    const unknown = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/7/chunks/7/timings`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(unknown.status).toBe(404);
    expect(aiCalls).toHaveLength(0);
  });

  it('streams the stored audio to Whisper once, stores the words, then serves the cache', async () => {
    await seedWithAudio();
    mockWhisper(200, {
      success: true,
      errors: [],
      result: {
        text: 'First chunk of text.',
        word_count: 4,
        words: [
          { word: ' First', start: 0, end: 0.42 },
          { word: ' chunk', start: 0.5, end: 0.9 },
          { word: ' of', start: 0.95, end: 1.05 },
          { word: ' text.', start: 1.1, end: 1.6 },
          { word: '   ', start: 1.6, end: 1.7 },
        ],
      },
    });

    const first = await SELF.fetch(TIMINGS_URL, { method: 'POST', headers: authHeaders });
    expect(first.status).toBe(200);
    expect(first.headers.get('X-Cache')).toBe('miss');
    const { timings } = (await first.json()) as { timings: import('@readerfriend/shared').ChunkWordTimings };
    expect(timings.v).toBe(1);
    expect(timings.model).toBe('@cf/openai/whisper');
    expect(timings.audioBytes).toBe(AUDIO.length);
    expect(timings.words).toEqual([
      ['First', 0, 420],
      ['chunk', 500, 900],
      ['of', 950, 1050],
      ['text.', 1100, 1600],
    ]);

    expect(aiCalls).toHaveLength(1);
    expect(aiCalls[0]!.url).toBe('https://api.cloudflare.com/client/v4/accounts/test-account/ai/run/@cf/openai/whisper');
    expect(aiCalls[0]!.auth).toBe('Bearer test-ai-token');
    expect(aiCalls[0]!.bytes).toEqual(AUDIO);
    expect(await storedTimings()).not.toBeNull();

    const second = await SELF.fetch(TIMINGS_URL, { method: 'POST', headers: authHeaders });
    expect(second.status).toBe(200);
    expect(second.headers.get('X-Cache')).toBe('hit');
    expect(((await second.json()) as { timings: unknown }).timings).toEqual(timings);
    expect(aiCalls).toHaveLength(1);
  });

  it('maps the used-up daily allowance to 429 with Retry-After and a code', async () => {
    await seedWithAudio();
    mockWhisper(429, {
      success: false,
      errors: [{ code: 3036, message: 'You have used up your daily free allocation of 10,000 neurons' }],
    });
    const res = await SELF.fetch(TIMINGS_URL, { method: 'POST', headers: authHeaders });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { code: string }).code).toBe('stt_quota');
    const retryAfter = Number(res.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(86_400);
    expect(await storedTimings()).toBeNull();
  });

  it('maps a capacity limit to a retryable 503', async () => {
    await seedWithAudio();
    mockWhisper(429, { success: false, errors: [{ code: 3040, message: 'Capacity temporarily exceeded' }] });
    const res = await SELF.fetch(TIMINGS_URL, { method: 'POST', headers: authHeaders });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe('stt_busy');
    expect(res.headers.get('Retry-After')).toBe('30');
  });

  it('maps rejected credentials to 502 without leaking the token', async () => {
    await seedWithAudio();
    mockWhisper(401, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
    const res = await SELF.fetch(TIMINGS_URL, { method: 'POST', headers: authHeaders });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe('stt_failed');
    expect(body.error).not.toContain('test-ai-token');
  });

  it('clears stored timings when the chunk audio is regenerated', async () => {
    await seedBook();
    await SELF.fetch(`${API}/api/settings`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ model: 'test/tts:free', voice: 'narrator' }),
    });
    // Timings from an earlier render whose audio is gone from R2.
    await env.DB.prepare(
      "UPDATE chunks SET audio_key = ?, word_timings = '{\"v\":1}' WHERE book_id = ? AND chapter_idx = 0 AND chunk_idx = 0",
    )
      .bind(AUDIO_KEY, BOOK_ID)
      .run();
    mockSpeech(200, AUDIO, { 'Content-Length': String(AUDIO.length) });

    const gen = await SELF.fetch(`${API}/api/books/${BOOK_ID}/chapters/0/chunks/0/audio`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    await gen.arrayBuffer();
    await until(async () => (await storedTimings()) === null, 'timings reset');
  });
});

describe('transcribeWords (unit)', () => {
  it('refuses to run without credentials', async () => {
    const { transcribeWords, SttError } = await import('../src/stt');
    const err = await transcribeWords({ CF_ACCOUNT_ID: 'acct' }, new ArrayBuffer(4)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SttError);
    expect((err as InstanceType<typeof SttError>).status).toBe(503);
    expect((err as InstanceType<typeof SttError>).code).toBe('stt_unconfigured');
    expect(aiCalls).toHaveLength(0);
  });

  it('counts seconds to the next UTC midnight', async () => {
    const { secondsUntilUtcMidnight } = await import('../src/stt');
    expect(secondsUntilUtcMidnight(Date.UTC(2026, 11, 9, 23, 59, 0))).toBe(60);
    expect(secondsUntilUtcMidnight(Date.UTC(2026, 11, 31, 0, 0, 0))).toBe(86_400);
  });
});
