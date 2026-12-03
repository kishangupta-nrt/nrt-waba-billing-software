import { getSupabase } from './supabase';

const AUTH_TIMEOUT_MS = 8000;

function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), AUTH_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

function formatAuthError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error || 'Authentication failed');
  if (/failed to fetch|networkerror|enotfound|load failed/i.test(message)) {
    return new Error(
      'Unable to reach the Supabase authentication server. Check your internet connection or verify that the configured Supabase project URL is active.'
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export async function getAccessToken(): Promise<string | null> {
  try {
    const supabase = getSupabase();
    if (!supabase) return null;

    return await withTimeout(
      supabase.auth
        .getSession()
        .then(({ data, error }) => {
          if (error) return null;
          return data.session?.access_token ?? null;
        })
        .catch(() => null),
      null
    );
  } catch {
    return null;
  }
}

export async function getCurrentUser() {
  try {
    const supabase = getSupabase();
    if (!supabase) return null;

    return await withTimeout(
      supabase.auth
        .getUser()
        .then(({ data, error }) => {
          if (error) return null;
          return data.user ?? null;
        })
        .catch(() => null),
      null
    );
  } catch {
    return null;
  }
}

export async function signInWithPassword(email: string, password: string) {
  try {
    const supabase = getSupabase();
    if (!supabase) {
      return { data: { user: null, session: null }, error: new Error('Supabase is not configured') };
    }
    const result = await supabase.auth.signInWithPassword({ email, password });
    if (result.error) {
      return { ...result, error: formatAuthError(result.error) };
    }
    return result;
  } catch (error) {
    return { data: { user: null, session: null }, error: formatAuthError(error) };
  }
}

export async function signOut() {
  try {
    const supabase = getSupabase();
    if (!supabase) return;
    await supabase.auth.signOut();
  } catch (error) {
    console.warn('Sign out encountered an error:', error);
  }
}
