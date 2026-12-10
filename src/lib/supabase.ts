import { createClient } from '@supabase/supabase-js';
import { env } from './env';

export const IMAGE_BUCKET = 'friend-images';

export const supabase = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  realtime: { params: { eventsPerSecond: 10 } },
});
