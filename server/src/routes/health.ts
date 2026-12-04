import { Hono } from 'hono';
import { supabaseAdmin } from '../supabase';

export const health = new Hono();

// Supabase REST latency from Render can spike on cold connections or when the
// project is waking up. A single 2.5 s probe produced false "database offline"
// readings, so retry once before declaring the database unavailable.
const PING_TIMEOUT_MS = 3000;
const PING_ATTEMPTS = 2;
const RETRY_DELAY_MS = 400;

function pingOnce(): Promise<boolean> {
  const ping = (async () => {
    try {
      const { error } = await supabaseAdmin
        .from('company_settings')
        .select('id', { count: 'exact', head: true })
        .limit(1);
      return !error;
    } catch {
      return false;
    }
  })();

  const timeout = new Promise<boolean>((resolve) =>
    setTimeout(() => resolve(false), PING_TIMEOUT_MS)
  );
  return Promise.race([ping, timeout]);
}

async function databaseIsReachable(): Promise<boolean> {
  for (let attempt = 0; attempt < PING_ATTEMPTS; attempt += 1) {
    if (await pingOnce()) return true;
    if (attempt < PING_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
  return false;
}

health.get('/', async (c) => {
  const database: 'ok' | 'unavailable' = (await databaseIsReachable()) ? 'ok' : 'unavailable';
  const status = database === 'ok' ? 200 : 503;

  return c.json(
    {
      status: database === 'ok' ? 'ok' : 'degraded',
      database,
      timestamp: new Date().toISOString(),
    },
    status
  );
});
