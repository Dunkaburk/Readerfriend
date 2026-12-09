/**
 * Word timing alignment (§9.4, word-level read-along).
 *
 * The TTS audio carries no timings. After a chunk is generated, the Worker
 * runs speech-to-text with word timestamps over it (Workers AI Whisper) and
 * stores the raw recognized words. This module matches those words to the
 * chunk's known text, so every text word gets [startMs, endMs] — including
 * words the recognizer misheard (names, rare words) or rendered differently.
 *
 * Matching is a global alignment (Needleman–Wunsch) over normalized word
 * tokens, both sides tokenized by the same function. The recognizer's *text*
 * is never trusted, only its *timing*: a substituted word still takes its
 * time from the recognized word in the same slot. Text words with no
 * counterpart are interpolated between their timed neighbours by length.
 *
 * Pure and dependency-free, so it runs on the client (where alignment
 * happens — the Worker's 10ms CPU budget is kept for I/O) and in tests.
 */

/** One word as recognized by the speech model. */
export interface RecognizedWord {
  word: string;
  startMs: number;
  endMs: number;
}

/** A text word with its audio window. Offsets are relative to the chunk text. */
export interface WordTiming {
  /** Inclusive start offset into the chunk text. */
  start: number;
  /** Exclusive end offset into the chunk text. */
  end: number;
  startMs: number;
  endMs: number;
  /** True when timed from a recognized word, false when interpolated. */
  timed: boolean;
}

export interface WordAlignment {
  words: WordTiming[];
  /** Text words whose recognized counterpart matched (exactly or nearly). */
  matched: number;
  /** matched / words.length — a quality signal for the caller. */
  matchRatio: number;
}

/** A word token: offsets into the source string plus its comparison key. */
export interface WordToken {
  start: number;
  end: number;
  norm: string;
}

const hasSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function';

/**
 * Comparison key for a word: case-folded, diacritics stripped, letters and
 * digits only — so "Café," and "cafe", or "1,000" and "1000", compare equal.
 */
