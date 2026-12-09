/**
 * Speech-to-text word timestamps for generated chunk audio (SPEC §9.4,
 * word-level read-along), via Workers AI Whisper.
 *
 * Called through the Workers AI REST endpoint rather than the `AI` binding:
 * `@cf/openai/whisper` accepts the raw audio file as the request body, so
 * the R2 object streams straight through. The binding would need the audio
 * as a JSON array of byte values — building that for a ~2 MB chunk would
 * blow the free plan's 10ms CPU budget (SPEC §13 trap 4).
 *
 * The free Workers AI allocation (10,000 neurons/day, ~243 audio minutes of
 * this model) is a hard cap on the Workers Free plan: once spent, requests
 * fail with 429 / code 3036 until 00:00 UTC — never a bill.
 */

import type { Env } from './env';

export const STT_MODEL = '@cf/openai/whisper';

export type SttErrorCode = 'stt_unconfigured' | 'stt_quota' | 'stt_busy' | 'stt_failed';

export class SttError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: SttErrorCode,
    /** Retry-After seconds to pass to the client. */
    readonly retryAfter: string | null = null,
  ) {
    super(message);
    this.name = 'SttError';
  }
}

/** Seconds until the next 00:00 UTC, when the daily free allocation resets. */
export function secondsUntilUtcMidnight(now = Date.now()): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}

interface WorkersAiResponse {
  success?: boolean;
  result?: { words?: Array<{ word?: unknown; start?: unknown; end?: unknown }> };
  errors?: Array<{ code?: unknown; message?: unknown }>;
}

/** Workers AI error code for "daily free allocation used up". */
const CODE_DAILY_ALLOCATION = 3036;

/**
 * Transcribe `audio` and return its words as [word, startMs, endMs]. Throws
 * SttError with an HTTP status suitable to pass to the client.
 */
export async function transcribeWords(
  env: Pick<Env, 'CF_ACCOUNT_ID' | 'CF_AI_TOKEN'>,
  audio: ReadableStream | ArrayBuffer,
): Promise<Array<[string, number, number]>> {
  if (!env.CF_ACCOUNT_ID || !env.CF_AI_TOKEN) {
    throw new SttError(
      'Word timing is not configured on the server (set CF_ACCOUNT_ID and CF_AI_TOKEN).',
      503,
      'stt_unconfigured',
    );
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/ai/run/${STT_MODEL}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.CF_AI_TOKEN}`,
        'Content-Type': 'application/octet-stream',
      },
      body: audio,
      // A 2,000-char chunk is ~2.5 min of audio; recognition takes seconds,
      // but a hung upstream must end somewhere — the client retries.
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new SttError('Speech recognition took too long.', 504, 'stt_failed');
    }
    throw new SttError('Could not reach Workers AI for speech recognition.', 502, 'stt_failed');
  }

  let body: WorkersAiResponse | null = null;
  try {
    body = (await res.json()) as WorkersAiResponse;
  } catch {
    body = null;
  }
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const codes = errors.map((e) => Number(e?.code));
  // Never echo the token; keep messages bounded.
  const detail = errors
    .map((e) => (typeof e?.message === 'string' ? e.message : ''))
    .filter(Boolean)
    .join('; ')
    .slice(0, 300);

  if (res.status === 429 || codes.includes(CODE_DAILY_ALLOCATION)) {
    if (codes.includes(CODE_DAILY_ALLOCATION)) {
      throw new SttError(
        'Daily free speech-recognition allowance used up; word timings resume after 00:00 UTC.',
        429,
        'stt_quota',
        String(secondsUntilUtcMidnight()),
      );
    }
    // Out of capacity (3040) and other transient limits.
    throw new SttError('Speech recognition is busy; try again shortly.', 503, 'stt_busy', '30');
  }
  if (res.status === 401 || res.status === 403) {
    throw new SttError(
      'Cloudflare rejected the Workers AI credentials (check CF_ACCOUNT_ID and CF_AI_TOKEN).',
      502,
      'stt_failed',
    );
  }
  if (!res.ok || body?.success === false) {
    throw new SttError(detail || `Speech recognition failed (${res.status}).`, 502, 'stt_failed');
  }

  const raw = body?.result?.words;
  if (!Array.isArray(raw)) {
    throw new SttError('Speech recognition returned no word timings.', 502, 'stt_failed');
  }
  const words: Array<[string, number, number]> = [];
  for (const w of raw) {
    if (typeof w?.word !== 'string' || typeof w.start !== 'number' || typeof w.end !== 'number') continue;
    if (!Number.isFinite(w.start) || !Number.isFinite(w.end)) continue;
    const word = w.word.trim();
    if (!word) continue;
    words.push([word, Math.round(w.start * 1000), Math.round(w.end * 1000)]);
  }
  return words;
}
