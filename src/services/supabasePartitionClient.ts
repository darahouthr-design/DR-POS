import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import { auth } from '../firebase';
import type {
  AdminProfile,
  Order,
  PriceRecordItem,
  PriceTier,
  ProblemCustomer,
  Product,
  SaleActivityActionType,
  SaleActivityLog,
  SalePresence,
  SaleUserPreferences,
  StaffMember,
  StockLogEntry,
  WorkspaceLicense,
  WorkspaceSettings,
} from '../types';
import {
  saveWorkspaceSettingsToMongo,
  syncOrdersToMongoBackground,
  syncStockLogsToMongoBackground,
  type MongoOrderDeleteScope,
} from './mongoPartitionClient';

type SupabaseAvailability =
  | 'unknown'
  | 'active'
  | 'schema-pending'
  | 'permission-denied'
  | 'transient-unavailable'
  | 'not-configured';

export interface SupabaseRealtimeConfig {
  url: string;
  anonKey: string;
  topic: string;
}

export interface SupabaseDeltaPayload {
  kind?: string;
  action?: string;
  ids?: string[];
  order?: Order;
  updatedProducts?: Product[];
  product?: Product;
  stockLog?: StockLogEntry;
  staff?: StaffMember;
  priceRecord?: PriceRecordItem;
  problemCustomer?: ProblemCustomer;
  deletedOrderIds?: string[];
  deletedProductIds?: string[];
  deletedStaffIds?: string[];
  deletedPriceIds?: string[];
  deletedProblemIds?: string[];
  presence?: SalePresence;
  activity?: SaleActivityLog;
  settings?: WorkspaceSettings;
  license?: WorkspaceLicense;
  originUid?: string;
  ts: number;
}

let supaState: SupabaseAvailability = 'unknown';
let supaConfigured = false;
let supaLastError = '';
let lastCheckedAt = 0;
let inFlightCheck: Promise<boolean> | null = null;
let cachedRealtimeCfg: SupabaseRealtimeConfig | null = null;
let browserSupaClient: SupabaseClient | null = null;
let browserSupaKey = '';
let activeRealtimeChannel: RealtimeChannel | null = null;
let activeRealtimeTopic = '';
let realtimeSubscribed = false;
let realtimeReconnectTimer: number | null = null;
const realtimeStatusListeners = new Set<(subscribed: boolean) => void>();

const GLOBAL_PROBLEM_CUSTOMERS_TOPIC = 'drpos-global-problem-customers-v1';
const globalProblemListeners = new Set<(ev: SupabaseDeltaPayload) => void>();
let globalProblemChannel: RealtimeChannel | null = null;
let globalProblemReconnectTimer: number | null = null;

function setRealtimeSubscribedState(next: boolean): void {
  if (realtimeSubscribed === next) return;
  realtimeSubscribed = next;
  for (const cb of realtimeStatusListeners) {
    try {
      cb(next);
    } catch {
      // Ignore listener errors
    }
  }
}

export function isSupabaseRealtimeSubscribed(): boolean {
  return realtimeSubscribed;
}

export function subscribeRealtimeStatusChange(cb: (subscribed: boolean) => void): () => void {
  realtimeStatusListeners.add(cb);
  return () => {
    realtimeStatusListeners.delete(cb);
  };
}

const RECHECK_ACTIVE_MS = 5 * 60 * 1000;
const NOT_CONFIGURED_TTL_MS = 5 * 60 * 1000;
const SCHEMA_PENDING_TTL_MS = 12 * 1000;
const PERMISSION_DENIED_TTL_MS = 12 * 1000;
const TRANSIENT_COOLDOWN_MS = 6 * 1000;
const BACKFILLED_KEY_PREFIX = 'drpos_supa_backfilled_v1_';

const localDeltaListeners = new Set<(ev: SupabaseDeltaPayload) => void>();
let localBc: BroadcastChannel | null = null;

function getLocalBc(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null;
  if (!localBc) {
    try {
      localBc = new BroadcastChannel('drpos_supabase_sync');
      localBc.onmessage = (ev) => {
        const msg = ev?.data as SupabaseDeltaPayload | undefined;
        if (!msg || typeof msg !== 'object') return;
        emitLocalDeltaListeners(msg);
      };
    } catch {
      localBc = null;
    }
  }
  return localBc;
}

