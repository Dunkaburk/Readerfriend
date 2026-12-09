/// <reference types="@cloudflare/workers-types" />

/** Worker bindings (SPEC §5, §12). */
export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  /** Shared bearer token, set via `wrangler secret put APP_TOKEN`. */
  APP_TOKEN: string;
  /** OpenRouter key, set via `wrangler secret put OPENROUTER_API_KEY`. */
  OPENROUTER_API_KEY: string;
  /**
   * Word timings (SPEC §9.4): Cloudflare account id and an API token with
   * Workers AI permission, for the speech-to-text REST endpoint. Optional —
   * without them the timings endpoint answers 503 and clients fall back to
   * estimated highlighting. `wrangler secret put CF_ACCOUNT_ID` / `CF_AI_TOKEN`.
   */
  CF_ACCOUNT_ID?: string;
  CF_AI_TOKEN?: string;
}
