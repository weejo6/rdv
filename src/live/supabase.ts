import { createClient } from '@supabase/supabase-js';

/**
 * Projet Supabase de RDV. La clé « publishable » est faite pour être dans l'app :
 * la sécurité repose sur les règles (RLS) de la base, voir supabase/migrations.
 */
export const SUPABASE_URL = 'https://xgmhdplsvuqhwqszkjcw.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_cYwyHkc4x8nywypA7KpNUg_-sAMQsk9';

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

export const MEDIA_BUCKET = 'event-media';

export const mediaUrl = (path: string) => supabase.storage.from(MEDIA_BUCKET).getPublicUrl(path).data.publicUrl;
