import { config } from './config';
import { getAccessToken } from './auth';
import { defaultCompanySettings } from './mockData';
import { Client, CompanySettings, Invoice, MonthlyCreditUsage } from './types';

const REQUEST_TIMEOUT_MS = 30_000;
// Render's free tier can take much longer than 8 s to wake from idle. Health is
// allowed a long attempt and one retry so a cold start is not reported as an
// outage; data writes keep the shorter timeout above.
const HEALTH_TIMEOUT_MS = 25_000;
const HEALTH_ATTEMPTS = 2;
const HEALTH_RETRY_DELAY_MS = 2_000;

export class ApiError extends Error {
  status: number;
  issues?: unknown;

  constructor(message: string, status: number, issues?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.issues = issues;
  }
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
  error?: string;
  issues?: unknown;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!config.apiUrl) {
    throw new ApiError('Backend API URL is not configured (NEXT_PUBLIC_API_URL)', 0);
  }

  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const token = await getAccessToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${config.apiUrl}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
    });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      throw new ApiError('The server took too long to respond. Please try again.', 0);
    }
    throw new ApiError('Unable to reach the billing server. Check your connection.', 0);
  } finally {
    clearTimeout(timer);
  }

  const payload = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;

  if (!response.ok || payload?.success === false) {
    const fallbackError =
      response.status === 401
        ? 'Your session is missing or expired. Please sign in again.'
        : `Request failed with status ${response.status}`;
    throw new ApiError(
      payload?.error || fallbackError,
      response.status,
      payload?.issues
    );
  }

  if (payload && payload.data !== undefined) {
    return payload.data;
  }
  return payload as T;
}

async function requestAllPages<T>(
  path: string,
  query: Record<string, string> = {}
): Promise<T[]> {
  const pageSize = 500;
  const maxRecords = 100_000;
  const results: T[] = [];
  let offset = 0;

  for (;;) {
    const params = new URLSearchParams(query);
    params.set('limit', String(pageSize));
    params.set('offset', String(offset));
    const page = await request<T[]>(`${path}?${params.toString()}`);
    if (!Array.isArray(page)) {
      throw new ApiError('Unexpected response format from server.', 0);
    }
    page.forEach(item => results.push(item));

    if (page.length < pageSize) return results;
    offset += pageSize;
    if (offset >= maxRecords) {
      throw new ApiError('Too many records to load at once. Please narrow the request.', 0);
    }
  }
}

function jsonBody(value: unknown, method: 'POST' | 'PUT' = 'POST'): RequestInit {
  return {
    method,
    body: JSON.stringify(value),
  };
}

export const api = {
  /** Health never throws so the UI can show detailed degraded status. */
  health: async (): Promise<{ status: string; database: string } | null> => {
    if (!config.apiUrl) return null;

    let lastResult: { status: string; database: string } | null = null;

    for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
      try {
        const response = await fetch(`${config.apiUrl}/health`, { signal: controller.signal });
        const payload = (await response.json().catch(() => null)) as
          | { status?: string; database?: string }
          | null;
        if (payload) {
          lastResult = {
            status: payload.status || (response.ok ? 'ok' : 'degraded'),
            database: payload.database || 'unknown',
          };
          if (response.ok && lastResult.database === 'ok') return lastResult;
        }
      } catch {
        // Network error or timeout: fall through to the retry.
      } finally {
        clearTimeout(timer);
      }

      if (attempt < HEALTH_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, HEALTH_RETRY_DELAY_MS));
      }
    }

    return lastResult;
  },

  getSettings: async (): Promise<CompanySettings> => {
    const settings = await request<CompanySettings | null>('/api/settings');
    return settings ?? defaultCompanySettings;
  },
  saveSettings: (settings: CompanySettings) => request<CompanySettings>('/api/settings', jsonBody(settings)),

  getClients: () => requestAllPages<Client>('/api/clients'),
  saveClient: (client: Client) => request<Client>('/api/clients', jsonBody(client)),
  saveClientsBatch: (clients: Client[]) => request<Client[]>('/api/clients', jsonBody(clients)),
  deleteClient: (id: string, reason: string) =>
    request<{ id: string }>(`/api/clients/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ reason }),
    }),

  getInvoices: () => requestAllPages<Invoice>('/api/invoices'),
  saveInvoice: (invoice: Invoice) => request<Invoice>('/api/invoices', jsonBody(invoice)),
  updateInvoice: (invoice: Invoice) =>
    request<Invoice>(`/api/invoices/${encodeURIComponent(invoice.id)}`, jsonBody(invoice, 'PUT')),
  cancelInvoice: (id: string, reason: string) =>
    request<Invoice>(`/api/invoices/${encodeURIComponent(id)}/cancel`, jsonBody({ reason })),
  cancelInvoices: (ids: string[], reason: string) =>
    request<{ cancelled: string[]; requested: number }>(
      '/api/invoices/cancel',
      jsonBody({ ids, reason })
    ),
  payInvoice: (id: string, proofUrl?: string, notes?: string) =>
    request<Invoice>(`/api/invoices/${encodeURIComponent(id)}/pay`, jsonBody({
      payment_proof_url: proofUrl || '',
      payment_notes: notes || '',
    })),
  deleteInvoice: (id: string, reason: string) =>
    request<{ id: string }>(
      `/api/invoices/${encodeURIComponent(id)}/delete`,
      jsonBody({ reason })
    ),
  saveInvoicesBatch: (invoices: Invoice[]) => request<Invoice[]>('/api/invoices', jsonBody(invoices)),

  getMonthlyUsage: (month?: string, year?: number) => {
    const query: Record<string, string> = {};
    if (month) query.month = month;
    if (year) query.year = String(year);
    return requestAllPages<MonthlyCreditUsage>('/api/usage', query);
  },
  saveMonthlyUsageRecord: (record: MonthlyCreditUsage) =>
    request<MonthlyCreditUsage>('/api/usage', jsonBody(record)),
  saveMonthlyUsageBatch: (records: MonthlyCreditUsage[]) =>
    request<MonthlyCreditUsage[]>('/api/usage', jsonBody(records)),
  deleteMonthlyUsage: (id: string, reason: string) =>
    request<{ id: string }>(
      `/api/usage/${encodeURIComponent(id)}/delete`,
      jsonBody({ reason })
    ),
};