export function normalizeWord(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Word tokens of `text` (punctuation and whitespace dropped). Uses
 * Intl.Segmenter where available, like sentence segmentation in chunking.ts;
 * the regex fallback keeps contractions and digit groups together.
 */
export function segmentWords(text: string, lang?: string): WordToken[] {
  const out: WordToken[] = [];
  if (hasSegmenter) {
    try {
      const segmenter = new Intl.Segmenter(lang, { granularity: 'word' });
      for (const s of segmenter.segment(text)) {
        if (!s.isWordLike) continue;
        const norm = normalizeWord(s.segment);
        if (norm) out.push({ start: s.index, end: s.index + s.segment.length, norm });
      }
      return out;
    } catch {
      // RangeError on an unsupported locale — fall through to the regex.
      out.length = 0;
    }
  }
  const re = /[\p{L}\p{N}]+(?:['’.,][\p{L}\p{N}]+)*/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const norm = normalizeWord(m[0]);
    if (norm) out.push({ start: m.index, end: m.index + m[0].length, norm });
  }
  return out;
}

// --- alignment ---------------------------------------------------------------

/** Cost of leaving a token on either side unpaired. */
const GAP_COST = 0.75;
/** Below this substitution cost a pair counts as a (near-)match. */
const NEAR_MATCH = 0.5;

/** How different two normalized words are, 0 (same) … 1 (unrelated). */
function substitutionCost(a: string, b: string): number {
  if (a === b) return 0;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  // Inflections and clipped endings: "walk"/"walked", "hermione"/"hermiones".
  if (short.length >= 3 && long.startsWith(short)) return 0.35;
  // Same initial and similar length: a likely mishearing of the same word.
  if (a[0] === b[0] && long.length - short.length <= 2) return 0.6;
  return 1;
}

interface TimedToken extends WordToken {
  startMs: number;
  endMs: number;
}

/**
 * Split recognized words into the same token shape as the text, so a
 * recognizer word like "well-known" lines up with the text's "well" + "known".
 * A multi-token word's time is shared out by token length.
 */
function recognizedTokens(words: RecognizedWord[], lang?: string): TimedToken[] {
  const out: TimedToken[] = [];
  for (const w of words) {
    if (!Number.isFinite(w.startMs) || !Number.isFinite(w.endMs)) continue;
    const parts = segmentWords(w.word, lang);
    if (parts.length === 0) continue;
    const start = w.startMs;
    const end = Math.max(w.endMs, start);
    const total = parts.reduce((n, p) => n + p.norm.length, 0);
    let cursor = start;
    for (const p of parts) {
      const share = total > 0 ? ((end - start) * p.norm.length) / total : 0;
      out.push({ ...p, startMs: cursor, endMs: cursor + share });
      cursor += share;
    }
  }
  return out;
}

const OP_DIAG = 0;
const OP_TEXT_GAP = 1; // text token with no recognized counterpart
const OP_REC_GAP = 2; // recognized token with no text counterpart

/**
 * Time every word of `text` from the recognizer's `words`. Returns null when
 * nothing can be anchored (no recognized words, or none overlap the text) —
 * the caller then falls back to estimated highlighting.
 *
 * `durationMs`, when known, bounds the interpolation of trailing words that
 * the recognizer dropped.
 */
export function alignWords(
  text: string,
  words: RecognizedWord[],
  opts: { lang?: string; durationMs?: number } = {},
): WordAlignment | null {
  const textTokens = segmentWords(text, opts.lang);
  const rec = recognizedTokens(words, opts.lang);
  const n = textTokens.length;
  const m = rec.length;
  if (n === 0 || m === 0) return null;

  // Needleman–Wunsch with full backpointers (n·m bytes: ~0.6 MB for the
  // 4,000-char hard-max chunk) and two rolling cost rows.
  const cols = m + 1;
  const back = new Uint8Array((n + 1) * cols);
  let prev = new Float64Array(cols);
  let cur = new Float64Array(cols);
  for (let j = 1; j <= m; j++) {
    prev[j] = j * GAP_COST;
    back[j] = OP_REC_GAP;
  }
  for (let i = 1; i <= n; i++) {
    cur[0] = i * GAP_COST;
    back[i * cols] = OP_TEXT_GAP;
    const a = textTokens[i - 1]!.norm;
    for (let j = 1; j <= m; j++) {
      const diag = prev[j - 1]! + substitutionCost(a, rec[j - 1]!.norm);
      const up = prev[j]! + GAP_COST;
      const left = cur[j - 1]! + GAP_COST;
      let best = diag;
      let op = OP_DIAG;
      if (up < best) {
        best = up;
        op = OP_TEXT_GAP;
      }
      if (left < best) {
        best = left;
        op = OP_REC_GAP;
      }
      cur[j] = best;
      back[i * cols + j] = op;
    }
    [prev, cur] = [cur, prev];
  }

  // Trace back: pair each text token with at most one recognized token.
  const pair = new Int32Array(n).fill(-1);
  /** 1 = near-match (counts toward quality), 2 = identical. */
  const exact = new Uint8Array(n);
  /** Recognized tokens left unpaired right after text token i (i = -1: before all). */
  const trailing = new Map<number, number[]>();
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const op = back[i * cols + j];
    if (i > 0 && j > 0 && op === OP_DIAG) {
      pair[i - 1] = j - 1;
      const cost = substitutionCost(textTokens[i - 1]!.norm, rec[j - 1]!.norm);
      if (cost < NEAR_MATCH) exact[i - 1] = cost === 0 ? 2 : 1;
      i--;
      j--;
    } else if (i > 0 && (j === 0 || op === OP_TEXT_GAP)) {
      i--;
    } else {
      const list = trailing.get(i - 1) ?? [];
      list.push(j - 1);
      trailing.set(i - 1, list);
      j--;
    }
  }

  const timed: Array<{ startMs: number; endMs: number } | null> = new Array<null>(n).fill(null);
  let matched = 0;
  for (let k = 0; k < n; k++) {
    const r = pair[k]!;
    if (r < 0) continue;
    const tok = rec[r]!;
    let endMs = tok.endMs;
    // A non-identical pairing followed by unpaired recognized tokens is
    // usually one text word heard as several ("Hermione" → "her mighty"):
    // give it their span. Identical pairs keep their own end (a filler like
    // "um" after a real word is not part of it).
    if (exact[k] !== 2) {
      for (const extra of trailing.get(k) ?? []) endMs = Math.max(endMs, rec[extra]!.endMs);
    }
    timed[k] = { startMs: tok.startMs, endMs };
    if (exact[k]) matched++;
  }
  if (!timed.some((t) => t !== null)) return null;

  // Recognizer timestamps occasionally step backwards; keep starts monotonic.
  let floor = 0;
  for (const t of timed) {
    if (!t) continue;
    t.startMs = Math.max(t.startMs, floor);
    t.endMs = Math.max(t.endMs, t.startMs);
    floor = t.startMs;
  }

  // Speech rate over the anchored words, for interpolating unanchored runs at
  // the edges (interior runs are bounded by their neighbours instead).
  let anchoredMs = 0;
  let anchoredChars = 0;
  for (let k = 0; k < n; k++) {
    const t = timed[k];
    if (!t) continue;
    anchoredMs += t.endMs - t.startMs;
    anchoredChars += textTokens[k]!.norm.length;
  }
  const msPerChar = anchoredChars > 0 && anchoredMs > 0 ? anchoredMs / anchoredChars : 65;

  const out: WordTiming[] = new Array<WordTiming>(n);
  let k = 0;
  while (k < n) {
    const t = timed[k];
    if (t) {
      out[k] = { start: textTokens[k]!.start, end: textTokens[k]!.end, startMs: t.startMs, endMs: t.endMs, timed: true };
      k++;
      continue;
    }
    // Unanchored run [k, runEnd): spread it over the gap between neighbours.
    let runEnd = k;
    let runChars = 0;
    while (runEnd < n && !timed[runEnd]) {
      runChars += textTokens[runEnd]!.norm.length;
      runEnd++;
    }
    const left = k > 0 ? out[k - 1]!.endMs : null;
    const right = runEnd < n ? timed[runEnd]!.startMs : null;
    let from: number;
    let to: number;
    if (left !== null && right !== null) {
      from = left;
      to = Math.max(left, right);
    } else if (right !== null) {
      to = right;
      from = Math.max(0, right - runChars * msPerChar);
    } else {
      from = left ?? 0;
      to = from + runChars * msPerChar;
      if (opts.durationMs !== undefined && opts.durationMs > from) to = Math.min(to, opts.durationMs);
    }
    let cursor = from;
    for (let r = k; r < runEnd; r++) {
      const tok = textTokens[r]!;
      const share = runChars > 0 ? ((to - from) * tok.norm.length) / runChars : 0;
      out[r] = { start: tok.start, end: tok.end, startMs: cursor, endMs: cursor + share, timed: false };
      cursor += share;
    }
    k = runEnd;
  }

  for (const w of out) {
    w.startMs = Math.round(w.startMs);
    w.endMs = Math.round(w.endMs);
  }
  return { words: out, matched, matchRatio: matched / n };
}

// --- lookups -----------------------------------------------------------------

/**
 * Index of the word being spoken at `ms`: the last word that has started. A
 * word stays current through the pause after it (karaoke behaviour). -1
 * before the first word.
 */
export function wordIndexAt(words: WordTiming[], ms: number): number {
  let lo = 0;
  let hi = words.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid]!.startMs <= ms) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/**
 * Audio position (ms) where the text at chunk-relative `offset` is spoken:
 * the start of the first word ending after it. Offsets past the last word
 * resolve to the last word's start.
 */
export function msForOffset(words: WordTiming[], offset: number): number {
  if (words.length === 0) return 0;
  for (const w of words) {
    if (w.end > offset) return w.startMs;
  }
  return words[words.length - 1]!.startMs;
}
