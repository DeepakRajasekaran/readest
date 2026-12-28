import { getRuntimeConfig } from '@/services/runtimeConfig';

const decodeEnvBase64 = (value: string | undefined): string => {
  if (!value) return '';
  try {
    return atob(value);
  } catch {
    return '';
  }
};

export const rawSupabaseUrl =
  getRuntimeConfig()?.supabaseUrl ||
  process.env['SUPABASE_URL'] ||
  process.env['NEXT_PUBLIC_SUPABASE_URL'] ||
  decodeEnvBase64(process.env['NEXT_PUBLIC_DEFAULT_SUPABASE_URL_BASE64']);
export const rawSupabaseAnonKey =
  getRuntimeConfig()?.supabaseAnonKey ||
  process.env['SUPABASE_ANON_KEY'] ||
  process.env['NEXT_PUBLIC_SUPABASE_ANON_KEY'] ||
  decodeEnvBase64(process.env['NEXT_PUBLIC_DEFAULT_SUPABASE_KEY_BASE64']);

/** Whether this build has an account server at all. Without one nothing can sign in. */
export const isSupabaseConfigured = Boolean(rawSupabaseUrl && rawSupabaseAnonKey);
