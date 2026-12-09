/**
 * Spotting renders that dropped part of their text (SPEC §5).
 *
 * Free TTS models now and then skip part of the input: the audio comes back
 * far too short for its text, and playback runs out early and jumps to the
 * next chunk. In this library about 1 long chunk in 1,500–2,000 did, from
 * ~1.4× too fast up to 6s of audio for 1,751 characters.
 *
 * For one model and voice the audio's size tracks its length (same format,
 * steady speaking pace), so text characters per audio byte, measured against
 * that voice's usual value, reveal a take too short to hold all of its text
 * — no decoding needed. Across 10,124 chunks every normal take was within
 * 1.20× of the usual pace and every one that dropped text was 1.34× or more.
 */

/** A take this much faster than the voice's usual pace dropped text. */
export const DROPPED_TEXT_RATIO = 1.25;
/** Shorter texts are not judged: pauses at either end dominate their pace. */
export const MIN_JUDGED_CHARS = 300;
/** Only chunks this long set the usual pace. */
export const MIN_REFERENCE_CHARS = 500;
/** How many finished chunks a usual pace needs before takes are judged. */
export const MIN_REFERENCE_SAMPLES = 20;

/** Median of `values`, or null when empty. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Whether a take of `bytes` is too short for `chars` of text, given the
 * voice's usual characters per byte. Never judges without a usual pace.
 */
export function droppedText(chars: number, bytes: number, usualCharsPerByte: number | null): boolean {
  if (usualCharsPerByte === null || chars < MIN_JUDGED_CHARS || bytes <= 0) return false;
  return chars / bytes > usualCharsPerByte * DROPPED_TEXT_RATIO;
}

/** How far a take's pace is from the usual one, either way (0 = spot on). */
export function paceDistance(chars: number, bytes: number, usualCharsPerByte: number): number {
  return Math.abs(Math.log(chars / bytes / usualCharsPerByte));
}

/** At most this many renders after the first, per request. */
export const MAX_RETAKES = 2;
/**
 * Start another take only if it should finish within this much of the
 * request: the web client gives a generation request 300s (its
 * GENERATE_TIMEOUT_MS), and a full chunk takes ~60s on the free models.
 */
export const RETAKE_BUDGET_MS = 240_000;

/**
 * The voice's usual characters per byte: the median over finished chunks
 * of the same book — else of the whole library — rendered with this model
 * and voice. Null until enough exist. The LIMIT keeps each lookup to a few
 * hundred rows read.
 */
export async function usualCharsPerByte(
  db: D1Database,
  bookId: string,
  model: string,
  voice: string | null,
): Promise<number | null> {
  const sameVoice = `model = ? AND voice IS ? AND audio_key IS NOT NULL AND bytes > 0 AND length(text) >= ${MIN_REFERENCE_CHARS}`;
  const sample = async (where: string, ...binds: unknown[]) =>
    (
      await db
        .prepare(`SELECT length(text) AS chars, bytes FROM chunks WHERE ${where} LIMIT 200`)
        .bind(...binds)
        .all<{ chars: number; bytes: number }>()
    ).results;
  let rows = await sample(`book_id = ? AND ${sameVoice}`, bookId, model, voice);
  if (rows.length < MIN_REFERENCE_SAMPLES) rows = await sample(sameVoice, model, voice);
  if (rows.length < MIN_REFERENCE_SAMPLES) return null;
  return median(rows.map((r) => r.chars / r.bytes));
}
