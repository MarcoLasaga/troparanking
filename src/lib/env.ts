import { z } from 'zod';

const schema = z.object({
  VITE_SUPABASE_URL: z.string().url(),
  VITE_SUPABASE_ANON_KEY: z.string().min(20),
});

const parsed = schema.safeParse({
  VITE_SUPABASE_URL: import.meta.env.VITE_SUPABASE_URL,
  VITE_SUPABASE_ANON_KEY: import.meta.env.VITE_SUPABASE_ANON_KEY,
});

/** True once a real Supabase URL + anon key are present in .env */
export const isConfigured =
  parsed.success && !parsed.data.VITE_SUPABASE_URL.includes('your-project-ref');

export const env = parsed.success
  ? parsed.data
  : {
      // Harmless placeholders so the client can be constructed; the UI shows a setup screen instead.
      VITE_SUPABASE_URL: 'http://localhost:54321',
      VITE_SUPABASE_ANON_KEY: 'not-configured-placeholder-key',
    };
