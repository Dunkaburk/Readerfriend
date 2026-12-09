/**
 * Exact chunk audio length (§9.4).
 *
 * HTMLAudioElement.duration is estimated from the bitrate for MP3s that lack
 * an accurate Xing/Info header — plausible for audio streamed straight out of
 * the TTS provider — and a wrong duration skews every estimated highlight
 * position and fraction-based seek by the same factor. Decoding the file
 * gives the exact length. It decodes at 8 kHz so a ~2.5 min chunk costs
 * ~10 MB briefly rather than ~50 MB at 44.1 kHz.
 */

type OfflineCtxCtor = new (channels: number, length: number, sampleRate: number) => {
  decodeAudioData(data: ArrayBuffer): Promise<{ duration: number }>;
};

/** Duration in ms, or null where Web Audio is unavailable or decoding fails. */
export async function measureAudioDurationMs(blob: Blob): Promise<number | null> {
  const g = globalThis as unknown as { OfflineAudioContext?: OfflineCtxCtor; webkitOfflineAudioContext?: OfflineCtxCtor };
  const Ctor = g.OfflineAudioContext ?? g.webkitOfflineAudioContext;
  if (!Ctor) return null;
  try {
    const ctx = new Ctor(1, 1, 8000);
    const buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
    return Number.isFinite(buffer.duration) && buffer.duration > 0 ? Math.round(buffer.duration * 1000) : null;
  } catch {
    return null;
  }
}
