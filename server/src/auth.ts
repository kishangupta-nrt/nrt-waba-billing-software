import type { User } from '@supabase/supabase-js';
import { createMiddleware } from 'hono/factory';
import { supabaseAdmin } from './supabase';
import { env } from './config';

export type AppEnv = {
  Variables: {
    user: User;
  };
};

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Auth verification timed out')), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

// A single page load fans out into several API calls (settings, clients,
// invoices, usage). Without a cache each one costs a round-trip to Supabase
// Auth, which is slow and can time out right after a cold start. Successful
// verifications are cached briefly; failures are never cached.
const AUTH_CACHE_TTL_MS = 30_000;
const AUTH_CACHE_MAX_ENTRIES = 1000;
const authCache = new Map<string, { user: User; expiresAt: number }>();

function readCachedUser(token: string): User | null {
  const entry = authCache.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    authCache.delete(token);
    return null;
  }
  return entry.user;
}

function cacheUser(token: string, user: User): void {
  if (authCache.size >= AUTH_CACHE_MAX_ENTRIES) {
    // Map preserves insertion order, so the first key is the oldest entry.
    const oldest = authCache.keys().next().value;
    if (oldest) authCache.delete(oldest);
  }
  authCache.set(token, { user, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
}

export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  if (!env.authRequired) {
    await next();
    return;
  }

  const header = c.req.header('Authorization') || c.req.header('authorization');
  const token = header?.replace(/^Bearer\s+/i, '').trim();

  if (!token) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }

  const cachedUser = readCachedUser(token);
  if (cachedUser) {
    c.set('user', cachedUser);
    await next();
    return;
  }

  try {
    const { data, error } = await withTimeout(
      supabaseAdmin.auth.getUser(token),
      env.authTimeoutMs
    );

    if (error || !data.user) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }

    cacheUser(token, data.user);
    c.set('user', data.user);
  } catch {
    return c.json({ success: false, error: 'Authentication service unavailable' }, 503);
  }

  await next();
});
