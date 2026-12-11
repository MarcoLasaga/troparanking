/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
  /** Set to `off` to disable live cursors and remote drag previews at build time. */
  readonly VITE_LIVE_COLLABORATION?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
