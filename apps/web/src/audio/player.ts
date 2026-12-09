/**
 * Web AudioPlayer (§6.3): two HTMLAudioElements ping-ponging for near-gapless
 * playback of consecutive chunks — while chunk n plays, chunk n+1 is
 * preloaded into the other element; swap on `ended`.
 *
 * The element surface is injected so the swap logic is testable without real
 * audio (happy-dom's media elements are stubs).
 */

export interface PlayerTrack {
  url: string;
  chunkIdx: number;
}

export interface AudioElementLike {
  src: string;
  preload: string;
  currentTime: number;
  playbackRate: number;
  defaultPlaybackRate: number;
  preservesPitch: boolean;
  paused: boolean;
  /** NaN until metadata loads (real elements); absent on minimal fakes. */
  readonly duration?: number;
  play(): Promise<void> | void;
  pause(): void;
  addEventListener(type: string, cb: (ev?: unknown) => void): void;
  removeEventListener(type: string, cb: (ev?: unknown) => void): void;
  removeAttribute?(name: string): void;
}

export type PlayerEvent =
  | { type: 'position'; ms: number }
  | { type: 'chunkChange'; chunkIdx: number }
  | { type: 'ended' }
  | { type: 'error'; error: Error };

type Handler = (ev: PlayerEvent) => void;

export interface PingPongPlayerOptions {
  createElement?(): AudioElementLike;
  /** How often to emit position updates, in ms (default 250). */
  positionIntervalMs?: number;
}

export class PingPongPlayer {
  private elements: [AudioElementLike, AudioElementLike];
  private activeIdx: 0 | 1 = 0;
  private tracks: PlayerTrack[] = [];
  private index = 0;
  private isPlaying = false;
  private rate = 1;
  private handlers = new Set<Handler>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private destroyed = false;
  /** A fraction seek waiting for its element's duration (see seekFraction). */
  private pendingFraction: { el: AudioElementLike; frac: number } | null = null;

  constructor(opts: PingPongPlayerOptions = {}) {
    const createElement =
      opts.createElement ??
      (() => {
        const el = new Audio();
        // §9.3: pitch stays constant across rates.
        (el as HTMLAudioElement).preservesPitch = true;
        return el as AudioElementLike;
      });
    this.elements = [createElement(), createElement()];
    for (const el of this.elements) {
      el.preload = 'auto';
      // Only the ACTIVE element's ended advances the queue: a stray ended
      // from the idle element (e.g. a stale preloaded src) must not skip a
      // chunk, and a second ended from an already-swapped element must not
      // double-advance.
      el.addEventListener('ended', () => {
        if (this.elements[this.activeIdx] === el) this.onEnded();
      });
      // Same for errors: an idle element erroring on a stale/revoked src
      // (revocation lags the swap) must not abort playback; a real failure
      // surfaces when the element is active again.
      el.addEventListener('error', () => {
        if (this.elements[this.activeIdx] === el) {
          this.handlers.forEach((h) => h({ type: 'error', error: new Error('Audio element error') }));
        }
      });
      // A new resource load resets playbackRate to defaultPlaybackRate
      // (verified on Chromium: preloadNext assigns a fresh src at every chunk
      // swap, which audibly reverted the speed while the UI still showed it).
      // setRate pins defaultPlaybackRate so the reset lands on the chosen
      // rate; this re-apply also covers engines that clear both on load —
      // nothing is audible before HAVE_METADATA, so it lands in time.
      el.addEventListener('loadedmetadata', () => {
        if (el.playbackRate !== this.rate) el.playbackRate = this.rate;
        // Metadata precedes any audible output, so a deferred fraction seek
        // lands before playback starts from 0.
        const pending = this.pendingFraction;
        if (pending && pending.el === el) {
          this.pendingFraction = null;
          const d = finiteDuration(el);
          if (d !== null) el.currentTime = pending.frac * d;
        }
      });
    }
    this.startTimer(opts.positionIntervalMs ?? 250);
  }

  on(cb: Handler): () => void {
    this.handlers.add(cb);
    return () => this.handlers.delete(cb);
  }

  private emit(ev: PlayerEvent): void {
    for (const h of this.handlers) h(ev);
  }

  /** Load the queue and start (paused) at `startIndex`. */
  loadQueue(tracks: PlayerTrack[], startIndex: number): void {
    this.pendingFraction = null;
    this.tracks = tracks;
    this.index = Math.max(0, Math.min(startIndex, tracks.length - 1));
    this.activeIdx = 0;
    const a = this.elements[0]!;
    const b = this.elements[1]!;
    const current = tracks[this.index];
    if (current) a.src = current.url;
    a.currentTime = 0;
    const next = tracks[this.index + 1];
    if (next) {
      b.src = next.url;
    } else {
      b.removeAttribute?.('src');
    }
    this.emit({ type: 'chunkChange', chunkIdx: current?.chunkIdx ?? -1 });
  }

  get currentChunkIdx(): number {
    return this.tracks[this.index]?.chunkIdx ?? -1;
  }

  /** Chunk indices currently in the queue (narrator uses this to feed it). */
  queuedIdxs(): number[] {
    return this.tracks.map((t) => t.chunkIdx);
  }