function emitLocalDeltaListeners(msg: SupabaseDeltaPayload): void {
  for (const cb of localDeltaListeners) {
    try {
      cb(msg);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function publishSupabaseLocalDelta(msg: Omit<SupabaseDeltaPayload, 'ts'>): void {
  const full: SupabaseDeltaPayload = { ...msg, ts: Date.now() };
  emitLocalDeltaListeners(full);
  const bc = getLocalBc();
  if (bc) {
    try {
      bc.postMessage(full);
    } catch {
      // Ignore BroadcastChannel post errors
    }
  }
}

async function getIdTokenOrNull(forceRefresh = false): Promise<string | null> {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}

export async function ensureSupabaseAvailable(force = false): Promise<boolean> {
  const now = Date.now();
  if (!force) {
    if (supaState === 'active' && now - lastCheckedAt < RECHECK_ACTIVE_MS) {
      return true;
    }
    if (supaState === 'not-configured' && now - lastCheckedAt < NOT_CONFIGURED_TTL_MS) {
      return false;
    }
    if (supaState === 'permission-denied' && now - lastCheckedAt < PERMISSION_DENIED_TTL_MS) {
      return false;
    }
    if (supaState === 'schema-pending' && now - lastCheckedAt < SCHEMA_PENDING_TTL_MS) {
      return false;
    }
    if (supaState === 'transient-unavailable' && now - lastCheckedAt < TRANSIENT_COOLDOWN_MS) {
      return false;
    }
  }

  if (inFlightCheck) return inFlightCheck;

  inFlightCheck = (async () => {
    try {
      const tk = await getIdTokenOrNull();
      const headers: Record<string, string> = {};
      if (tk) headers.Authorization = `Bearer ${tk}`;

      const res = await fetch('/api/supabase?action=status', {
        method: 'GET',
        headers,
        cache: 'no-store',
      });
      lastCheckedAt = Date.now();

      if (!res.ok) {
        supaState = 'transient-unavailable';
        supaLastError = `HTTP ${res.status}`;
        return false;
      }
      const data = (await res.json()) as {
        configured?: boolean;
        connected?: boolean;
        schemaReady?: boolean;
        permissionDenied?: boolean;
        error?: string;
        realtime?: SupabaseRealtimeConfig;
      };

      if (!data.configured) {
        supaConfigured = false;
        supaLastError = '';
        supaState = 'not-configured';
        cachedRealtimeCfg = null;
        try {
          if (typeof window !== 'undefined') {
            window.sessionStorage?.removeItem('drpos_supa_configured_hint');
          }
        } catch {
          // Ignore storage errors
        }
        return false;
      }

      supaConfigured = true;
      try {
        if (typeof window !== 'undefined') {
          window.sessionStorage?.setItem('drpos_supa_configured_hint', '1');
        }
      } catch {
        // Ignore storage errors
      }
      supaLastError = String(data.error || '').trim();

      if (!data.schemaReady) {
        supaState = data.connected ? 'schema-pending' : 'transient-unavailable';
        return false;
      }
      if (data.permissionDenied || supaLastError.toLowerCase().includes('permission denied')) {
        supaState = 'permission-denied';
        return false;
      }
      if (!data.connected) {
        supaState = 'transient-unavailable';
        return false;
      }

      supaState = 'active';
      supaLastError = '';
      if (data.realtime?.url && data.realtime?.anonKey && data.realtime?.topic) {
        cachedRealtimeCfg = data.realtime;
      } else {
        const envUrl = String(import.meta.env?.VITE_SUPABASE_URL || '').trim();
        const envAnon = String(import.meta.env?.VITE_SUPABASE_ANON_KEY || '').trim();
        if (envUrl && envAnon && cachedRealtimeCfg?.topic) {
          cachedRealtimeCfg = { url: envUrl, anonKey: envAnon, topic: cachedRealtimeCfg.topic };
        }
      }
      return true;
    } catch (err) {
      lastCheckedAt = Date.now();
      supaState = 'transient-unavailable';
      supaLastError = err instanceof Error ? err.message : 'Supabase ping failed';
      return false;
    } finally {
      inFlightCheck = null;
    }
  })();

  return inFlightCheck;
}

export function isSupabaseActiveCached(): boolean {
  return supaState === 'active';
}

export function isSupabaseConfiguredOnServer(): boolean {
  return supaConfigured;
}

export function getSupabaseDiagnosticMessage(): string {
  const detail = supaLastError ? ` (${supaLastError})` : '';
  if (supaState === 'permission-denied') {
    return `Supabase ត្រូវបានកំណត់រួចរាល់ ប៉ុន្តែគ្មានសិទ្ធិចូលប្រើតារាង${detail}។ សូម Run កូដ GRANT ALL PRIVILEGES ON TABLE ... TO service_role ក្នុង Supabase SQL Editor ជាមុនសិន (ប្រព័ន្ធមិនប្រើកូតា Firestore ទេ)។`;
  }
  if (supaState === 'schema-pending') {
    return `Supabase ត្រូវបានកំណត់រួចរាល់ ប៉ុន្តែតារាង ឬ Schema មិនទាន់រួចរាល់${detail}។ សូម Run ឯកសារ supabase/schema.sql ក្នុង Supabase SQL Editor ជាមុនសិន។`;
  }
  return `មិនអាចភ្ជាប់ទៅ Supabase បានទេនៅពេលនេះ${detail}។ ប្រព័ន្ធបានផ្អាកការប្រើ Firestore ដើម្បីកុំឱ្យអស់កូតា សូមព្យាយាមម្ដងទៀត។`;
}

export async function ensureSupabaseOrThrowIfConfigured(): Promise<boolean> {
  if (await ensureSupabaseAvailable()) {
    return true;
  }
  if (!supaConfigured) {
    return false;
  }
  // Re-check once bypassing short cache in case SQL permissions/schema were just applied
  if (await ensureSupabaseAvailable(true)) {
    return true;
  }
  if (!supaConfigured) {
    return false;
  }
  throw new Error(getSupabaseDiagnosticMessage());
}

export function hasRealtimeClientConfig(): boolean {
  const envUrl = String(import.meta.env?.VITE_SUPABASE_URL || '').trim();
  const envAnon = String(import.meta.env?.VITE_SUPABASE_ANON_KEY || '').trim();
  return Boolean((cachedRealtimeCfg?.url || envUrl) && (cachedRealtimeCfg?.anonKey || envAnon));
}

function getBrowserRealtimeClient(url: string, anonKey: string): SupabaseClient {
  const key = `${url}|${anonKey.slice(0, 12)}`;
  if (!browserSupaClient || browserSupaKey !== key) {
    browserSupaClient = createClient(url, anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      realtime: {
        params: {
          eventsPerSecond: 20,
        },
      },
    });
    browserSupaKey = key;
  }
  return browserSupaClient;
}

function attachBrowserRealtimeChannel(url: string, anonKey: string, topic: string): void {
  const client = getBrowserRealtimeClient(url, anonKey);
  if (activeRealtimeChannel) {
    void client.removeChannel(activeRealtimeChannel).catch(() => {});
    activeRealtimeChannel = null;
  }
  setRealtimeSubscribedState(false);
  activeRealtimeTopic = topic;
  const ch = client
    .channel(topic)
    .on('broadcast', { event: 'pos_delta' }, (msg) => {
      const payload = (msg?.payload || {}) as Partial<SupabaseDeltaPayload>;
      emitLocalDeltaListeners({
        kind: payload.kind,
        action: payload.action,
        ids: Array.isArray(payload.ids) ? payload.ids : [],
        ts: Number(payload.ts) || Date.now(),
      });
    })
    .subscribe((status) => {
      if (activeRealtimeChannel !== ch) return;
      if (status === 'SUBSCRIBED') {
        if (realtimeReconnectTimer !== null && typeof window !== 'undefined') {
          window.clearTimeout(realtimeReconnectTimer);
          realtimeReconnectTimer = null;
        }
        setRealtimeSubscribedState(true);
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        setRealtimeSubscribedState(false);
        if (localDeltaListeners.size > 0 && typeof window !== 'undefined' && realtimeReconnectTimer === null) {
          realtimeReconnectTimer = window.setTimeout(() => {
            realtimeReconnectTimer = null;
            if (localDeltaListeners.size > 0 && activeRealtimeTopic) {
              attachBrowserRealtimeChannel(url, anonKey, activeRealtimeTopic);
            }
          }, 3500);
        }
      }
    });
  activeRealtimeChannel = ch;
}

export function subscribeToSupabaseRealtimeBroadcast(
  topicOverride: string | undefined,
  onDelta: (ev: SupabaseDeltaPayload) => void
): () => void {
  getLocalBc();
  localDeltaListeners.add(onDelta);

  const envUrl = String(import.meta.env?.VITE_SUPABASE_URL || '').trim();
  const envAnon = String(import.meta.env?.VITE_SUPABASE_ANON_KEY || '').trim();
  const url = cachedRealtimeCfg?.url || envUrl;
  const anonKey = cachedRealtimeCfg?.anonKey || envAnon;
  const topic = topicOverride || cachedRealtimeCfg?.topic || '';

  if (url && anonKey && topic) {
    if (topicOverride && cachedRealtimeCfg) {
      cachedRealtimeCfg = { ...cachedRealtimeCfg, topic: topicOverride };
    }
    if (!activeRealtimeChannel || activeRealtimeTopic !== topic) {
      attachBrowserRealtimeChannel(url, anonKey, topic);
    }
  }

  return () => {
    localDeltaListeners.delete(onDelta);
    if (localDeltaListeners.size === 0) {
      if (realtimeReconnectTimer !== null && typeof window !== 'undefined') {
        window.clearTimeout(realtimeReconnectTimer);
        realtimeReconnectTimer = null;
      }
      if (activeRealtimeChannel && browserSupaClient) {
        void browserSupaClient.removeChannel(activeRealtimeChannel).catch(() => {});
        activeRealtimeChannel = null;
        activeRealtimeTopic = '';
      }
      setRealtimeSubscribedState(false);
    }
  };
}

function attachGlobalProblemChannel(url: string, anonKey: string): void {
  const client = getBrowserRealtimeClient(url, anonKey);
  if (globalProblemChannel) {
    void client.removeChannel(globalProblemChannel).catch(() => {});
    globalProblemChannel = null;
  }
  const ch = client
    .channel(GLOBAL_PROBLEM_CUSTOMERS_TOPIC)
    .on('broadcast', { event: 'pos_delta' }, (msg) => {
      const payload = (msg?.payload || {}) as Partial<SupabaseDeltaPayload>;
      const ev: SupabaseDeltaPayload = {
        kind: payload.kind || 'problem_customer',
        action: payload.action,
        ids: Array.isArray(payload.ids) ? payload.ids : [],
        ...(payload.originUid ? { originUid: String(payload.originUid) } : {}),
        ts: Number(payload.ts) || Date.now(),
      };
      for (const cb of globalProblemListeners) {
        try {
          cb(ev);
        } catch {
          // Ignore listener errors
        }
      }
    })
    .subscribe((status) => {
      if (globalProblemChannel !== ch) return;
      if (status === 'SUBSCRIBED') {
        if (globalProblemReconnectTimer !== null && typeof window !== 'undefined') {
          window.clearTimeout(globalProblemReconnectTimer);
          globalProblemReconnectTimer = null;
        }
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        if (
          globalProblemListeners.size > 0 &&
          typeof window !== 'undefined' &&
          globalProblemReconnectTimer === null
        ) {
          globalProblemReconnectTimer = window.setTimeout(() => {
            globalProblemReconnectTimer = null;
            if (globalProblemListeners.size > 0) {
              attachGlobalProblemChannel(url, anonKey);
            }
          }, 3500);
        }
      }
    });
  globalProblemChannel = ch;
}

export function subscribeToGlobalProblemCustomersRealtime(
  onDelta: (ev: SupabaseDeltaPayload) => void
): () => void {
  globalProblemListeners.add(onDelta);
  const envUrl = String(import.meta.env?.VITE_SUPABASE_URL || '').trim();
  const envAnon = String(import.meta.env?.VITE_SUPABASE_ANON_KEY || '').trim();
  const url = cachedRealtimeCfg?.url || envUrl;
  const anonKey = cachedRealtimeCfg?.anonKey || envAnon;

  if (url && anonKey && !globalProblemChannel) {
    attachGlobalProblemChannel(url, anonKey);
  }

  return () => {
    globalProblemListeners.delete(onDelta);
    if (globalProblemListeners.size === 0) {
      if (globalProblemReconnectTimer !== null && typeof window !== 'undefined') {
        window.clearTimeout(globalProblemReconnectTimer);
        globalProblemReconnectTimer = null;
      }
      if (globalProblemChannel && browserSupaClient) {
        void browserSupaClient.removeChannel(globalProblemChannel).catch(() => {});
        globalProblemChannel = null;
      }
    }
  };
}

async function callSupabaseApi<T extends object>(
  action: string,
  payload: Record<string, unknown>,
  options?: { throwOnBusinessError?: boolean; keepalive?: boolean }
): Promise<(T & { ok?: boolean; configured?: boolean; error?: string }) | null> {
  const tk = await getIdTokenOrNull();
  if (!tk) return null;

  const exec = async (token: string) =>
    fetch(`/api/supabase?action=${encodeURIComponent(action)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      cache: 'no-store',
      ...(options?.keepalive ? { keepalive: true } : {}),
    });

  let res: Response | null = null;
  let lastFetchErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await exec(tk);
      if (res.status === 401) {
        const fresh = await getIdTokenOrNull(true);
        if (fresh && fresh !== tk) {
          res = await exec(fresh);
        }
      }
      if (res.status === 408 || res.status === 502 || res.status === 503 || res.status === 504) {
        if (attempt === 0 && !options?.keepalive) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
      }
      lastFetchErr = null;
      break;
    } catch (err) {
      lastFetchErr = err;
      if (attempt === 0 && !options?.keepalive) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
    }
  }

  if (!res) {
    if (options?.throwOnBusinessError && lastFetchErr) {
      throw lastFetchErr instanceof Error ? lastFetchErr : new Error(String(lastFetchErr));
    }
    return null;
  }

  const json = (await res.json().catch(() => ({}))) as T & {
    ok?: boolean;
    configured?: boolean;
    error?: string;
  };

  if (!res.ok) {
    if (res.status === 400 && options?.throwOnBusinessError && json.error) {
      throw new Error(json.error);
    }
    if (res.status === 424) {
      supaState = 'schema-pending';
      lastCheckedAt = Date.now();
    }
    if (options?.throwOnBusinessError) {
      throw new Error(json.error || `HTTP ${res.status}`);
    }
    return null;
  }

  return json;
}

export interface SupabaseBootstrapResult {
  ok: boolean;
  serverNow: string;
  workspaceDeleted: boolean;
  realtimeTopic?: string;
  settings?: WorkspaceSettings;
  license?: WorkspaceLicense;
  vaultSubAdmins?: AdminProfile[];
  products: Product[];
  orders: Order[];
  hasMoreOrders: boolean;
  staff: StaffMember[];
  priceRecords: PriceRecordItem[];
  stockLogs: StockLogEntry[];
  hasMoreStockLogs: boolean;
  problemCustomers: ProblemCustomer[];
  salePresence: SalePresence[];
  saleActivityLogs: SaleActivityLog[];
  tombstones: {
    orders: string[];
    stockLogs: string[];
    products: string[];
    staff: string[];
    priceRecords: string[];
    problemCustomers: string[];
  };
}

export async function bootstrapSupabaseWorkspace(params: {
  ordersLimit?: number;
  stockLogsLimit?: number;
  includeMonitoring?: boolean;
}): Promise<SupabaseBootstrapResult | null> {
  const available = await ensureSupabaseAvailable();
  if (!available) return null;

  const res = await callSupabaseApi<SupabaseBootstrapResult>('bootstrap', params);
  if (!res || !res.ok) return null;

  if (res.realtimeTopic && cachedRealtimeCfg) {
    cachedRealtimeCfg = { ...cachedRealtimeCfg, topic: res.realtimeTopic };
  } else if (res.realtimeTopic) {
    const envUrl = String(import.meta.env?.VITE_SUPABASE_URL || '').trim();
    const envAnon = String(import.meta.env?.VITE_SUPABASE_ANON_KEY || '').trim();
    if (envUrl && envAnon) {
      cachedRealtimeCfg = { url: envUrl, anonKey: envAnon, topic: res.realtimeTopic };
    }
  }
  return res;
}

export interface SupabaseChangesResult {
  ok: boolean;
  serverNow: string;
  workspaceDeleted: boolean;
  workspaceSettings?: WorkspaceSettings;
  workspaceLicense?: WorkspaceLicense;
  products: Product[];
  orders: Order[];
  staff: StaffMember[];
  priceRecords: PriceRecordItem[];
  stockLogs: StockLogEntry[];
  problemCustomers: ProblemCustomer[];
  salePresence: SalePresence[];
  saleActivityLogs: SaleActivityLog[];
  tombstones: {
    orders: string[];
    stockLogs: string[];
    products: string[];
    staff: string[];
    priceRecords: string[];
    problemCustomers: string[];
  };
}

export async function fetchSupabaseChanges(
  since: string,
  includeMonitoring = false,
  globalProblemSync = true
): Promise<SupabaseChangesResult | null> {
  if (!isSupabaseActiveCached()) return null;
  const res = await callSupabaseApi<SupabaseChangesResult>('changes', {
    since,
    includeMonitoring,
    globalProblemSync,
  });
  if (!res || !res.ok) return null;
  return res;
}

export async function fetchGlobalProblemCustomersSupabase(): Promise<{
  ok: boolean;
  serverNow?: string;
  problemCustomers: ProblemCustomer[];
  deletedProblemIds: string[];
}> {
  const active = await ensureSupabaseAvailable();
  if (!active) {
    return { ok: false, problemCustomers: [], deletedProblemIds: [] };
  }
  const res = await callSupabaseApi<{
    serverNow?: string;
    problemCustomers?: ProblemCustomer[];
    deletedProblemIds?: string[];
  }>('query-global-problem-customers', {});
  if (!res?.ok) {
    return { ok: false, problemCustomers: [], deletedProblemIds: [] };
  }
  return {
    ok: true,
    serverNow: res.serverNow,
    problemCustomers: Array.isArray(res.problemCustomers) ? res.problemCustomers : [],
    deletedProblemIds: Array.isArray(res.deletedProblemIds) ? res.deletedProblemIds : [],
  };
}

export async function createOrderSupabase(payload: Record<string, unknown>): Promise<{
  order: Order;
  updatedProducts: Product[];
}> {
  const res = await callSupabaseApi<{
    order?: Order;
    updatedProducts?: Product[];
  }>('create-order', payload, { throwOnBusinessError: true });

  if (!res?.ok || !res.order) {
    throw new Error('មិនអាចរក្សាទុកការបញ្ជាទិញក្នុង Supabase បានទេ។');
  }

  const updatedProducts = Array.isArray(res.updatedProducts) ? res.updatedProducts : [];
  publishSupabaseLocalDelta({
    kind: 'order',
    action: 'created',
    ids: [res.order.id],
    order: res.order,
    updatedProducts,
  });
  syncOrdersToMongoBackground([res.order]);
  return { order: res.order, updatedProducts };
}

export async function updateOrderSupabase(
  orderId: string,
  patch: Partial<Order>
): Promise<{ order?: Order; updatedProducts: Product[] }> {
  const res = await callSupabaseApi<{
    order?: Order;
    updatedProducts?: Product[];
  }>('update-order', { orderId, patch }, { throwOnBusinessError: true });

  if (!res?.ok) {
    throw new Error('មិនអាចកែប្រែការបញ្ជាទិញបានទេ។');
  }

  const updatedProducts = Array.isArray(res.updatedProducts) ? res.updatedProducts : [];
  publishSupabaseLocalDelta({
    kind: 'order',
    action: 'updated',
    ids: [orderId],
    ...(res.order ? { order: res.order } : {}),
    updatedProducts,
  });
  if (res.order) {
    syncOrdersToMongoBackground([res.order]);
  }
  return { order: res.order, updatedProducts };
}

export async function deleteOrderSupabase(
  orderId: string
): Promise<{ deleted: boolean; updatedProducts: Product[] }> {
  const res = await callSupabaseApi<{
    deleted?: boolean;
    updatedProducts?: Product[];
  }>('delete-order', { orderId }, { throwOnBusinessError: true });

  if (!res?.ok) {
    throw new Error('មិនអាចលុបការបញ្ជាទិញបានទេ។');
  }

  const updatedProducts = Array.isArray(res.updatedProducts) ? res.updatedProducts : [];
  publishSupabaseLocalDelta({
    kind: 'order',
    action: 'deleted',
    ids: [orderId],
    deletedOrderIds: [orderId],
    updatedProducts,
  });
  return { deleted: Boolean(res.deleted), updatedProducts };
}

export async function bulkDeleteOrdersSupabase(
  orderIds: string[],
  scope?: MongoOrderDeleteScope | null
): Promise<string[]> {
  const res = await callSupabaseApi<{ deletedIds?: string[] }>(
    'bulk-delete-orders',
    {
      orderIds,
      ...(scope ? { scope } : {}),
    },
    { throwOnBusinessError: true }
  );

  if (!res?.ok) {
    throw new Error('មិនអាចលុបរបាយការណ៍ជាក្រុមបានទេ។');
  }
  const deletedIds = Array.isArray(res.deletedIds) ? res.deletedIds : orderIds;
  publishSupabaseLocalDelta({
    kind: 'order',
    action: 'bulk_deleted',
    ids: deletedIds,
    deletedOrderIds: deletedIds,
  });
  return deletedIds;
}

export async function saveProductSupabase(
  payload: Partial<Product>,
  options: {
    operatorEmail?: string;
    defaultWarehouse?: string;
    defaultCategory?: string;
  }
): Promise<{ product?: Product; stockLog?: StockLogEntry }> {
  const res = await callSupabaseApi<{ product?: Product; stockLog?: StockLogEntry }>(
    'save-product',
    {
      product: payload,
      operatorEmail: options.operatorEmail || '',
      defaultWarehouse: options.defaultWarehouse || '',
      defaultCategory: options.defaultCategory || '',
    },
    { throwOnBusinessError: true }
  );

  if (!res?.ok) {
    throw new Error('មិនអាចរក្សាទុកទំនិញបានទេ។');
  }

  publishSupabaseLocalDelta({
    kind: 'product',
    action: 'saved',
    ids: res.product ? [res.product.id] : [],
    ...(res.product ? { product: res.product } : {}),
    ...(res.stockLog ? { stockLog: res.stockLog } : {}),
  });
  if (res.stockLog) {
    syncStockLogsToMongoBackground([res.stockLog]);
  }
  return { product: res.product, stockLog: res.stockLog };
}

export async function updateProductImageSupabase(
  productId: string,
  imageUrl: string
): Promise<void> {
  const res = await callSupabaseApi('update-product-image', { productId, imageUrl }, { throwOnBusinessError: true });
  if (!res?.ok) throw new Error('មិនអាចកែប្រែរូបភាពទំនិញបានទេ។');
  publishSupabaseLocalDelta({ kind: 'product', action: 'updated', ids: [productId] });
}

export async function deleteProductSupabase(productId: string): Promise<void> {
  const res = await callSupabaseApi('delete-product', { productId }, { throwOnBusinessError: true });
  if (!res?.ok) throw new Error('មិនអាចលុបទំនិញបានទេ។');
  publishSupabaseLocalDelta({
    kind: 'product',
    action: 'deleted',
    ids: [productId],
    deletedProductIds: [productId],
  });
}

export async function reorderProductsSupabase(orderedIds: string[]): Promise<void> {
  const res = await callSupabaseApi('reorder-products', { orderedIds }, { throwOnBusinessError: true });
  if (!res?.ok) throw new Error('មិនអាចតម្រៀបទំនិញបានទេ។');
  publishSupabaseLocalDelta({ kind: 'product', action: 'reordered', ids: orderedIds });
}

export async function addStockLogSupabase(
  productId: string,
  addedQuantity: number,
  operatorEmail = ''
): Promise<{ product?: Product; stockLog?: StockLogEntry }> {
  const res = await callSupabaseApi<{ product?: Product; stockLog?: StockLogEntry }>(
    'add-stock',
    { productId, addedQuantity, operatorEmail },
    { throwOnBusinessError: true }
  );
  if (!res?.ok) throw new Error('មិនអាចបន្ថែមស្តុកបានទេ។');
  publishSupabaseLocalDelta({
    kind: 'stock_log',
    action: 'added',
    ids: [productId],
    ...(res.product ? { product: res.product } : {}),
    ...(res.stockLog ? { stockLog: res.stockLog } : {}),
  });
  if (res.stockLog) {
    syncStockLogsToMongoBackground([res.stockLog]);
  }
  return { product: res.product, stockLog: res.stockLog };
}

export async function queryOrdersSupabase(params: {
  cursorCreatedAt?: string;
  datePrefix?: string;
  dateFrom?: string;
  dateTo?: string;
  paymentStatus?: 'paid' | 'unpaid' | '';
  unpaidOnly?: boolean;
  operatorEmail?: string;
  staffName?: string;
  search?: string;
  limit?: number;
}): Promise<{ usedSupabase: boolean; orders: Order[]; hasMore: boolean; nextCursor: string }> {
  if (!isSupabaseActiveCached()) {
    return { usedSupabase: false, orders: [], hasMore: false, nextCursor: '' };
  }
  const res = await callSupabaseApi<{
    orders?: Order[];
    hasMore?: boolean;
    nextCursor?: string;
  }>('query-orders', params);
  if (!res?.ok) {
    return { usedSupabase: false, orders: [], hasMore: false, nextCursor: '' };
  }
  return {
    usedSupabase: true,
    orders: Array.isArray(res.orders) ? res.orders : [],
    hasMore: Boolean(res.hasMore),
    nextCursor: String(res.nextCursor || ''),
  };
}

export async function queryStockLogsSupabase(params: {
  cursorCreatedAt?: string;
  limit?: number;
}): Promise<{ usedSupabase: boolean; stockLogs: StockLogEntry[]; hasMore: boolean; nextCursor: string }> {
  if (!isSupabaseActiveCached()) {
    return { usedSupabase: false, stockLogs: [], hasMore: false, nextCursor: '' };
  }
  const res = await callSupabaseApi<{
    stockLogs?: StockLogEntry[];
    hasMore?: boolean;
    nextCursor?: string;
  }>('query-stock-logs', params);
  if (!res?.ok) {
    return { usedSupabase: false, stockLogs: [], hasMore: false, nextCursor: '' };
  }
  return {
    usedSupabase: true,
    stockLogs: Array.isArray(res.stockLogs) ? res.stockLogs : [],
    hasMore: Boolean(res.hasMore),
    nextCursor: String(res.nextCursor || ''),
  };
}

export async function saveStaffSupabase(
  payload: Partial<StaffMember>,
  operatorEmail = ''
): Promise<StaffMember | undefined> {
  const res = await callSupabaseApi<{ staff?: StaffMember }>(
    'save-staff',
    { staff: payload, operatorEmail },
    { throwOnBusinessError: true }
  );
  if (!res?.ok) throw new Error('មិនអាចរក្សាទុកព័ត៌មានបុគ្គលិកបានទេ។');
  publishSupabaseLocalDelta({
    kind: 'staff',
    action: 'saved',
    ids: res.staff ? [res.staff.id] : [],
    ...(res.staff ? { staff: res.staff } : {}),
  });
  return res.staff;
}

export async function deleteStaffSupabase(staffId: string): Promise<void> {
  const res = await callSupabaseApi('delete-staff', { staffId }, { throwOnBusinessError: true });
  if (!res?.ok) throw new Error('មិនអាចលុបបុគ្គលិកបានទេ។');
  publishSupabaseLocalDelta({
    kind: 'staff',
    action: 'deleted',
    ids: [staffId],
    deletedStaffIds: [staffId],
  });
}

export async function savePriceRecordSupabase(
  payload: { id?: string; productName: string; imageUrl: string; prices: PriceTier[] },
  operatorEmail = ''
): Promise<PriceRecordItem | undefined> {
  const res = await callSupabaseApi<{ priceRecord?: PriceRecordItem }>(
    'save-price',
    { record: payload, operatorEmail },
    { throwOnBusinessError: true }
  );
  if (!res?.ok) throw new Error('មិនអាចរក្សាទុកតម្លៃទំនិញបានទេ។');
  publishSupabaseLocalDelta({
    kind: 'price',
    action: 'saved',
    ids: res.priceRecord ? [res.priceRecord.id] : [],
    ...(res.priceRecord ? { priceRecord: res.priceRecord } : {}),
  });
  return res.priceRecord;
}

export async function deletePriceRecordSupabase(recordId: string): Promise<void> {
  const res = await callSupabaseApi('delete-price', { recordId }, { throwOnBusinessError: true });
  if (!res?.ok) throw new Error('មិនអាចលុបតម្លៃទំនិញបានទេ។');
  publishSupabaseLocalDelta({
    kind: 'price',
    action: 'deleted',
    ids: [recordId],
    deletedPriceIds: [recordId],
  });
}

export async function addProblemCustomerSupabase(payload: {
  name: string;
  phone: string;
  note: string;
  sourceOrderId?: string;
}): Promise<ProblemCustomer | undefined> {
  const res = await callSupabaseApi<{ problemCustomer?: ProblemCustomer }>(
    'add-problem-customer',
    payload,
    { throwOnBusinessError: true }
  );
  if (!res?.ok) throw new Error('មិនអាចរក្សាទុកអតិថិជនមានបញ្ហាបានទេ។');
  publishSupabaseLocalDelta({
    kind: 'problem_customer',
    action: 'created',
    ids: res.problemCustomer ? [res.problemCustomer.id] : [],
    ...(res.problemCustomer ? { problemCustomer: res.problemCustomer } : {}),
  });
  return res.problemCustomer;
}

export async function deleteProblemCustomerSupabase(id: string): Promise<void> {
  const res = await callSupabaseApi(
    'delete-problem-customer',
    { id },
    { throwOnBusinessError: true }
  );
  if (!res?.ok) throw new Error('មិនអាចលុបអតិថិជនមានបញ្ហាបានទេ។');
  publishSupabaseLocalDelta({
    kind: 'problem_customer',
    action: 'deleted',
    ids: [id],
    deletedProblemIds: [id],
  });
}

export async function upsertSalePresenceSupabase(payload: {
  presenceId: string;
  saleName: string;
  saleKey: string;
  ownerAdminEmail: string;
  online: boolean;
  activePage: string;
  deviceType: string;
  loggedInAt: string;
}): Promise<boolean> {
  const active = await ensureSupabaseAvailable();
  if (!active) return false;
  const res = await callSupabaseApi('upsert-presence', payload);
  return Boolean(res?.ok);
}

export async function markSalePresenceOfflineSupabase(presenceId: string): Promise<boolean> {
  if (!isSupabaseActiveCached()) return false;
  const res = await callSupabaseApi(
    'upsert-presence',
    { presenceId, offlineOnly: true },
    { keepalive: true }
  );
  return Boolean(res?.ok);
}

export async function logSaleActivitySupabase(payload: {
  saleName: string;
  saleKey: string;
  ownerAdminEmail: string;
  actionType: SaleActivityActionType;
  targetId?: string;
  orderNumber?: string;
  customerName?: string;
  amount?: number;
  summary: string;
}): Promise<boolean> {
  const active = await ensureSupabaseAvailable();
  if (!active) return false;
  const res = await callSupabaseApi('log-activity', payload);
  return Boolean(res?.ok);
}

export async function purgeExpiredLogsSupabase(
  kind: 'stockLogs' | 'activityLogs',
  days = 30
): Promise<{ usedSupabase: boolean; deletedCount: number; deletedIds: string[] }> {
  const active = await ensureSupabaseAvailable();
  if (!active) {
    return { usedSupabase: false, deletedCount: 0, deletedIds: [] };
  }
  const res = await callSupabaseApi<{ deletedCount?: number; deletedIds?: string[] }>(
    'purge-expired-logs',
    { kind, days }
  );
  if (!res?.ok) {
    return { usedSupabase: false, deletedCount: 0, deletedIds: [] };
  }
  return {
    usedSupabase: true,
    deletedCount: Number(res.deletedCount || 0),
    deletedIds: Array.isArray(res.deletedIds) ? res.deletedIds : [],
  };
}

export async function backfillWorkspaceToSupabaseOnce(
  uid: string,
  snapshot: {
    products: Product[];
    orders: Order[];
    staff: StaffMember[];
    priceRecords: PriceRecordItem[];
    stockLogs: StockLogEntry[];
    problemCustomers: ProblemCustomer[];
  }
): Promise<boolean> {
  if (!uid || typeof window === 'undefined') return false;
  const totalCount =
    snapshot.products.length +
    snapshot.orders.length +
    snapshot.staff.length +
    snapshot.priceRecords.length +
    snapshot.stockLogs.length +
    snapshot.problemCustomers.length;
  if (totalCount === 0) return false;

  const key = `${BACKFILLED_KEY_PREFIX}${uid}`;
  try {
    if (window.localStorage.getItem(key) === '1') return false;
  } catch {
    // Ignore storage access errors
  }

  const active = await ensureSupabaseAvailable();
  if (!active) return false;

  const res = await callSupabaseApi('backfill', snapshot);
  if (!res?.ok) return false;

  try {
    window.localStorage.setItem(key, '1');
  } catch {
    // Ignore storage access errors
  }
  return true;
}

export async function deleteWorkspaceFromSupabaseSync(): Promise<boolean> {
  const active = await ensureSupabaseAvailable();
  if (!active) return true;
  const res = await callSupabaseApi('delete-workspace', {});
  return Boolean(res?.ok);
}

export async function saveWorkspaceSettingsSupabase(params: {
  ownerEmail: string;
  settings?: WorkspaceSettings | null;
  license?: WorkspaceLicense | null;
}): Promise<boolean> {
  if (!params.settings && !params.license) return false;
  const active = await ensureSupabaseAvailable();
  if (active) {
    const res = await callSupabaseApi<{
      supabaseSaved?: boolean;
      mongoSaved?: boolean;
      settings?: WorkspaceSettings;
      license?: WorkspaceLicense;
    }>(
      'save-settings',
      {
        ownerEmail: params.ownerEmail,
        ...(params.settings ? { settings: params.settings } : {}),
        ...(params.license ? { license: params.license } : {}),
      },
      { throwOnBusinessError: true }
    );
    if (res?.ok) {
      publishSupabaseLocalDelta({
        kind: 'settings',
        action: 'updated',
        ...(res?.settings
          ? { settings: res.settings }
          : params.settings
            ? { settings: params.settings }
            : {}),
        ...(res?.license
          ? { license: res.license }
          : params.license
            ? { license: params.license }
            : {}),
      });
      return true;
    }
    throw new Error(res?.error || 'មិនអាចរក្សាទុកការកំណត់ទៅ Supabase បានទេ។');
  }

  if (isSupabaseConfiguredOnServer()) {
    throw new Error(getSupabaseDiagnosticMessage());
  }

  const saved = await saveWorkspaceSettingsToMongo(
    params.ownerEmail,
    params.settings,
    params.license
  ).catch(() => false);
  if (saved) {
    publishSupabaseLocalDelta({
      kind: 'settings',
      action: 'updated',
      ...(params.settings ? { settings: params.settings } : {}),
      ...(params.license ? { license: params.license } : {}),
    });
  }
  return saved;
}

export async function saveSalePreferencesSupabase(params: {
  ownerEmail: string;
  saleName: string;
  preferences: Partial<SaleUserPreferences>;
}): Promise<{ ok: boolean; preferences?: SaleUserPreferences; settings?: WorkspaceSettings }> {
  const active = await ensureSupabaseAvailable();
  if (!active) return { ok: false };
  const res = await callSupabaseApi<{
    preferences?: SaleUserPreferences;
    settings?: WorkspaceSettings;
  }>('save-sale-preferences', params);
  if (!res?.ok) return { ok: false };
  if (res.settings) {
    publishSupabaseLocalDelta({
      kind: 'settings',
      action: 'updated',
      settings: res.settings,
    });
  }
  return {
    ok: true,
    ...(res.preferences ? { preferences: res.preferences } : {}),
    ...(res.settings ? { settings: res.settings } : {}),
  };
}
