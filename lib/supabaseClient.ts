import crypto from 'crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface SupabaseGlobalState {
  client?: SupabaseClient | null;
  clientKey?: string;
  schemaMissingUntil?: number;
  backoffUntil?: number;
  lastError?: string;
  scopeCache?: Map<string, { scope: unknown; expiresAt: number }>;
}

const g = globalThis as typeof globalThis & {
  __drposSupabase?: SupabaseGlobalState;
};

if (!g.__drposSupabase) {
  g.__drposSupabase = {
    scopeCache: new Map(),
  };
}
if (!g.__drposSupabase.scopeCache) {
  g.__drposSupabase.scopeCache = new Map();
}

export function getSupabaseGlobalState(): SupabaseGlobalState {
  return g.__drposSupabase!;
}

export function stripWrappingQuotes(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function getSupabaseUrl(): string {
  return stripWrappingQuotes(
    String(
      process.env.SUPABASE_URL ||
        process.env.NEXT_PUBLIC_SUPABASE_URL ||
        process.env.VITE_SUPABASE_URL ||
        ''
    )
  ).replace(/\/+$/, '');
}

export function getSupabaseServiceRoleKey(): string {
  return stripWrappingQuotes(
    String(
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
        process.env.SUPABASE_SECRET_KEY ||
        ''
    )
  );
}

export function getSupabasePublicAnonKey(): string {
  return stripWrappingQuotes(
    String(
      process.env.VITE_SUPABASE_ANON_KEY ||
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
        process.env.SUPABASE_ANON_KEY ||
        ''
    )
  );
}

export function isSupabaseConfigured(): boolean {
  const url = getSupabaseUrl();
  const key = getSupabaseServiceRoleKey();
  return (url.startsWith('https://') || url.startsWith('http://')) && key.length >= 20;
}

export function getSupabaseAdminClient(): SupabaseClient | null {
  if (!isSupabaseConfigured()) return null;
  const url = getSupabaseUrl();
  const key = getSupabaseServiceRoleKey();
  const cacheKey = `${url}|${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  const state = g.__drposSupabase!;
  if (!state.client || state.clientKey !== cacheKey) {
    state.client = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    state.clientKey = cacheKey;
    state.schemaMissingUntil = 0;
    state.backoffUntil = 0;
    state.lastError = '';
  }
  return state.client;
}

export function getRealtimeTopicForUid(ownerUid: string): string {
  const hash = crypto.createHash('sha256').update(String(ownerUid || '')).digest('hex').slice(0, 24);
  return `drpos-ws-${hash}`;
}

export function isSchemaMissingError(err: unknown): boolean {
  const msg = String(
    (err && typeof err === 'object' && 'message' in err ? (err as { message?: unknown }).message : '') ||
      err ||
      ''
  ).toLowerCase();
  const code = String(
    (err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : '') || ''
  ).toUpperCase();
  return (
    code === '42P01' ||
    code === '42883' ||
    code === 'PGRST202' ||
    code === 'PGRST205' ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function') ||
    msg.includes('does not exist')
  );
}

export function isPermissionDeniedError(err: unknown): boolean {
  const msg = String(
    (err && typeof err === 'object' && 'message' in err ? (err as { message?: unknown }).message : '') ||
      err ||
      ''
  ).toLowerCase();
  const code = String(
    (err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : '') || ''
  ).toUpperCase();
  return code === '42501' || msg.includes('permission denied');
}

export type SupabaseBroadcastKind =
  | 'order'
  | 'product'
  | 'stock_log'
  | 'staff'
  | 'price'
  | 'problem_customer'
  | 'presence'
  | 'activity'
  | 'settings'
  | 'bulk';

export const GLOBAL_PROBLEM_CUSTOMERS_TOPIC = 'drpos-global-problem-customers-v1';

export async function broadcastSupabaseDelta(
  ownerUid: string,
  kind: SupabaseBroadcastKind,
  action: string,
  ids: string[] = []
): Promise<void> {
  if (!isSupabaseConfigured() || !ownerUid) return;
  const url = getSupabaseUrl();
  const key = getSupabaseServiceRoleKey();
  const topic = getRealtimeTopicForUid(ownerUid);
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 2000) : null;
  try {
    await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        messages: [
          {
            topic,
            event: 'pos_delta',
            payload: {
              kind,
              action,
              ids: ids.slice(0, 100),
              ts: Date.now(),
            },
          },
        ],
      }),
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch {
    // Non-fatal: client adaptive delta poll & local BroadcastChannel remain active
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function broadcastGlobalProblemCustomerDelta(
  action: string,
  ids: string[] = [],
  originUid = ''
): Promise<void> {
  if (!isSupabaseConfigured()) return;
  const url = getSupabaseUrl();
  const key = getSupabaseServiceRoleKey();
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 2000) : null;
  try {
    await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        messages: [
          {
            topic: GLOBAL_PROBLEM_CUSTOMERS_TOPIC,
            event: 'pos_delta',
            payload: {
              kind: 'problem_customer',
              action,
              ids: ids.slice(0, 100),
              ...(originUid ? { originUid } : {}),
              ts: Date.now(),
            },
          },
        ],
      }),
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch {
    // Non-fatal: periodic delta check / manual refresh remain active
  } finally {
    if (timer) clearTimeout(timer);
  }
}