  get playing(): boolean {
    return this.isPlaying;
  }

  get positionMs(): number {
    return Math.round(this.elements[this.activeIdx]!.currentTime * 1000);
  }

  get durationMs(): number {
    const d = finiteDuration(this.elements[this.activeIdx]!);
    return d !== null ? Math.round(d * 1000) : 0;
  }

  get playbackRate(): number {
    return this.rate;
  }

  play(): void {
    if (this.destroyed) return;
    this.isPlaying = true;
    void this.elements[this.activeIdx]!.play();
  }

  pause(): void {
    this.isPlaying = false;
    this.elements[this.activeIdx]!.pause();
  }

  /** Seek within the current chunk. */
  seek(ms: number): void {
    this.pendingFraction = null;
    const el = this.elements[this.activeIdx]!;
    el.currentTime = Math.max(0, ms / 1000);
  }

  /**
   * Seek to a fraction (0–1) of the current chunk. A freshly loaded track has
   * no duration until its metadata arrives; the seek then waits for it rather
   * than guessing — a guessed duration landed taps sentences away (§9.4).
   * Any later seek or load supersedes a waiting one.
   */
  seekFraction(frac: number): void {
    const f = Math.max(0, Math.min(1, frac));
    const el = this.elements[this.activeIdx]!;
    const d = finiteDuration(el);
    if (d !== null) {
      this.pendingFraction = null;
      el.currentTime = f * d;
      return;
    }
    this.pendingFraction = { el, frac: f };
  }

  setRate(rate: number): void {
    this.rate = rate;
    for (const el of this.elements) {
      el.playbackRate = rate;
      // Every future load (preloadNext's src swap) resets to this, so the
      // rate carries across chunk switches.
      el.defaultPlaybackRate = rate;
    }
  }

  /** Jump to a specific queue position (skip forward/back by chunk). */
  jumpTo(index: number): void {
    if (index < 0 || index >= this.tracks.length) return;
    this.pendingFraction = null;
    const previous = this.tracks[this.index];
    const idleIdx = (this.activeIdx === 0 ? 1 : 0) as 0 | 1;
    // Reuse the idle element for the new track to avoid resetting the active one.
    const idle = this.elements[idleIdx]!;
    idle.src = this.tracks[index]!.url;
    idle.currentTime = 0;
    if (previous && previous.chunkIdx !== this.tracks[index]!.chunkIdx) {
      this.elements[this.activeIdx]!.pause();
    }
    this.activeIdx = idleIdx;
    this.index = index;
    if (this.isPlaying) void this.elements[this.activeIdx]!.play();
    this.preloadNext();
    this.emit({ type: 'chunkChange', chunkIdx: this.tracks[index]!.chunkIdx });
  }

  next(): void {
    this.jumpTo(this.index + 1);
  }

  previous(): void {
    // Standard player behaviour: restart the chunk if we're past its start.
    if (this.positionMs > 3000) {
      this.seek(0);
      return;
    }
    this.jumpTo(this.index - 1);
  }

  /** Append tracks as their audio is resolved ahead of the playhead. */
  extendQueue(tracks: PlayerTrack[]): void {
    for (const t of tracks) {
      if (this.tracks.some((x) => x.chunkIdx === t.chunkIdx)) continue;
      this.tracks.push(t);
    }
    this.preloadNext();
  }

  destroy(): void {
    this.destroyed = true;
    this.pendingFraction = null;
    if (this.timer) clearInterval(this.timer);
    for (const el of this.elements) {
      el.pause();
      el.src = '';
    }
    this.handlers.clear();
  }

  /** Preload the following chunk into the idle element. */
  private preloadNext(): void {
    const idleIdx = (this.activeIdx === 0 ? 1 : 0) as 0 | 1;
    const next = this.tracks[this.index + 1];
    const idle = this.elements[idleIdx]!;
    if (next) {
      if (idle.src !== next.url) idle.src = next.url;
      idle.currentTime = 0;
    }
  }

  private onEnded(): void {
    if (this.destroyed) return;
    const nextIndex = this.index + 1;
    if (nextIndex >= this.tracks.length) {
      this.isPlaying = false;
      this.emit({ type: 'ended' });
      return;
    }
    // Swap to the preloaded element and keep rolling.
    const idleIdx = (this.activeIdx === 0 ? 1 : 0) as 0 | 1;
    this.activeIdx = idleIdx;
    this.index = nextIndex;
    if (this.isPlaying) void this.elements[this.activeIdx]!.play();
    this.preloadNext();
    this.emit({ type: 'chunkChange', chunkIdx: this.tracks[nextIndex]!.chunkIdx });
  }

  private startTimer(intervalMs: number): void {
    this.timer = setInterval(() => {
      if (this.destroyed) return;
      this.emit({ type: 'position', ms: this.positionMs });
    }, intervalMs);
  }
}

/** The element's duration in seconds, or null while unknown (NaN/Infinity/0). */
function finiteDuration(el: AudioElementLike): number | null {
  const d = el.duration;
  return typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : null;
}
