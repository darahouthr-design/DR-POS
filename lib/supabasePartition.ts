import crypto from 'crypto';
import type {
  AdminProfile,
  Order,
  OrderItem,
  PriceRecordItem,
  PriceTier,
  ProblemCustomer,
  Product,
  SaleActivityActionType,
  SaleActivityLog,
  SalePresence,
  SaleProfile,
  SaleUserPreferences,
  StaffMember,
  StockLogEntry,
  WorkspaceLicense,
  WorkspaceSettings,
} from '../src/types.js';
import {
  DEFAULT_TELEGRAM_URL,
  normalizeEmail,
  readVaultState,
  syncWorkspaceRegistryToVault,
  type ApiResult,
} from './developerRegistry.js';
import {
  getMongoDb,
  loadWorkspaceSettingsFromMongoDirect,
  sanitizeWorkspaceLicenseForPartition,
  sanitizeWorkspaceSettingsForPartition,
  saveWorkspaceSettingsToMongoDirect,
  verifyFirebaseIdToken,
  type FirebaseVerifiedUser,
} from './mongoPartition.js';
import {
  broadcastGlobalProblemCustomerDelta,
  broadcastSupabaseDelta,
  getRealtimeTopicForUid,
  getSupabaseAdminClient,
  getSupabaseGlobalState,
  getSupabasePublicAnonKey,
  getSupabaseServiceRoleKey,
  getSupabaseUrl,
  isPermissionDeniedError,
  isSchemaMissingError,
  isSupabaseConfigured,
  type SupabaseGlobalState,
} from './supabaseClient.js';

export {
  broadcastSupabaseDelta,
  getRealtimeTopicForUid,
  getSupabaseAdminClient,
  getSupabasePublicAnonKey,
  getSupabaseServiceRoleKey,
  getSupabaseUrl,
  isSupabaseConfigured,
};

interface SupabaseCallerScope {
  isWarehouse: boolean;
  forbidden: boolean;
  targetUid: string;
  forcedOperatorEmail: string;
  masterEmail: string;
}

const g = globalThis as typeof globalThis & {
  __drposSupabase?: SupabaseGlobalState;
};
getSupabaseGlobalState();

const SCOPE_CACHE_TTL_MS = 60 * 1000;
const SCHEMA_RETRY_COOLDOWN_MS = 30 * 1000;
const TRANSIENT_BACKOFF_MS = 8 * 1000;
const LOG_RETENTION_DAYS = 30;
const WS_SETTINGS_CONFIG_PREFIX = 'ws_settings_';

function getSettingsConfigDocId(uid: string): string {
  return `${WS_SETTINGS_CONFIG_PREFIX}${String(uid || '').trim()}`;
}

function parseIsoMs(raw: unknown): number {
  if (!raw) return 0;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : 0;
}

function cleanStaffNameDisplay(raw: unknown): string {
  return String(raw || '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeStaffKey(raw: unknown): string {
  return cleanStaffNameDisplay(raw).toLowerCase();
}

interface WorkspaceSettingsBundle {
  source: 'ws' | 'cfg' | 'mongo';
  ownerEmail: string;
  settings?: WorkspaceSettings;
  license?: WorkspaceLicense;
  updatedAt: string;
  updatedAtMs: number;
}

function extractBundleFromWsRow(
  rawRow: unknown,
  fallbackEmail: string
): WorkspaceSettingsBundle | null {
  if (!rawRow || typeof rawRow !== 'object') return null;
  const row = rawRow as {
    owner_email?: unknown;
    settings?: unknown;
    license?: unknown;
    updated_at?: unknown;
    server_updated_at?: unknown;
  };
  const ownerEmail = normalizeEmail(row.owner_email || fallbackEmail);
  const settings =
    row.settings && typeof row.settings === 'object'
      ? sanitizeWorkspaceSettingsForPartition(row.settings, ownerEmail)
      : undefined;
  const license =
    row.license && typeof row.license === 'object'
      ? sanitizeWorkspaceLicenseForPartition(row.license)
      : undefined;
  if (!settings && !license) return null;
  const updatedAt = String(row.updated_at || row.server_updated_at || '');
  const updatedAtMs = Math.max(parseIsoMs(row.updated_at), parseIsoMs(row.server_updated_at));
  return {
    source: 'ws',
    ownerEmail,
    ...(settings ? { settings } : {}),
    ...(license ? { license } : {}),
    updatedAt,
    updatedAtMs,
  };
}

function extractBundleFromSysCfgRow(
  rawRow: unknown,
  fallbackEmail: string
): WorkspaceSettingsBundle | null {
  if (!rawRow || typeof rawRow !== 'object') return null;
  const row = rawRow as {
    state?: unknown;
    updated_at?: unknown;
    server_updated_at?: unknown;
  };
  const stateObj =
    row.state && typeof row.state === 'object' ? (row.state as Record<string, unknown>) : null;
  if (!stateObj) return null;
  const ownerEmail = normalizeEmail(stateObj.ownerEmail || fallbackEmail);
  const settings =
    stateObj.settings && typeof stateObj.settings === 'object'
      ? sanitizeWorkspaceSettingsForPartition(stateObj.settings, ownerEmail)
      : undefined;
  const license =
    stateObj.license && typeof stateObj.license === 'object'
      ? sanitizeWorkspaceLicenseForPartition(stateObj.license)
      : undefined;
  if (!settings && !license) return null;
  const updatedAt = String(stateObj.updatedAt || row.updated_at || row.server_updated_at || '');
  const updatedAtMs = Math.max(
    parseIsoMs(stateObj.updatedAt),
    parseIsoMs(row.updated_at),
    parseIsoMs(row.server_updated_at)
  );
  return {
    source: 'cfg',
    ownerEmail,
    ...(settings ? { settings } : {}),
    ...(license ? { license } : {}),
    updatedAt,
    updatedAtMs,
  };
}

function extractBundleFromMongoDoc(
  mongoDoc: {
    settings?: WorkspaceSettings;
    license?: WorkspaceLicense;
    ownerEmail?: string;
    updatedAt?: string;
  } | null,
  fallbackEmail: string
): WorkspaceSettingsBundle | null {
  if (!mongoDoc || (!mongoDoc.settings && !mongoDoc.license)) return null;
  const ownerEmail = normalizeEmail(mongoDoc.ownerEmail || fallbackEmail);
  const updatedAt = String(mongoDoc.updatedAt || '');
  return {
    source: 'mongo',
    ownerEmail,
    ...(mongoDoc.settings ? { settings: mongoDoc.settings } : {}),
    ...(mongoDoc.license ? { license: mongoDoc.license } : {}),
    updatedAt,
    updatedAtMs: parseIsoMs(updatedAt),
  };
}

function pickNewestWorkspaceBundle(bundles: Array<WorkspaceSettingsBundle | null>): {
  settings?: WorkspaceSettings;
  settingsSource?: WorkspaceSettingsBundle['source'];
  settingsUpdatedAtMs: number;
  license?: WorkspaceLicense;
  licenseUpdatedAtMs: number;
  ownerEmail: string;
} {
  const sourcePriority: Record<WorkspaceSettingsBundle['source'], number> = {
    ws: 3,
    cfg: 2,
    mongo: 1,
  };
  const valid = bundles
    .filter((b): b is WorkspaceSettingsBundle => Boolean(b))
    .sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      return sourcePriority[b.source] - sourcePriority[a.source];
    });

  let settings: WorkspaceSettings | undefined;
  let settingsSource: WorkspaceSettingsBundle['source'] | undefined;
  let settingsUpdatedAtMs = 0;
  let license: WorkspaceLicense | undefined;
  let licenseUpdatedAtMs = 0;
  let ownerEmail = '';

  for (const b of valid) {
    if (!ownerEmail && b.ownerEmail) ownerEmail = b.ownerEmail;
    if (!settings && b.settings) {
      settings = b.settings;
      settingsSource = b.source;
      settingsUpdatedAtMs = b.updatedAtMs;
    }
    if (b.license) {
      if (!license) {
        license = b.license;
        licenseUpdatedAtMs = b.updatedAtMs;
      } else {
        const curDevAt = String(license.developerUpdatedAt || '');
        const candDevAt = String(b.license.developerUpdatedAt || '');
        if (candDevAt > curDevAt) {
          license = b.license;
          licenseUpdatedAtMs = b.updatedAtMs;
        }
      }
    }
  }

  return {
    ...(settings ? { settings } : {}),
    ...(settingsSource ? { settingsSource } : {}),
    settingsUpdatedAtMs,
    ...(license ? { license } : {}),
    licenseUpdatedAtMs,
    ownerEmail,
  };
}

async function persistWorkspaceSettingsToSupabaseTables(
  client: NonNullable<ReturnType<typeof getSupabaseAdminClient>>,
  params: {
    uid: string;
    ownerEmail: string;
    settings?: WorkspaceSettings;
    license?: WorkspaceLicense;
    nowIso: string;
  }
): Promise<{
  supabaseSaved: boolean;
  wsSaved: boolean;
  cfgSaved: boolean;
  errorMessage: string;
}> {
  const upsertRow: Record<string, unknown> = {
    owner_uid: params.uid,
    owner_email: params.ownerEmail,
    updated_at: params.nowIso,
    server_updated_at: params.nowIso,
  };
  if (params.settings !== undefined) {
    upsertRow.settings = params.settings;
  }
  if (params.license !== undefined) {
    upsertRow.license = params.license;
  }

  const cfgState: Record<string, unknown> = {
    ownerUid: params.uid,
    ownerEmail: params.ownerEmail,
    updatedAt: params.nowIso,
  };
  if (params.settings !== undefined) {
    cfgState.settings = params.settings;
  }
  if (params.license !== undefined) {
    cfgState.license = params.license;
  }

  const [wsRes, cfgRes] = await Promise.all([
    client.from('drpos_workspace_settings').upsert(upsertRow, { onConflict: 'owner_uid' }),
    client.from('drpos_system_config').upsert(
      {
        id: getSettingsConfigDocId(params.uid),
        state: cfgState,
        updated_at: params.nowIso,
        server_updated_at: params.nowIso,
      },
      { onConflict: 'id' }
    ),
  ]);

  const wsSaved = !wsRes.error;
  const cfgSaved = !cfgRes.error;
  const supabaseSaved = wsSaved || cfgSaved;
  const errorMessage = wsRes.error?.message || cfgRes.error?.message || '';
  return { supabaseSaved, wsSaved, cfgSaved, errorMessage };
}

function makeDocId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function roundUsd(value: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 10000) / 10000;
}

function normalizePhone(raw: string): string {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (digits.startsWith('855') && digits.length > 8) return `0${digits.slice(3)}`;
  if (digits.startsWith('82') && digits.length > 9) return `0${digits.slice(2)}`;
  return digits;
}

function formatDateLocal(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatTimeLocal(d: Date): string {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function extractDrposBusinessError(err: unknown): string | null {
  const msg = String(
    (err && typeof err === 'object' && 'message' in err ? (err as { message?: unknown }).message : '') ||
      err ||
      ''
  );
  const idx = msg.indexOf('DRPOS_ERR:');
  if (idx >= 0) {
    return msg.slice(idx + 'DRPOS_ERR:'.length).split('\n')[0].trim();
  }
  return null;
}

async function resolveSupabaseCallerScope(
  user: FirebaseVerifiedUser
): Promise<SupabaseCallerScope> {
  const scopeCache = g.__drposSupabase!.scopeCache!;
  const cached = scopeCache.get(user.uid);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.scope as SupabaseCallerScope;
  }

  let resolved: SupabaseCallerScope = {
    isWarehouse: false,
    forbidden: false,
    targetUid: user.uid,
    forcedOperatorEmail: '',
    masterEmail: normalizeEmail(user.email),
  };

  try {
    const vault = await readVaultState();
    const whMap = vault.warehouseEmails || {};
    const emailKey = normalizeEmail(user.email);
    const byEmail = emailKey ? whMap[emailKey] : undefined;
    const whRec =
      byEmail ||
      Object.values(whMap).find(
        (rec) => rec && (rec.uid === user.uid || (emailKey && normalizeEmail(rec.email) === emailKey))
      );
    if (whRec) {
      const masterEm = normalizeEmail(whRec.masterEmail);
      const forcedOp = normalizeEmail(whRec.assignedAdminEmail || masterEm) || masterEm;
      resolved = {
        isWarehouse: true,
        forbidden: whRec.active === false || !whRec.masterUid,
        targetUid: String(whRec.masterUid || '').trim(),
        forcedOperatorEmail: forcedOp,
        masterEmail: masterEm,
      };
    }
  } catch {
    // Fallback to direct owner scope
  }

  scopeCache.set(user.uid, {
    scope: resolved,
    expiresAt: Date.now() + SCOPE_CACHE_TTL_MS,
  });
  return resolved;
}

function rowToProduct(row: Record<string, unknown>): Product {
  const op = normalizeEmail(row.operator_email || '');
  return {
    id: String(row.id || ''),
    name: String(row.name || ''),
    imageUrl: String(row.image_url || ''),
    costPrice: Number(row.cost_price || 0),
    sellingPrice: Number(row.selling_price || 0),
    promotion: Number(row.promotion || 0),
    stock: Math.max(0, Math.floor(Number(row.stock) || 0)),
    barcode: String(row.barcode || ''),
    category: String(row.category || ''),
    warehouse: String(row.warehouse || ''),
    sortOrder: Number(row.sort_order || 0),
    updatedAt: String(row.updated_at || ''),
    ...(op ? { operatorEmail: op } : {}),
  };
}

function rowToOrder(row: Record<string, unknown>): Order {
  const rawItems = Array.isArray(row.items) ? (row.items as Record<string, unknown>[]) : [];
  const items: OrderItem[] = rawItems.map((it) => ({
    productId: String(it.productId || ''),
    productName: String(it.productName || ''),
    quantity: Math.max(0, Number(it.quantity) || 0),
    unitPrice: Number(it.unitPrice || 0),
    ...(it.catalogUnitPrice !== undefined
      ? { catalogUnitPrice: Number(it.catalogUnitPrice || 0) }
      : {}),
    costPrice: Number(it.costPrice || 0),
    warehouse: String(it.warehouse || ''),
  }));
  return {
    id: String(row.id || ''),
    orderNumber: String(row.order_number || ''),
    date: String(row.date || ''),
    time: String(row.time || ''),
    createdAt: String(row.created_at || ''),
    customerName: String(row.customer_name || ''),
    customerPhone: String(row.customer_phone || ''),
    customerAddress: String(row.customer_address || ''),
    storeName: String(row.store_name || ''),
    groupName: String(row.group_name || ''),
    staffName: String(row.staff_name || ''),
    warehouse: String(row.warehouse || ''),
    paymentStatus: row.payment_status === 'unpaid' ? 'unpaid' : 'paid',
    dueDate: String(row.due_date || ''),
    note: String(row.note || ''),
    items,
    ...(row.subtotal_amount !== undefined && row.subtotal_amount !== null
      ? { subtotalAmount: Number(row.subtotal_amount || 0) }
      : {}),
    discountType: row.discount_type === 'percent' ? 'percent' : 'amount',
    discountValue: Number(row.discount_value || 0),
    discountAmount: Number(row.discount_amount || 0),
    totalAmount: Number(row.total_amount || 0),
    totalCost: Number(row.total_cost || 0),
    createdByEmail: normalizeEmail(row.created_by_email || ''),
    operatorEmail: normalizeEmail(row.operator_email || ''),
  };
}

function rowToStaff(row: Record<string, unknown>): StaffMember {
  const op = normalizeEmail(row.operator_email || '');
  return {
    id: String(row.id || ''),
    name: String(row.name || ''),
    photoUrl: String(row.photo_url || ''),
    position: String(row.position || ''),
    phone: String(row.phone || ''),
    address: String(row.address || ''),
    createdAt: String(row.created_at || ''),
    ...(op ? { operatorEmail: op } : {}),
  };
}

function rowToPriceRecord(row: Record<string, unknown>): PriceRecordItem {
  const op = normalizeEmail(row.operator_email || '');
  const prices = Array.isArray(row.prices) ? (row.prices as PriceTier[]) : [];
  return {
    id: String(row.id || ''),
    productName: String(row.product_name || ''),
    imageUrl: String(row.image_url || ''),
    prices,
    updatedAt: String(row.updated_at || ''),
    ...(op ? { operatorEmail: op } : {}),
  };
}

function rowToStockLog(row: Record<string, unknown>): StockLogEntry {
  const op = normalizeEmail(row.operator_email || '');
  return {
    id: String(row.id || ''),
    productId: String(row.product_id || ''),
    productName: String(row.product_name || ''),
    addedQuantity: Math.max(0, Math.floor(Number(row.added_quantity) || 0)),
    previousStock: Math.max(0, Math.floor(Number(row.previous_stock) || 0)),
    newStock: Math.max(0, Math.floor(Number(row.new_stock) || 0)),
    warehouse: String(row.warehouse || ''),
    date: String(row.date || ''),
    createdAt: String(row.created_at || ''),
    ...(op ? { operatorEmail: op } : {}),
  };
}

function rowToProblemCustomer(row: Record<string, unknown>): ProblemCustomer {
  const phone = String(row.phone || '');
  const ownerUid = String(row.owner_uid || '').trim();
  return {
    id: String(row.id || ''),
    ...(ownerUid ? { ownerUid } : {}),
    name: String(row.name || ''),
    phone,
    normalizedPhone: String(row.normalized_phone || normalizePhone(phone)),
    note: String(row.note || ''),
    sourceOrderId: row.source_order_id ? String(row.source_order_id) : undefined,
    createdAt: String(row.created_at || ''),
  };
}

function rowToSalePresence(row: Record<string, unknown>): SalePresence {
  const srvTs = row.server_updated_at ? Date.parse(String(row.server_updated_at)) : NaN;
  const serverUpdatedMs = Number.isFinite(srvTs) && srvTs > 0 ? srvTs : undefined;
  return {
    id: String(row.id || ''),
    ownerUid: String(row.owner_uid || ''),
    saleName: String(row.sale_name || ''),
    saleKey: String(row.sale_key || ''),
    ownerAdminEmail: normalizeEmail(row.owner_admin_email || ''),
    online: Boolean(row.online),
    activePage: String(row.active_page || 'dashboard'),
    deviceType: String(row.device_type || 'desktop'),
    loggedInAt: String(row.logged_in_at || ''),
    lastSeenAt: String(row.last_seen_at || ''),
    ...(serverUpdatedMs ? { serverUpdatedMs } : {}),
  };
}

function rowToSaleActivityLog(row: Record<string, unknown>): SaleActivityLog {
  const validActions = new Set<SaleActivityActionType>([
    'order_created',
    'order_updated',
    'payment_updated',
    'order_deleted',
    'orders_bulk_deleted',
    'problem_customer_added',
  ]);
  const rawAction = String(row.action_type || 'order_created') as SaleActivityActionType;
  const srvTs = row.server_created_at ? Date.parse(String(row.server_created_at)) : NaN;
  const serverCreatedMs = Number.isFinite(srvTs) && srvTs > 0 ? srvTs : undefined;
  return {
    id: String(row.id || ''),
    ownerUid: String(row.owner_uid || ''),
    saleName: String(row.sale_name || ''),
    saleKey: String(row.sale_key || ''),
    ownerAdminEmail: normalizeEmail(row.owner_admin_email || ''),
    actionType: validActions.has(rawAction) ? rawAction : 'order_created',
    ...(row.target_id ? { targetId: String(row.target_id) } : {}),
    ...(row.order_number ? { orderNumber: String(row.order_number) } : {}),
    ...(row.customer_name ? { customerName: String(row.customer_name) } : {}),
    ...(row.amount !== null && row.amount !== undefined && Number.isFinite(Number(row.amount))
      ? { amount: Number(row.amount) }
      : {}),
    summary: String(row.summary || ''),
    createdAt: String(row.created_at || ''),
    ...(serverCreatedMs ? { serverCreatedMs } : {}),
  };
}

function zeroOutProductPrices(p: Product): Product {
  return {
    ...p,
    costPrice: 0,
    sellingPrice: 0,
    promotion: 0,
  };
}

function zeroOutOrderPrices(o: Order): Order {
  return {
    ...o,
    items: (o.items || []).map((it) => ({
      productId: it.productId,
      productName: it.productName,
      quantity: it.quantity,
      unitPrice: 0,
      catalogUnitPrice: 0,
      costPrice: 0,
      warehouse: it.warehouse,
    })),
    subtotalAmount: 0,
    discountType: 'amount',
    discountValue: 0,
    discountAmount: 0,
    totalAmount: 0,
    totalCost: 0,
  };
}

function matchesOperatorScope(
  itemOpEmail: string | undefined,
  createdByEmail: string | undefined,
  targetOp: string,
  masterEmail: string
): boolean {
  if (!targetOp) return true;
  const op = normalizeEmail(itemOpEmail || '') || normalizeEmail(createdByEmail || '') || masterEmail;
  return op === targetOp;
}

async function mirrorOrdersToMongoNonBlocking(
  ownerUid: string,
  orders: Order[],
  deleteIds: string[] = []
): Promise<void> {
  try {
    const db = await getMongoDb();
    if (!db) return;
    const ordersCol = db.collection('drpos_orders');
    const tombstonesCol = db.collection('drpos_tombstones');
    const nowIso = new Date().toISOString();

    if (deleteIds.length > 0) {
      await Promise.all([
        ordersCol.deleteMany({ ownerUid, id: { $in: deleteIds } }),
        tombstonesCol.bulkWrite(
          deleteIds.map((docId) => ({
            updateOne: {
              filter: { ownerUid, kind: 'order', docId },
              update: {
                $set: {
                  ownerUid,
                  kind: 'order',
                  docId,
                  deletedAt: nowIso,
                  expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
                },
              },
              upsert: true,
            },
          })),
          { ordered: false }
        ),
      ]).catch(() => {});
    }

    if (orders.length > 0) {
      await ordersCol
        .bulkWrite(
          orders.map((ord) => ({
            updateOne: {
              filter: { ownerUid, id: ord.id },
              update: {
                $set: {
                  ownerUid,
                  ...ord,
                  staffName: cleanStaffNameDisplay(ord.staffName),
                  staffNameLower: normalizeStaffKey(ord.staffName),
                  createdByEmail: normalizeEmail(ord.createdByEmail || ''),
                  operatorEmail: normalizeEmail(ord.operatorEmail || ord.createdByEmail || ''),
                  syncedAt: nowIso,
                },
              },
              upsert: true,
            },
          })),
          { ordered: false }
        )
        .catch(() => {});
    }
  } catch {
    // Non-fatal: client mongoPartitionClient queue remains as secondary guarantee
  }
}

async function mirrorStockLogsToMongoNonBlocking(
  ownerUid: string,
  logs: StockLogEntry[],
  deleteIds: string[] = []
): Promise<void> {
  try {
    const db = await getMongoDb();
    if (!db) return;
    const stockCol = db.collection('drpos_stock_logs');
    const nowIso = new Date().toISOString();

    if (deleteIds.length > 0) {
      await stockCol.deleteMany({ ownerUid, id: { $in: deleteIds } }).catch(() => {});
    }
    if (logs.length > 0) {
      await stockCol
        .bulkWrite(
          logs.map((l) => ({
            updateOne: {
              filter: { ownerUid, id: l.id },
              update: {
                $set: {
                  ownerUid,
                  ...l,
                  operatorEmail: normalizeEmail(l.operatorEmail || ''),
                  syncedAt: nowIso,
                },
              },
              upsert: true,
            },
          })),
          { ordered: false }
        )
        .catch(() => {});
    }
  } catch {
    // Non-fatal
  }
}

export async function fetchSupabaseWarehouseMirrorDirect(
  masterUid: string
): Promise<{ products: Product[]; orders: Order[] } | null> {
  const client = getSupabaseAdminClient();
  if (!client || (g.__drposSupabase?.schemaMissingUntil || 0) > Date.now()) {
    return null;
  }
  try {
    const [prodRes, ordRes] = await Promise.all([
      client
        .from('drpos_products')
        .select('*')
        .eq('owner_uid', masterUid)
        .order('sort_order', { ascending: true })
        .limit(1500),
      client
        .from('drpos_orders')
        .select('*')
        .eq('owner_uid', masterUid)
        .order('created_at', { ascending: false })
        .limit(400),
    ]);
    if (prodRes.error || ordRes.error) {
      if (isSchemaMissingError(prodRes.error || ordRes.error)) {
        g.__drposSupabase!.schemaMissingUntil = Date.now() + SCHEMA_RETRY_COOLDOWN_MS;
      }
      return null;
    }
    return {
      products: (prodRes.data || []).map((r) => rowToProduct(r as Record<string, unknown>)),
      orders: (ordRes.data || []).map((r) => rowToOrder(r as Record<string, unknown>)),
    };
  } catch {
    return null;
  }
}

export async function runSupabaseStatus(
  headers?: Record<string, string | string[] | undefined>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) {
    return {
      status: 200,
      body: {
        configured: false,
        connected: false,
        schemaReady: false,
        realtimeEnabled: false,
        mode: 'firestore-mongodb-only',
      },
    };
  }

  const client = getSupabaseAdminClient();
  if (!client) {
    return {
      status: 200,
      body: {
        configured: false,
        connected: false,
        schemaReady: false,
        realtimeEnabled: false,
        mode: 'firestore-mongodb-only',
      },
    };
  }

  const started = Date.now();
  const anonKey = getSupabasePublicAnonKey();
  const url = getSupabaseUrl();

  let realtimeTopic = '';
  if (headers) {
    const user = await verifyFirebaseIdToken(headers).catch(() => null);
    if (user) {
      const scope = await resolveSupabaseCallerScope(user);
      if (scope.targetUid && !scope.forbidden) {
        realtimeTopic = getRealtimeTopicForUid(scope.targetUid);
      }
    }
  }

  try {
    const [prodPing, wsPing, cfgPing] = await Promise.all([
      client.from('drpos_products').select('id').limit(1),
      client.from('drpos_workspace_settings').select('owner_uid').limit(1),
      client.from('drpos_system_config').select('id').limit(1),
    ]);
    const { error } = prodPing;
    const workspaceSettingsReady = !wsPing.error;
    const workspaceSettingsError = wsPing.error?.message || '';
    const systemConfigReady = !cfgPing.error;
    const systemConfigError = cfgPing.error?.message || '';

    if (error) {
      const missing = isSchemaMissingError(error);
      const permDenied = !missing && isPermissionDeniedError(error);
      if (missing) {
        g.__drposSupabase!.schemaMissingUntil = Date.now() + SCHEMA_RETRY_COOLDOWN_MS;
      }
      g.__drposSupabase!.lastError = error.message;
      return {
        status: 200,
        body: {
          configured: true,
          connected: missing,
          schemaReady: !missing,
          permissionDenied: permDenied,
          workspaceSettingsReady,
          ...(workspaceSettingsError ? { workspaceSettingsError } : {}),
          systemConfigReady,
          ...(systemConfigError ? { systemConfigError } : {}),
          realtimeEnabled: Boolean(!missing && !permDenied && anonKey && url),
          mode: missing
            ? 'supabase-schema-pending'
            : permDenied
            ? 'supabase-permission-denied'
            : 'firestore-fallback',
          error: error.message,
        },
      };
    }

    g.__drposSupabase!.schemaMissingUntil = 0;
    g.__drposSupabase!.backoffUntil = 0;
    return {
      status: 200,
      body: {
        configured: true,
        connected: true,
        schemaReady: true,
        workspaceSettingsReady,
        ...(workspaceSettingsError ? { workspaceSettingsError } : {}),
        systemConfigReady,
        ...(systemConfigError ? { systemConfigError } : {}),
        realtimeEnabled: Boolean(anonKey && url),
        ...(anonKey && url && realtimeTopic
          ? {
              realtime: {
                url,
                anonKey,
                topic: realtimeTopic,
              },
            }
          : {}),
        mode: 'tri-tier-firestore-supabase-mongodb',
        latencyMs: Date.now() - started,
      },
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        configured: true,
        connected: false,
        schemaReady: false,
        realtimeEnabled: false,
        mode: 'firestore-fallback',
        error: err instanceof Error ? err.message : 'Supabase ping failed',
      },
    };
  }
}

export async function runSupabaseBootstrap(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) {
    return { status: 200, body: { configured: false, ok: false } };
  }
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  }
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.forbidden || !scope.targetUid) {
    return { status: 403, body: { error: 'Warehouse manager access is disabled' } };
  }

  const client = getSupabaseAdminClient();
  if (!client) {
    return { status: 503, body: { configured: true, ok: false, error: 'Supabase client unavailable' } };
  }

  const uid = scope.targetUid;
  const ordersLimit = Math.min(200, Math.max(20, Number(payload.ordersLimit) || 40));
  const stockLogsLimit = Math.min(80, Math.max(15, Number(payload.stockLogsLimit) || 30));
  const includeMonitoring = Boolean(payload.includeMonitoring) && !scope.isWarehouse;
  const serverNow = new Date().toISOString();

  const [
    productsRes,
    ordersRes,
    staffRes,
    pricesRes,
    stockLogsRes,
    problemsRes,
    tombstonesRes,
    presenceRes,
    activityRes,
    wsSettingsRes,
    sysCfgSettingsRes,
    mongoWsFallback,
    vaultSnapshot,
  ] = await Promise.all([
    client
      .from('drpos_products')
      .select('*')
      .eq('owner_uid', uid)
      .order('sort_order', { ascending: true })
      .limit(2000),
    client
      .from('drpos_orders')
      .select('*')
      .eq('owner_uid', uid)
      .order('created_at', { ascending: false })
      .limit(ordersLimit + 1),
    scope.isWarehouse
      ? Promise.resolve({ data: [], error: null })
      : client.from('drpos_staff').select('*').eq('owner_uid', uid).limit(500),
    scope.isWarehouse
      ? Promise.resolve({ data: [], error: null })
      : client.from('drpos_price_records').select('*').eq('owner_uid', uid).limit(1000),
    scope.isWarehouse
      ? Promise.resolve({ data: [], error: null })
      : client
          .from('drpos_stock_logs')
          .select('*')
          .eq('owner_uid', uid)
          .order('created_at', { ascending: false })
          .limit(stockLogsLimit + 1),
    scope.isWarehouse
      ? Promise.resolve({ data: [], error: null })
      : client
          .from('drpos_problem_customers')
          .select('*')
          .eq('owner_uid', uid)
          .order('created_at', { ascending: false })
          .limit(500),
    client
      .from('drpos_tombstones')
      .select('kind, doc_id')
      .eq('owner_uid', uid)
      .limit(2000),
    includeMonitoring
      ? client.from('drpos_sale_presence').select('*').eq('owner_uid', uid).limit(200)
      : Promise.resolve({ data: [], error: null }),
    includeMonitoring
      ? client
          .from('drpos_sale_activity_logs')
          .select('*')
          .eq('owner_uid', uid)
          .order('created_at', { ascending: false })
          .limit(120)
      : Promise.resolve({ data: [], error: null }),
    scope.isWarehouse
      ? Promise.resolve({ data: null, error: null })
      : client.from('drpos_workspace_settings').select('*').eq('owner_uid', uid).maybeSingle(),
    scope.isWarehouse
      ? Promise.resolve({ data: null, error: null })
      : client
          .from('drpos_system_config')
          .select('id, state, updated_at, server_updated_at')
          .eq('id', getSettingsConfigDocId(uid))
          .maybeSingle(),
    scope.isWarehouse
      ? Promise.resolve(null)
      : loadWorkspaceSettingsFromMongoDirect(uid).catch(() => null),
    scope.isWarehouse ? Promise.resolve(null) : readVaultState().catch(() => null),
  ]);

  const firstErr =
    productsRes.error ||
    ordersRes.error ||
    staffRes.error ||
    pricesRes.error ||
    stockLogsRes.error ||
    problemsRes.error;

  if (firstErr) {
    const schemaMissing = isSchemaMissingError(firstErr);
    if (schemaMissing) {
      g.__drposSupabase!.schemaMissingUntil = Date.now() + SCHEMA_RETRY_COOLDOWN_MS;
    }
    return {
      status: schemaMissing ? 424 : 500,
      body: {
        configured: true,
        ok: false,
        schemaReady: !schemaMissing,
        error: firstErr.message,
      },
    };
  }

  let products = (productsRes.data || []).map((r) => rowToProduct(r as Record<string, unknown>));
  const rawOrders = (ordersRes.data || []).map((r) => rowToOrder(r as Record<string, unknown>));
  const hasMoreOrders = rawOrders.length > ordersLimit;
  let orders = rawOrders.slice(0, ordersLimit);

  if (scope.isWarehouse) {
    products = products
      .filter((p) =>
        matchesOperatorScope(p.operatorEmail, undefined, scope.forcedOperatorEmail, scope.masterEmail)
      )
      .map(zeroOutProductPrices);
    orders = orders
      .filter((o) =>
        matchesOperatorScope(
          o.operatorEmail,
          o.createdByEmail,
          scope.forcedOperatorEmail,
          scope.masterEmail
        )
      )
      .map(zeroOutOrderPrices);
  }

  const rawLogs = (stockLogsRes.data || []).map((r) => rowToStockLog(r as Record<string, unknown>));
  const hasMoreStockLogs = rawLogs.length > stockLogsLimit;
  const stockLogs = rawLogs.slice(0, stockLogsLimit);

  const deletedOrderIds: string[] = [];
  const deletedStockLogIds: string[] = [];
  const deletedProductIds: string[] = [];
  const deletedStaffIds: string[] = [];
  const deletedPriceIds: string[] = [];
  const deletedProblemIds: string[] = [];
  let workspaceDeleted = false;

  for (const t of (tombstonesRes.data || []) as Array<{ kind?: string; doc_id?: string }>) {
    const docId = String(t.doc_id || '').trim();
    if (!docId) continue;
    if (t.kind === 'order') deletedOrderIds.push(docId);
    else if (t.kind === 'stock_log') deletedStockLogIds.push(docId);
    else if (t.kind === 'product') deletedProductIds.push(docId);
    else if (t.kind === 'staff') deletedStaffIds.push(docId);
    else if (t.kind === 'price_record') deletedPriceIds.push(docId);
    else if (t.kind === 'problem_customer') deletedProblemIds.push(docId);
    else if (t.kind === 'workspace') workspaceDeleted = true;
  }

  const delOrdSet = new Set(deletedOrderIds);
  const delStkSet = new Set(deletedStockLogIds);

  let bootSettings: WorkspaceSettings | undefined;
  let bootLicense: WorkspaceLicense | undefined;
  const vaultSubAdmins: AdminProfile[] = [];

  if (!scope.isWarehouse) {
    const callerEmail = normalizeEmail(user.email || scope.masterEmail);
    const wsBundle = !wsSettingsRes.error
      ? extractBundleFromWsRow(wsSettingsRes.data, callerEmail)
      : null;
    const cfgBundle = !sysCfgSettingsRes.error
      ? extractBundleFromSysCfgRow(sysCfgSettingsRes.data, callerEmail)
      : null;
    const mongoBundle = extractBundleFromMongoDoc(mongoWsFallback, callerEmail);
    const picked = pickNewestWorkspaceBundle([wsBundle, cfgBundle, mongoBundle]);

    if (picked.settings) {
      bootSettings = picked.settings;
    }
    if (picked.license) {
      bootLicense = picked.license;
    }

    const hasSavedSupabaseSettingsRow = Boolean(wsBundle?.settings || cfgBundle?.settings);

    if (vaultSnapshot) {
      const masterRec = vaultSnapshot.masterAdmins?.[callerEmail];
      if (masterRec) {
        const vaultLic: WorkspaceLicense = {
          trialStartedAt: masterRec.trialStartedAt || '',
          expireAt: masterRec.expireAt || '',
          planType: masterRec.planType === 'paid' ? 'paid' : 'trial',
          telegramUrl: vaultSnapshot.telegramUrl || DEFAULT_TELEGRAM_URL,
          developerUpdatedAt: masterRec.developerUpdatedAt || '',
        };
        if (
          !bootLicense ||
          (vaultLic.developerUpdatedAt &&
            (!bootLicense.developerUpdatedAt ||
              vaultLic.developerUpdatedAt >= bootLicense.developerUpdatedAt))
        ) {
          bootLicense = vaultLic;
        } else if (vaultSnapshot.telegramUrl && bootLicense.telegramUrl !== vaultSnapshot.telegramUrl) {
          bootLicense = {
            ...bootLicense,
            telegramUrl: vaultSnapshot.telegramUrl,
          };
        }
      }
      if (callerEmail) {
        vaultSubAdmins.push({
          id: 'adm-master',
          name:
            String(masterRec?.displayName || '').trim() ||
            callerEmail.split('@')[0] ||
            'Admin',
          email: callerEmail,
          isMaster: true,
          createdAt: masterRec?.trialStartedAt || new Date().toISOString(),
        });
        for (const sa of Object.values(vaultSnapshot.subAdminEmails || {})) {
          if (!sa) continue;
          const saEmail = normalizeEmail(sa.email);
          if (!saEmail || saEmail === callerEmail) continue;
          if (normalizeEmail(sa.masterEmail) !== callerEmail) continue;
          vaultSubAdmins.push({
            id: `adm-${saEmail}`,
            name: String(sa.name || saEmail.split('@')[0] || 'Admin').trim(),
            email: saEmail,
            createdAt: String(sa.createdAt || new Date().toISOString()),
          });
        }
      }
      // Only merge vaultSubAdmins when neither Supabase settings store has a saved settings row yet
      if (!hasSavedSupabaseSettingsRow && bootSettings && vaultSubAdmins.length > 0) {
        const existingMap = new Map<string, AdminProfile>();
        for (const adm of bootSettings.adminProfiles || []) {
          const em = normalizeEmail(adm.email);
          if (em) existingMap.set(em, adm);
        }
        let mergedChanged = false;
        for (const vsa of vaultSubAdmins) {
          const em = normalizeEmail(vsa.email);
          if (em && !existingMap.has(em)) {
            existingMap.set(em, vsa);
            mergedChanged = true;
          }
        }
        if (mergedChanged) {
          bootSettings = {
            ...bootSettings,
            adminProfiles: Array.from(existingMap.values()).slice(0, 100),
          };
        }
      }
    }

    // Reconcile/backfill newest settings/license back into both Supabase stores if either store is missing or stale
    const needsWsBackfill =
      !wsSettingsRes.error &&
      Boolean(
        (bootSettings &&
          (!wsBundle?.settings || picked.settingsUpdatedAtMs > (wsBundle?.updatedAtMs || 0))) ||
          (bootLicense &&
            (!wsBundle?.license || picked.licenseUpdatedAtMs > (wsBundle?.updatedAtMs || 0)))
      );
    const needsCfgBackfill =
      !sysCfgSettingsRes.error &&
      Boolean(
        (bootSettings &&
          (!cfgBundle?.settings || picked.settingsUpdatedAtMs > (cfgBundle?.updatedAtMs || 0))) ||
          (bootLicense &&
            (!cfgBundle?.license || picked.licenseUpdatedAtMs > (cfgBundle?.updatedAtMs || 0)))
      );
    if ((needsWsBackfill || needsCfgBackfill) && (bootSettings || bootLicense)) {
      await persistWorkspaceSettingsToSupabaseTables(client, {
        uid,
        ownerEmail: picked.ownerEmail || callerEmail,
        ...(bootSettings ? { settings: bootSettings } : {}),
        ...(bootLicense ? { license: bootLicense } : {}),
        nowIso: serverNow,
      }).catch(() => null);
    }
  }

  let finalProblemsRows = (problemsRes.data || []) as Array<Record<string, unknown>>;
  if (!scope.isWarehouse && bootSettings?.problemCustomersRealtimeSync !== false) {
    const [globalProbsRes, globalProbsTombRes] = await Promise.all([
      client
        .from('drpos_problem_customers')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(1000),
      client
        .from('drpos_tombstones')
        .select('doc_id')
        .eq('kind', 'problem_customer')
        .limit(1000),
    ]);
    if (!globalProbsRes.error && Array.isArray(globalProbsRes.data)) {
      finalProblemsRows = globalProbsRes.data as Array<Record<string, unknown>>;
    }
    if (!globalProbsTombRes.error && Array.isArray(globalProbsTombRes.data)) {
      const seenProbTomb = new Set(deletedProblemIds);
      for (const row of globalProbsTombRes.data as Array<{ doc_id?: string }>) {
        const docId = String(row.doc_id || '').trim();
        if (docId && !seenProbTomb.has(docId)) {
          seenProbTomb.add(docId);
          deletedProblemIds.push(docId);
        }
      }
    }
  }

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      schemaReady: true,
      serverNow,
      workspaceDeleted,
      realtimeTopic: getRealtimeTopicForUid(uid),
      ...(bootSettings ? { settings: bootSettings } : {}),
      ...(bootLicense ? { license: bootLicense } : {}),
      ...(vaultSubAdmins.length > 0 ? { vaultSubAdmins } : {}),
      products,
      orders: orders.filter((o) => !delOrdSet.has(o.id)),
      hasMoreOrders,
      staff: (staffRes.data || []).map((r) => rowToStaff(r as Record<string, unknown>)),
      priceRecords: (pricesRes.data || []).map((r) =>
        rowToPriceRecord(r as Record<string, unknown>)
      ),
      stockLogs: stockLogs.filter((l) => !delStkSet.has(l.id)),
      hasMoreStockLogs,
      problemCustomers: finalProblemsRows.map((r) => rowToProblemCustomer(r)),
      salePresence: (presenceRes.data || []).map((r) =>
        rowToSalePresence(r as Record<string, unknown>)
      ),
      saleActivityLogs: (activityRes.data || []).map((r) =>
        rowToSaleActivityLog(r as Record<string, unknown>)
      ),
      tombstones: {
        orders: deletedOrderIds,
        stockLogs: deletedStockLogIds,
        products: deletedProductIds,
        staff: deletedStaffIds,
        priceRecords: deletedPriceIds,
        problemCustomers: deletedProblemIds,
      },
    },
  };
}

export async function runSupabaseChanges(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) {
    return { status: 200, body: { configured: false, ok: false } };
  }
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  }
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.forbidden || !scope.targetUid) {
    return { status: 403, body: { error: 'Warehouse manager access is disabled' } };
  }
  const client = getSupabaseAdminClient();
  if (!client) {
    return { status: 503, body: { configured: true, ok: false } };
  }

  const uid = scope.targetUid;
  const rawSince = String(payload.since || '').trim();
  const parsedSinceMs = rawSince ? Date.parse(rawSince) : NaN;
  const sinceIso = Number.isFinite(parsedSinceMs)
    ? new Date(parsedSinceMs - 1500).toISOString()
    : new Date(Date.now() - 60_000).toISOString();
  const includeMonitoring = Boolean(payload.includeMonitoring) && !scope.isWarehouse;
  const allowGlobalProblems = !scope.isWarehouse && payload.globalProblemSync !== false;
  const serverNow = new Date().toISOString();

  const [
    productsRes,
    ordersRes,
    staffRes,
    pricesRes,
    stockLogsRes,
    problemsRes,
    tombstonesRes,
    globalProbTombRes,
    presenceRes,
    activityRes,
    wsSettingsRes,
    sysCfgSettingsRes,
  ] = await Promise.all([
    client
      .from('drpos_products')
      .select('*')
      .eq('owner_uid', uid)
      .gte('server_updated_at', sinceIso)
      .limit(500),
    client
      .from('drpos_orders')
      .select('*')
      .eq('owner_uid', uid)
      .gte('server_updated_at', sinceIso)
      .order('created_at', { ascending: false })
      .limit(120),
    scope.isWarehouse
      ? Promise.resolve({ data: [], error: null })
      : client
          .from('drpos_staff')
          .select('*')
          .eq('owner_uid', uid)
          .gte('server_updated_at', sinceIso)
          .limit(200),
    scope.isWarehouse
      ? Promise.resolve({ data: [], error: null })
      : client
          .from('drpos_price_records')
          .select('*')
          .eq('owner_uid', uid)
          .gte('server_updated_at', sinceIso)
          .limit(300),
    scope.isWarehouse
      ? Promise.resolve({ data: [], error: null })
      : client
          .from('drpos_stock_logs')
          .select('*')
          .eq('owner_uid', uid)
          .gte('server_updated_at', sinceIso)
          .order('created_at', { ascending: false })
          .limit(80),
    scope.isWarehouse
      ? Promise.resolve({ data: [], error: null })
      : allowGlobalProblems
      ? client
          .from('drpos_problem_customers')
          .select('*')
          .gte('server_updated_at', sinceIso)
          .order('created_at', { ascending: false })
          .limit(300)
      : client
          .from('drpos_problem_customers')
          .select('*')
          .eq('owner_uid', uid)
          .gte('server_updated_at', sinceIso)
          .limit(200),
    client
      .from('drpos_tombstones')
      .select('kind, doc_id')
      .eq('owner_uid', uid)
      .gte('deleted_at', sinceIso)
      .limit(1000),
    allowGlobalProblems
      ? client
          .from('drpos_tombstones')
          .select('doc_id')
          .eq('kind', 'problem_customer')
          .gte('deleted_at', sinceIso)
          .limit(300)
      : Promise.resolve({ data: [], error: null }),
    includeMonitoring
      ? client
          .from('drpos_sale_presence')
          .select('*')
          .eq('owner_uid', uid)
          .gte('server_updated_at', sinceIso)
          .limit(200)
      : Promise.resolve({ data: [], error: null }),
    includeMonitoring
      ? client
          .from('drpos_sale_activity_logs')
          .select('*')
          .eq('owner_uid', uid)
          .gte('server_created_at', sinceIso)
          .order('created_at', { ascending: false })
          .limit(120)
      : Promise.resolve({ data: [], error: null }),
    scope.isWarehouse
      ? Promise.resolve({ data: null, error: null })
      : client
          .from('drpos_workspace_settings')
          .select('*')
          .eq('owner_uid', uid)
          .gte('server_updated_at', sinceIso)
          .maybeSingle(),
    scope.isWarehouse
      ? Promise.resolve({ data: null, error: null })
      : client
          .from('drpos_system_config')
          .select('id, state, updated_at, server_updated_at')
          .eq('id', getSettingsConfigDocId(uid))
          .gte('server_updated_at', sinceIso)
          .maybeSingle(),
  ]);

  if (productsRes.error || ordersRes.error) {
    return {
      status: 500,
      body: { configured: true, ok: false, error: (productsRes.error || ordersRes.error)?.message },
    };
  }

  let products = (productsRes.data || []).map((r) => rowToProduct(r as Record<string, unknown>));
  let orders = (ordersRes.data || []).map((r) => rowToOrder(r as Record<string, unknown>));
  if (scope.isWarehouse) {
    products = products
      .filter((p) =>
        matchesOperatorScope(p.operatorEmail, undefined, scope.forcedOperatorEmail, scope.masterEmail)
      )
      .map(zeroOutProductPrices);
    orders = orders
      .filter((o) =>
        matchesOperatorScope(
          o.operatorEmail,
          o.createdByEmail,
          scope.forcedOperatorEmail,
          scope.masterEmail
        )
      )
      .map(zeroOutOrderPrices);
  }

  const tombstones = {
    orders: [] as string[],
    stockLogs: [] as string[],
    products: [] as string[],
    staff: [] as string[],
    priceRecords: [] as string[],
    problemCustomers: [] as string[],
  };
  let workspaceDeleted = false;

  for (const t of (tombstonesRes.data || []) as Array<{ kind?: string; doc_id?: string }>) {
    const docId = String(t.doc_id || '').trim();
    if (!docId) continue;
    if (t.kind === 'order') tombstones.orders.push(docId);
    else if (t.kind === 'stock_log') tombstones.stockLogs.push(docId);
    else if (t.kind === 'product') tombstones.products.push(docId);
    else if (t.kind === 'staff') tombstones.staff.push(docId);
    else if (t.kind === 'price_record') tombstones.priceRecords.push(docId);
    else if (t.kind === 'problem_customer') tombstones.problemCustomers.push(docId);
    else if (t.kind === 'workspace') workspaceDeleted = true;
  }

  let workspaceSettings: WorkspaceSettings | undefined;
  let workspaceLicense: WorkspaceLicense | undefined;
  if (!scope.isWarehouse) {
    const rowEmail = normalizeEmail(user.email || scope.masterEmail);
    const wsDelta = !wsSettingsRes.error
      ? extractBundleFromWsRow(wsSettingsRes.data, rowEmail)
      : null;
    const cfgDelta = !sysCfgSettingsRes.error
      ? extractBundleFromSysCfgRow(sysCfgSettingsRes.data, rowEmail)
      : null;
    const pickedDelta = pickNewestWorkspaceBundle([wsDelta, cfgDelta]);
    workspaceSettings = pickedDelta.settings;
    workspaceLicense = pickedDelta.license;
  }

  const effectiveGlobalProblems =
    allowGlobalProblems &&
    !(workspaceSettings && workspaceSettings.problemCustomersRealtimeSync === false);

  if (effectiveGlobalProblems && !globalProbTombRes.error && Array.isArray(globalProbTombRes.data)) {
    const seenProb = new Set(tombstones.problemCustomers);
    for (const row of globalProbTombRes.data as Array<{ doc_id?: string }>) {
      const docId = String(row.doc_id || '').trim();
      if (docId && !seenProb.has(docId)) {
        seenProb.add(docId);
        tombstones.problemCustomers.push(docId);
      }
    }
  }

  const mappedProblemCustomers = (problemsRes.data || [])
    .map((r) => rowToProblemCustomer(r as Record<string, unknown>))
    .filter((c) => effectiveGlobalProblems || !c.ownerUid || c.ownerUid === uid);

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      serverNow,
      workspaceDeleted,
      ...(workspaceSettings ? { workspaceSettings } : {}),
      ...(workspaceLicense ? { workspaceLicense } : {}),
      products,
      orders,
      staff: (staffRes.data || []).map((r) => rowToStaff(r as Record<string, unknown>)),
      priceRecords: (pricesRes.data || []).map((r) =>
        rowToPriceRecord(r as Record<string, unknown>)
      ),
      stockLogs: (stockLogsRes.data || []).map((r) =>
        rowToStockLog(r as Record<string, unknown>)
      ),
      problemCustomers: mappedProblemCustomers,
      salePresence: (presenceRes.data || []).map((r) =>
        rowToSalePresence(r as Record<string, unknown>)
      ),
      saleActivityLogs: (activityRes.data || []).map((r) =>
        rowToSaleActivityLog(r as Record<string, unknown>)
      ),
      tombstones,
    },
  };
}

export async function runSupabaseCreateOrder(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) {
    return { status: 200, body: { configured: false, ok: false } };
  }
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  if (rawItems.length === 0) {
    return { status: 400, body: { error: 'កន្ត្រកទំនិញទទេ! សូមជ្រើសរើសទំនិញជាមុនសិន។' } };
  }

  const customerNameClean = String(payload.customerName || '').trim().slice(0, 200);
  const customerPhoneClean = String(payload.customerPhone || '').trim().slice(0, 64);
  const customerAddressClean = String(payload.customerAddress || '').trim().slice(0, 500);
  const storeNameClean = String(payload.storeName || '').trim().slice(0, 120);
  const groupNameClean = String(payload.groupName || '').trim().slice(0, 120);

  if (
    !customerNameClean ||
    !customerPhoneClean ||
    !customerAddressClean ||
    !storeNameClean ||
    !groupNameClean
  ) {
    return {
      status: 400,
      body: {
        error:
          'មិនអនុញ្ញាតឱ្យបញ្ជាទិញជាដាច់ខាត៖ សូមបំពេញ ឈ្មោះអតិថិជន, លេខទូរស័ព្ទ, អាសយដ្ឋាន, ឈ្មោះហាង និង ឈ្មោះ Groups ជាមុនសិន!',
      },
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const dateStamp = `${String(now.getFullYear()).slice(-2)}${String(
    now.getMonth() + 1
  ).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const uniqSuffix = crypto.randomUUID().replace(/-/g, '').slice(0, 5).toUpperCase();
  const orderId = makeDocId('ord');
  const orderNumber = `DR-${dateStamp}-${uniqSuffix}`;
  const createdByEmail = normalizeEmail(payload.createdByEmail || user.email);
  const operatorEmail = normalizeEmail(payload.operatorEmail || createdByEmail);

  const { data, error } = await client.rpc('create_pos_order_atomic', {
    p_owner_uid: user.uid,
    p_order_id: orderId,
    p_order_number: orderNumber,
    p_date: String(payload.date || formatDateLocal(now)).slice(0, 32),
    p_time: String(payload.time || formatTimeLocal(now)).slice(0, 32),
    p_created_at: nowIso,
    p_customer_name: customerNameClean,
    p_customer_phone: customerPhoneClean,
    p_customer_address: customerAddressClean,
    p_store_name: storeNameClean,
    p_group_name: groupNameClean,
    p_staff_name: cleanStaffNameDisplay(payload.staffName).slice(0, 120),
    p_default_warehouse: String(payload.defaultWarehouse || '').trim().slice(0, 120),
    p_payment_status: payload.paymentStatus === 'unpaid' ? 'unpaid' : 'paid',
    p_due_date: String(payload.dueDate || '').trim().slice(0, 32),
    p_note: String(payload.note || '').trim().slice(0, 1000),
    p_items: rawItems,
    p_discount_type: payload.discountType === 'percent' ? 'percent' : 'amount',
    p_discount_value: Math.max(0, Number(payload.discountValue) || 0),
    p_created_by_email: createdByEmail,
    p_operator_email: operatorEmail,
  });

  if (error) {
    const bizMsg = extractDrposBusinessError(error);
    if (bizMsg) {
      return { status: 400, body: { error: bizMsg } };
    }
    return {
      status: isSchemaMissingError(error) ? 424 : 500,
      body: { error: error.message },
    };
  }

  const resObj = (data || {}) as { order?: Order; updatedProducts?: Product[] };
  const createdOrder = resObj.order;
  const updatedProducts = Array.isArray(resObj.updatedProducts) ? resObj.updatedProducts : [];

  if (createdOrder) {
    void broadcastSupabaseDelta(user.uid, 'order', 'created', [createdOrder.id]);
    void mirrorOrdersToMongoNonBlocking(user.uid, [createdOrder]);
  }

  return {
    status: 200,
    body: {
      ok: true,
      order: createdOrder,
      updatedProducts,
    },
  };
}

export async function runSupabaseUpdateOrder(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const orderId = String(payload.orderId || '').trim();
  if (!orderId) return { status: 400, body: { error: 'Order ID is required' } };
  const rawPatch =
    payload.patch && typeof payload.patch === 'object' && !Array.isArray(payload.patch)
      ? (payload.patch as Record<string, unknown>)
      : {};
  const patch: Record<string, unknown> = { ...rawPatch };
  if (typeof patch.staffName === 'string') {
    patch.staffName = cleanStaffNameDisplay(patch.staffName).slice(0, 120);
  }

  const nowIso = new Date().toISOString();
  const { data, error } = await client.rpc('update_pos_order_atomic', {
    p_owner_uid: user.uid,
    p_order_id: orderId,
    p_now_iso: nowIso,
    p_patch: patch,
  });

  if (error) {
    const bizMsg = extractDrposBusinessError(error);
    if (bizMsg) return { status: 400, body: { error: bizMsg } };
    return { status: 500, body: { error: error.message } };
  }

  const resObj = (data || {}) as { order?: Order; updatedProducts?: Product[] };
  if (resObj.order) {
    void broadcastSupabaseDelta(user.uid, 'order', 'updated', [orderId]);
    void mirrorOrdersToMongoNonBlocking(user.uid, [resObj.order]);
  }

  return {
    status: 200,
    body: {
      ok: true,
      order: resObj.order,
      updatedProducts: Array.isArray(resObj.updatedProducts) ? resObj.updatedProducts : [],
    },
  };
}

export async function runSupabaseDeleteOrder(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const orderId = String(payload.orderId || '').trim();
  if (!orderId) return { status: 400, body: { error: 'Order ID is required' } };

  const nowIso = new Date().toISOString();
  const { data, error } = await client.rpc('delete_pos_order_atomic', {
    p_owner_uid: user.uid,
    p_order_id: orderId,
    p_now_iso: nowIso,
  });

  if (error) return { status: 500, body: { error: error.message } };

  const resObj = (data || {}) as { deleted?: boolean; updatedProducts?: Product[] };
  void broadcastSupabaseDelta(user.uid, 'order', 'deleted', [orderId]);
  await mirrorOrdersToMongoNonBlocking(user.uid, [], [orderId]);

  return {
    status: 200,
    body: {
      ok: true,
      deleted: Boolean(resObj.deleted),
      updatedProducts: Array.isArray(resObj.updatedProducts) ? resObj.updatedProducts : [],
    },
  };
}

export async function runSupabaseBulkDeleteOrders(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const explicitIds = Array.isArray(payload.orderIds)
    ? Array.from(new Set(payload.orderIds.map((v) => String(v || '').trim()).filter(Boolean)))
    : [];

  const delScope =
    payload.scope && typeof payload.scope === 'object' && !Array.isArray(payload.scope)
      ? (payload.scope as Record<string, unknown>)
      : null;

  const deletedSet = new Set<string>(explicitIds);

  if (explicitIds.length > 0) {
    for (let i = 0; i < explicitIds.length; i += 500) {
      const chunk = explicitIds.slice(i, i + 500);
      await client
        .from('drpos_orders')
        .delete()
        .eq('owner_uid', user.uid)
        .in('id', chunk);
    }
  }

  if (delScope) {
    const targetOp = normalizeEmail(delScope.operatorEmail || '');
    const targetStaff = normalizeStaffKey(delScope.staffName || '');
    const isMaster = Boolean(delScope.isMasterAdmin);
    if (targetOp || targetStaff || isMaster) {
      let query = client
        .from('drpos_orders')
        .select('id, operator_email, created_by_email, staff_name_lower')
        .eq('owner_uid', user.uid)
        .limit(1000);
      if (targetStaff) {
        query = query.eq('staff_name_lower', targetStaff);
      }
      const { data: candidates } = await query;
      const extraIds: string[] = [];
      for (const row of (candidates || []) as Array<{
        id: string;
        operator_email?: string;
        created_by_email?: string;
      }>) {
        const ordOp = normalizeEmail(row.operator_email || row.created_by_email || '');
        const opMatches = !targetOp || ordOp === targetOp || (isMaster && !ordOp);
        if (opMatches && row.id) {
          extraIds.push(row.id);
          deletedSet.add(row.id);
        }
      }
      for (let i = 0; i < extraIds.length; i += 500) {
        const chunk = extraIds.slice(i, i + 500);
        await client
          .from('drpos_orders')
          .delete()
          .eq('owner_uid', user.uid)
          .in('id', chunk);
      }
    }
  }

  const allDeleted = Array.from(deletedSet);
  const expiresIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const nowIso = new Date().toISOString();
  for (let i = 0; i < allDeleted.length; i += 500) {
    const chunk = allDeleted.slice(i, i + 500);
    await client.from('drpos_tombstones').upsert(
      chunk.map((docId) => ({
        owner_uid: user.uid,
        kind: 'order',
        doc_id: docId,
        deleted_at: nowIso,
        expires_at: expiresIso,
      })),
      { onConflict: 'owner_uid,kind,doc_id' }
    );
  }

  void broadcastSupabaseDelta(user.uid, 'order', 'bulk_deleted', allDeleted);
  return {
    status: 200,
    body: { ok: true, deletedIds: allDeleted },
  };
}

export async function runSupabaseSaveProduct(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const rawProd =
    payload.product && typeof payload.product === 'object'
      ? (payload.product as Partial<Product>)
      : (payload as Partial<Product>);
  const name = String(rawProd.name || '').trim().slice(0, 200);
  if (!name) return { status: 400, body: { error: 'សូមបញ្ចូលឈ្មោះទំនិញ។' } };

  const now = new Date();
  const nowIso = now.toISOString();
  const cleanStock = Math.max(0, Math.floor(Number(rawProd.stock) || 0));
  const cleanCost = Math.max(0, Number(rawProd.costPrice) || 0);
  const cleanSell = Math.max(0, Number(rawProd.sellingPrice) || 0);
  const cleanPromo = Math.max(0, Number(rawProd.promotion) || 0);
  const cleanOp = normalizeEmail(payload.operatorEmail || rawProd.operatorEmail || '');

  let savedRow: Record<string, unknown> | null = null;
  let createdLog: StockLogEntry | null = null;

  if (rawProd.id) {
    const cleanId = String(rawProd.id).trim();
    const { data: prevRow } = await client
      .from('drpos_products')
      .select('*')
      .eq('owner_uid', user.uid)
      .eq('id', cleanId)
      .maybeSingle();

    const prevStock = prevRow ? Math.max(0, Math.floor(Number(prevRow.stock) || 0)) : 0;
    const prevSort = prevRow ? Number(prevRow.sort_order || 0) : Number(rawProd.sortOrder || 0);
    const nextWarehouse = String(
      rawProd.warehouse ?? prevRow?.warehouse ?? ''
    )
      .trim()
      .slice(0, 120);

    const { data, error } = await client
      .from('drpos_products')
      .upsert(
        {
          owner_uid: user.uid,
          id: cleanId,
          name,
          image_url: String(rawProd.imageUrl ?? prevRow?.image_url ?? '').slice(0, 2000),
          cost_price: cleanCost,
          selling_price: cleanSell,
          promotion: cleanPromo,
          stock: cleanStock,
          barcode: String(rawProd.barcode ?? prevRow?.barcode ?? '').trim().slice(0, 120),
          category: String(rawProd.category ?? prevRow?.category ?? '').trim().slice(0, 120),
          warehouse: nextWarehouse,
          sort_order: prevSort,
          operator_email: normalizeEmail(prevRow?.operator_email || cleanOp),
          updated_at: nowIso,
          server_updated_at: nowIso,
        },
        { onConflict: 'owner_uid,id' }
      )
      .select()
      .single();

    if (error) return { status: 500, body: { error: error.message } };
    savedRow = data as Record<string, unknown>;

    const delta = cleanStock - (prevRow ? prevStock : 0);
    if (delta > 0) {
      const logId = makeDocId('stk');
      createdLog = {
        id: logId,
        productId: cleanId,
        productName: name,
        addedQuantity: delta,
        previousStock: prevRow ? prevStock : 0,
        newStock: cleanStock,
        warehouse: nextWarehouse,
        date: `${formatDateLocal(now)} ${formatTimeLocal(now)}`,
        createdAt: nowIso,
        ...(cleanOp ? { operatorEmail: cleanOp } : {}),
      };
    }
  } else {
    const newId = makeDocId('prd');
    const { data: maxRow } = await client
      .from('drpos_products')
      .select('sort_order')
      .eq('owner_uid', user.uid)
      .order('sort_order', { ascending: false })
      .limit(1)
      .maybeSingle();
    const maxSort = maxRow ? Number(maxRow.sort_order || 0) : -1;
    const warehouse = String(rawProd.warehouse || payload.defaultWarehouse || '')
      .trim()
      .slice(0, 120);
    const category = String(rawProd.category || payload.defaultCategory || 'ទូទៅ')
      .trim()
      .slice(0, 120);

    const { data, error } = await client
      .from('drpos_products')
      .insert({
        owner_uid: user.uid,
        id: newId,
        name,
        image_url: String(rawProd.imageUrl || '').slice(0, 2000),
        cost_price: cleanCost,
        selling_price: cleanSell,
        promotion: cleanPromo,
        stock: cleanStock,
        barcode: String(rawProd.barcode || '').trim().slice(0, 120),
        category,
        warehouse,
        sort_order: maxSort + 1,
        operator_email: cleanOp,
        updated_at: nowIso,
        server_updated_at: nowIso,
      })
      .select()
      .single();

    if (error) return { status: 500, body: { error: error.message } };
    savedRow = data as Record<string, unknown>;

    if (cleanStock > 0) {
      const logId = makeDocId('stk');
      createdLog = {
        id: logId,
        productId: newId,
        productName: name,
        addedQuantity: cleanStock,
        previousStock: 0,
        newStock: cleanStock,
        warehouse,
        date: `${formatDateLocal(now)} ${formatTimeLocal(now)}`,
        createdAt: nowIso,
        ...(cleanOp ? { operatorEmail: cleanOp } : {}),
      };
    }
  }

  if (createdLog) {
    await client.from('drpos_stock_logs').insert({
      owner_uid: user.uid,
      id: createdLog.id,
      product_id: createdLog.productId,
      product_name: createdLog.productName,
      added_quantity: createdLog.addedQuantity,
      previous_stock: createdLog.previousStock,
      new_stock: createdLog.newStock,
      warehouse: createdLog.warehouse,
      date: createdLog.date,
      created_at: createdLog.createdAt,
      operator_email: normalizeEmail(createdLog.operatorEmail || ''),
      server_updated_at: nowIso,
    });
    void mirrorStockLogsToMongoNonBlocking(user.uid, [createdLog]);
  }

  const product = savedRow ? rowToProduct(savedRow) : null;
  if (product) {
    void broadcastSupabaseDelta(user.uid, 'product', 'saved', [product.id]);
  }
  return {
    status: 200,
    body: {
      ok: true,
      product,
      stockLog: createdLog,
    },
  };
}

export async function runSupabaseUpdateProductImage(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const productId = String(payload.productId || '').trim();
  const imageUrl = String(payload.imageUrl || '').trim().slice(0, 2000);
  if (!productId || !imageUrl) {
    return { status: 400, body: { error: 'Product ID and image URL are required.' } };
  }
  const nowIso = new Date().toISOString();
  const { error } = await client
    .from('drpos_products')
    .update({ image_url: imageUrl, updated_at: nowIso, server_updated_at: nowIso })
    .eq('owner_uid', user.uid)
    .eq('id', productId);

  if (error) return { status: 500, body: { error: error.message } };
  void broadcastSupabaseDelta(user.uid, 'product', 'updated', [productId]);
  return { status: 200, body: { ok: true } };
}

export async function runSupabaseDeleteProduct(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const productId = String(payload.productId || '').trim();
  if (!productId) return { status: 400, body: { error: 'Product ID is required' } };
  const nowIso = new Date().toISOString();

  const { error } = await client
    .from('drpos_products')
    .delete()
    .eq('owner_uid', user.uid)
    .eq('id', productId);
  if (error) return { status: 500, body: { error: error.message } };

  await client.from('drpos_tombstones').upsert(
    {
      owner_uid: user.uid,
      kind: 'product',
      doc_id: productId,
      deleted_at: nowIso,
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    },
    { onConflict: 'owner_uid,kind,doc_id' }
  );

  void broadcastSupabaseDelta(user.uid, 'product', 'deleted', [productId]);
  return { status: 200, body: { ok: true } };
}

export async function runSupabaseReorderProducts(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const orderedIds = Array.isArray(payload.orderedIds)
    ? payload.orderedIds.map((v) => String(v || '').trim()).filter(Boolean)
    : [];
  const nowIso = new Date().toISOString();

  await Promise.all(
    orderedIds.map((id, idx) =>
      client
        .from('drpos_products')
        .update({ sort_order: idx, server_updated_at: nowIso })
        .eq('owner_uid', user.uid)
        .eq('id', id)
    )
  );

  void broadcastSupabaseDelta(user.uid, 'product', 'reordered', orderedIds);
  return { status: 200, body: { ok: true } };
}

export async function runSupabaseAddStock(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const productId = String(payload.productId || '').trim();
  const addedQty = Math.floor(Number(payload.addedQuantity) || 0);
  if (!productId || addedQty <= 0) {
    return {
      status: 400,
      body: { error: 'សូមជ្រើសរើសទំនិញ និងចំនួនស្តុកបន្ថែមអោយបានត្រឹមត្រូវ។' },
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const logId = makeDocId('stk');
  const dateLabel = `${formatDateLocal(now)} ${formatTimeLocal(now)}`;
  const opEmail = normalizeEmail(payload.operatorEmail || '');

  const { data, error } = await client.rpc('adjust_product_stock_atomic', {
    p_owner_uid: user.uid,
    p_product_id: productId,
    p_added_qty: addedQty,
    p_log_id: logId,
    p_date_label: dateLabel,
    p_now_iso: nowIso,
    p_operator_email: opEmail,
  });

  if (error) {
    const bizMsg = extractDrposBusinessError(error);
    if (bizMsg) return { status: 400, body: { error: bizMsg } };
    return { status: 500, body: { error: error.message } };
  }

  const resObj = (data || {}) as { product?: Product; stockLog?: StockLogEntry };
  if (resObj.stockLog) {
    void mirrorStockLogsToMongoNonBlocking(user.uid, [resObj.stockLog]);
  }
  void broadcastSupabaseDelta(user.uid, 'stock_log', 'added', [productId]);

  return {
    status: 200,
    body: {
      ok: true,
      product: resObj.product,
      stockLog: resObj.stockLog,
    },
  };
}

export async function runSupabaseQueryOrders(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) {
    return { status: 200, body: { configured: false, ok: false, orders: [], hasMore: false } };
  }
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.forbidden || !scope.targetUid) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const POSTGREST_MAX_ROWS = 1000;
  const uid = scope.targetUid;
  const limitNum = Math.min(POSTGREST_MAX_ROWS - 1, Math.max(10, Number(payload.limit) || 40));
  const initialCursor = String(payload.cursorCreatedAt || '').trim();
  const dateFrom = String(payload.dateFrom || '').trim();
  const dateTo = String(payload.dateTo || '').trim();
  const datePrefix = String(payload.datePrefix || '').trim();
  const unpaidOnly = Boolean(payload.unpaidOnly);
  const paymentStatus = String(payload.paymentStatus || '').trim();
  const staffName = normalizeStaffKey(payload.staffName);
  const search = String(payload.search || '').trim();
  const operatorEmail = scope.isWarehouse
    ? scope.forcedOperatorEmail
    : normalizeEmail(payload.operatorEmail || '');

  // Format values safely for PostgREST `.or(...)` filter syntax:
  // - Empty string MUST be unquoted (`col.eq.`)
  // - Plain ASCII emails/tokens stay unquoted to avoid PostgREST quoting quirks
  // - Quote only when containing reserved PostgREST delimiters or whitespace
  const formatOrVal = (val: string): string => {
    const clean = val.replace(/\0/g, '');
    if (!clean) return '';
    if (/^[a-zA-Z0-9@._+-]+$/.test(clean)) return clean;
    return `"${clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  };

  const applyNonOrFilters = (
    q: ReturnType<ReturnType<typeof client.from>['select']>,
    cursorIso: string
  ) => {
    let next = q.eq('owner_uid', uid);
    if (cursorIso) {
      next = next.lt('created_at', cursorIso);
    }
    if (unpaidOnly || paymentStatus === 'unpaid') {
      next = next.eq('payment_status', 'unpaid');
    } else if (paymentStatus === 'paid') {
      next = next.eq('payment_status', 'paid');
    }
    if (dateFrom) {
      next = next.gte('date', dateFrom);
    }
    if (dateTo) {
      next = next.lte('date', dateTo);
    }
    if (!dateFrom && !dateTo && datePrefix) {
      next = next.like('date', `${datePrefix}%`);
    }
    return next;
  };

  const applyOperatorFilter = (q: ReturnType<ReturnType<typeof client.from>['select']>) => {
    if (!operatorEmail) return q;
    const opVal = formatOrVal(operatorEmail);
    if (operatorEmail === scope.masterEmail) {
      return q.or(
        `operator_email.eq.${opVal},and(operator_email.eq.,created_by_email.eq.${opVal}),and(operator_email.eq.,created_by_email.eq.)`
      );
    }
    return q.or(
      `operator_email.eq.${opVal},and(operator_email.eq.,created_by_email.eq.${opVal})`
    );
  };

  const applySearchFilter = (q: ReturnType<ReturnType<typeof client.from>['select']>) => {
    if (!search) return q;
    const safeToken = search.replace(/[%*_,()"'\\]/g, '').trim();
    if (!safeToken) return q;
    // PostgREST URL `.or()` uses `*` wildcard for ilike
    const pat = formatOrVal(`*${safeToken}*`);
    return q.or(
      `order_number.ilike.${pat},customer_name.ilike.${pat},customer_phone.ilike.${pat},store_name.ilike.${pat},staff_name.ilike.${pat}`
    );
  };

  const matchesSearchJs = (ord: Order): boolean => {
    if (!search) return true;
    const needle = search.toLowerCase();
    const digits = needle.replace(/[^0-9]/g, '');
    const haystack = [
      ord.orderNumber,
      ord.customerName,
      ord.customerPhone,
      ord.storeName,
      ord.groupName,
      ord.staffName,
    ]
      .map((s) => String(s || '').toLowerCase())
      .join(' ');
    if (haystack.includes(needle)) return true;
    if (digits.length >= 2) {
      const phoneDigits = String(ord.customerPhone || '').replace(/[^0-9]/g, '');
      if (phoneDigits.includes(digits)) return true;
    }
    return false;
  };

  // Never request > POSTGREST_MAX_ROWS (1000) because PostgREST silently truncates responses
  const fetchLimit = Math.min(POSTGREST_MAX_ROWS, limitNum + 1);
  const collectedMap = new Map<string, Order>();
  let activeCursor = initialCursor;
  let lastRawCursor = '';
  let hasMore = false;
  let useBroadScanFallback = false;
  let dropOrFilters = false;

  const isScoped = Boolean(staffName || operatorEmail || search);
  const MAX_INTERNAL_SCANS = isScoped ? 10 : 1;

  for (let scan = 0; scan < MAX_INTERNAL_SCANS; scan++) {
    const scanLimit =
      dropOrFilters || useBroadScanFallback
        ? Math.min(POSTGREST_MAX_ROWS, Math.max(fetchLimit, 500))
        : fetchLimit;

    let data: Array<Record<string, unknown>> | null = null;
    let error: { message: string } | null = null;

    if (!dropOrFilters) {
      let query = applyNonOrFilters(client.from('drpos_orders').select('*'), activeCursor);
      query = applyOperatorFilter(query);
      if (staffName && !useBroadScanFallback) {
        // Use simple `.eq` instead of stacking an extra `.or(...)` with operator/search filters
        query = query.eq('staff_name_lower', staffName);
      }
      query = applySearchFilter(query);
      const res = await query.order('created_at', { ascending: false }).limit(scanLimit);
      data = (res.data as Array<Record<string, unknown>> | null) || null;
      error = res.error;
    }

    if (error || dropOrFilters) {
      // Preserve ALL non-OR column filters (`date`, `payment_status`, `created_at`) and scan a wide batch
      // while applying operatorEmail, staffName, and search accurately in JS.
      dropOrFilters = true;
      useBroadScanFallback = true;
      const fallbackRes = await applyNonOrFilters(
        client.from('drpos_orders').select('*'),
        activeCursor
      )
        .order('created_at', { ascending: false })
        .limit(POSTGREST_MAX_ROWS);
      if (fallbackRes.error) {
        return {
          status: 500,
          body: { configured: true, ok: false, error: fallbackRes.error.message || error?.message },
        };
      }
      data = (fallbackRes.data as Array<Record<string, unknown>> | null) || null;
    }

    const rawRows = data || [];
    const rawCount = rawRows.length;
    const effectiveLimit = dropOrFilters ? POSTGREST_MAX_ROWS : scanLimit;
    const hitCap = rawCount >= effectiveLimit || rawCount >= POSTGREST_MAX_ROWS;
    const pageTailCursor =
      rawCount > 0 ? String(rawRows[rawCount - 1].created_at || '').trim() : '';

    for (const rawRow of rawRows) {
      const ord = rowToOrder(rawRow);
      if (!ord.id) continue;
      if (
        operatorEmail &&
        !matchesOperatorScope(ord.operatorEmail, ord.createdByEmail, operatorEmail, scope.masterEmail)
      ) {
        continue;
      }
      if (staffName && normalizeStaffKey(ord.staffName) !== staffName) {
        continue;
      }
      if (unpaidOnly || paymentStatus === 'unpaid') {
        if (ord.paymentStatus !== 'unpaid') continue;
      } else if (paymentStatus === 'paid') {
        if (ord.paymentStatus !== 'paid') continue;
      }
      if (dateFrom && ord.date < dateFrom) continue;
      if (dateTo && ord.date > dateTo) continue;
      if (!dateFrom && !dateTo && datePrefix && !ord.date.startsWith(datePrefix)) continue;
      if (search && !matchesSearchJs(ord)) continue;
      if (!collectedMap.has(ord.id)) {
        collectedMap.set(ord.id, ord);
      }
    }

    if (pageTailCursor) {
      lastRawCursor = pageTailCursor;
    }

    // If first page for a Sale returned 0 rows via exact `staff_name_lower`,
    // retry once with broad scan to catch legacy NFD/zero-width/unnormalized names.
    if (
      scan === 0 &&
      staffName &&
      !useBroadScanFallback &&
      collectedMap.size === 0 &&
      !initialCursor &&
      !hitCap
    ) {
      useBroadScanFallback = true;
      continue;
    }

    if (collectedMap.size > limitNum) {
      hasMore = true;
      break;
    }
    if (!hitCap || !pageTailCursor || pageTailCursor === activeCursor) {
      hasMore = false;
      break;
    }
    hasMore = true;
    activeCursor = pageTailCursor;
  }

  const allMatched = Array.from(collectedMap.values()).sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
  const sliced = allMatched.slice(0, limitNum);
  const finalOrders = scope.isWarehouse ? sliced.map(zeroOutOrderPrices) : sliced;
  const nextCursor =
    allMatched.length > limitNum && finalOrders.length > 0
      ? finalOrders[finalOrders.length - 1].createdAt
      : lastRawCursor || (finalOrders.length > 0 ? finalOrders[finalOrders.length - 1].createdAt : '');

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      orders: finalOrders,
      hasMore,
      nextCursor,
    },
  };
}

export async function runSupabaseQueryStockLogs(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) {
    return { status: 200, body: { configured: false, ok: false, stockLogs: [], hasMore: false } };
  }
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const limitNum = Math.min(200, Math.max(10, Number(payload.limit) || 30));
  const cursorCreatedAt = String(payload.cursorCreatedAt || '').trim();
  let q = client.from('drpos_stock_logs').select('*').eq('owner_uid', user.uid);
  if (cursorCreatedAt) q = q.lt('created_at', cursorCreatedAt);

  const { data, error } = await q.order('created_at', { ascending: false }).limit(limitNum + 1);
  if (error) return { status: 500, body: { ok: false, error: error.message } };

  const rows = (data || []).map((r) => rowToStockLog(r as Record<string, unknown>));
  const hasMore = rows.length > limitNum;
  const sliced = rows.slice(0, limitNum);

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      stockLogs: sliced,
      hasMore,
      nextCursor: sliced.length > 0 ? sliced[sliced.length - 1].createdAt : '',
    },
  };
}

export async function runSupabaseSaveStaff(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const raw =
    payload.staff && typeof payload.staff === 'object'
      ? (payload.staff as Partial<StaffMember>)
      : (payload as Partial<StaffMember>);
  const name = String(raw.name || '').trim().slice(0, 200);
  if (!name) return { status: 400, body: { error: 'សូមបញ្ចូលឈ្មោះបុគ្គលិក។' } };

  const nowIso = new Date().toISOString();
  const id = raw.id ? String(raw.id).trim() : makeDocId('stf');
  const opEmail = normalizeEmail(payload.operatorEmail || raw.operatorEmail || '');

  const { data: prev } = raw.id
    ? await client
        .from('drpos_staff')
        .select('created_at, operator_email')
        .eq('owner_uid', user.uid)
        .eq('id', id)
        .maybeSingle()
    : { data: null };

  const { data, error } = await client
    .from('drpos_staff')
    .upsert(
      {
        owner_uid: user.uid,
        id,
        name,
        photo_url: String(raw.photoUrl || '').slice(0, 2000),
        position: String(raw.position || 'បុគ្គលិកលក់').trim().slice(0, 120),
        phone: String(raw.phone || '').trim().slice(0, 64),
        address: String(raw.address || '').trim().slice(0, 400),
        created_at: String(prev?.created_at || raw.createdAt || nowIso),
        operator_email: normalizeEmail(prev?.operator_email || opEmail),
        server_updated_at: nowIso,
      },
      { onConflict: 'owner_uid,id' }
    )
    .select()
    .single();

  if (error) return { status: 500, body: { error: error.message } };
  void broadcastSupabaseDelta(user.uid, 'staff', 'saved', [id]);
  return { status: 200, body: { ok: true, staff: rowToStaff(data as Record<string, unknown>) } };
}

export async function runSupabaseDeleteStaff(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const id = String(payload.staffId || '').trim();
  if (!id) return { status: 400, body: { error: 'Staff ID required' } };
  const nowIso = new Date().toISOString();
  await client.from('drpos_staff').delete().eq('owner_uid', user.uid).eq('id', id);
  await client.from('drpos_tombstones').upsert(
    {
      owner_uid: user.uid,
      kind: 'staff',
      doc_id: id,
      deleted_at: nowIso,
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    },
    { onConflict: 'owner_uid,kind,doc_id' }
  );
  void broadcastSupabaseDelta(user.uid, 'staff', 'deleted', [id]);
  return { status: 200, body: { ok: true } };
}

export async function runSupabaseSavePriceRecord(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const raw =
    payload.record && typeof payload.record === 'object'
      ? (payload.record as Partial<PriceRecordItem>)
      : (payload as Partial<PriceRecordItem>);
  const productName = String(raw.productName || '').trim().slice(0, 200);
  if (!productName) return { status: 400, body: { error: 'សូមបញ្ចូលឈ្មោះទំនិញ។' } };

  const nowIso = new Date().toISOString();
  const id = raw.id ? String(raw.id).trim() : makeDocId('prc');
  const opEmail = normalizeEmail(payload.operatorEmail || raw.operatorEmail || '');
  const prices = Array.isArray(raw.prices) ? raw.prices.slice(0, 30) : [];

  const { data, error } = await client
    .from('drpos_price_records')
    .upsert(
      {
        owner_uid: user.uid,
        id,
        product_name: productName,
        image_url: String(raw.imageUrl || '').slice(0, 2000),
        prices,
        updated_at: nowIso,
        operator_email: opEmail,
        server_updated_at: nowIso,
      },
      { onConflict: 'owner_uid,id' }
    )
    .select()
    .single();

  if (error) return { status: 500, body: { error: error.message } };
  void broadcastSupabaseDelta(user.uid, 'price', 'saved', [id]);
  return {
    status: 200,
    body: { ok: true, priceRecord: rowToPriceRecord(data as Record<string, unknown>) },
  };
}

export async function runSupabaseDeletePriceRecord(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const id = String(payload.recordId || '').trim();
  if (!id) return { status: 400, body: { error: 'Price record ID required' } };
  const nowIso = new Date().toISOString();
  await client.from('drpos_price_records').delete().eq('owner_uid', user.uid).eq('id', id);
  await client.from('drpos_tombstones').upsert(
    {
      owner_uid: user.uid,
      kind: 'price_record',
      doc_id: id,
      deleted_at: nowIso,
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    },
    { onConflict: 'owner_uid,kind,doc_id' }
  );
  void broadcastSupabaseDelta(user.uid, 'price', 'deleted', [id]);
  return { status: 200, body: { ok: true } };
}

export async function runSupabaseAddProblemCustomer(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const name = String(payload.name || '').trim().slice(0, 200);
  const phone = String(payload.phone || '').trim().slice(0, 64);
  if (!name || !phone) return { status: 400, body: { error: 'Name and phone are required' } };

  const id = makeDocId('prob');
  const nowIso = new Date().toISOString();
  const { data, error } = await client
    .from('drpos_problem_customers')
    .insert({
      owner_uid: user.uid,
      id,
      name,
      phone,
      normalized_phone: normalizePhone(phone).slice(0, 64),
      note: String(payload.note || '').trim().slice(0, 1000),
      source_order_id: String(payload.sourceOrderId || '').slice(0, 128),
      created_at: nowIso,
      server_updated_at: nowIso,
    })
    .select()
    .single();

  if (error) return { status: 500, body: { error: error.message } };
  void broadcastSupabaseDelta(user.uid, 'problem_customer', 'created', [id]);
  void broadcastGlobalProblemCustomerDelta('created', [id], user.uid);
  return {
    status: 200,
    body: {
      ok: true,
      problemCustomer: rowToProblemCustomer(data as Record<string, unknown>),
    },
  };
}

export async function runSupabaseQueryGlobalProblemCustomers(
  headers: Record<string, string | string[] | undefined>,
  _payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const serverNow = new Date().toISOString();
  const [probsRes, tombRes] = await Promise.all([
    client
      .from('drpos_problem_customers')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(1000),
    client
      .from('drpos_tombstones')
      .select('doc_id')
      .eq('kind', 'problem_customer')
      .limit(1000),
  ]);

  if (probsRes.error) {
    return { status: 500, body: { ok: false, error: probsRes.error.message } };
  }

  const deletedProblemIds = Array.from(
    new Set(
      ((tombRes.data || []) as Array<{ doc_id?: string }>)
        .map((r) => String(r.doc_id || '').trim())
        .filter(Boolean)
    )
  );

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      serverNow,
      problemCustomers: (probsRes.data || []).map((r) =>
        rowToProblemCustomer(r as Record<string, unknown>)
      ),
      deletedProblemIds,
    },
  };
}

export async function runSupabaseDeleteProblemCustomer(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const id = String(payload.id || '').trim();
  if (!id) return { status: 400, body: { error: 'ID required' } };
  const nowIso = new Date().toISOString();
  await client.from('drpos_problem_customers').delete().eq('owner_uid', user.uid).eq('id', id);
  await client.from('drpos_tombstones').upsert(
    {
      owner_uid: user.uid,
      kind: 'problem_customer',
      doc_id: id,
      deleted_at: nowIso,
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    },
    { onConflict: 'owner_uid,kind,doc_id' }
  );
  void broadcastSupabaseDelta(user.uid, 'problem_customer', 'deleted', [id]);
  void broadcastGlobalProblemCustomerDelta('deleted', [id], user.uid);
  return { status: 200, body: { ok: true } };
}

export async function runSupabaseUpsertPresence(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const cleanId = String(payload.presenceId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 128);
  const offlineOnly = payload.offlineOnly === true;
  const nowIso = new Date().toISOString();

  if (!cleanId) return { status: 400, body: { error: 'Presence ID required' } };

  if (offlineOnly) {
    await client
      .from('drpos_sale_presence')
      .update({
        online: false,
        last_seen_at: nowIso,
        server_updated_at: nowIso,
      })
      .eq('owner_uid', user.uid)
      .eq('id', cleanId);
    void broadcastSupabaseDelta(user.uid, 'presence', 'offline', [cleanId]);
    return { status: 200, body: { ok: true } };
  }

  const saleName = String(payload.saleName || '').trim().slice(0, 200);
  const saleKey = String(payload.saleKey || '').trim().toLowerCase().slice(0, 200);
  if (!saleName || !saleKey) return { status: 400, body: { error: 'Sale identity required' } };

  const { error } = await client.from('drpos_sale_presence').upsert(
    {
      owner_uid: user.uid,
      id: cleanId,
      sale_name: saleName,
      sale_key: saleKey,
      owner_admin_email: normalizeEmail(payload.ownerAdminEmail || ''),
      online: Boolean(payload.online),
      active_page: String(payload.activePage || 'dashboard').slice(0, 64),
      device_type: String(payload.deviceType || 'desktop').slice(0, 32),
      logged_in_at: String(payload.loggedInAt || nowIso).slice(0, 64),
      last_seen_at: nowIso,
      server_updated_at: nowIso,
    },
    { onConflict: 'owner_uid,id' }
  );

  if (error) return { status: 500, body: { error: error.message } };
  void broadcastSupabaseDelta(user.uid, 'presence', 'updated', [cleanId]);
  return { status: 200, body: { ok: true } };
}

export async function runSupabaseLogActivity(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const saleName = String(payload.saleName || '').trim().slice(0, 200);
  const saleKey = String(payload.saleKey || '').trim().toLowerCase().slice(0, 200);
  if (!saleName || !saleKey) return { status: 400, body: { error: 'Sale identity required' } };

  const id = makeDocId('act');
  const nowIso = new Date().toISOString();
  const amt =
    typeof payload.amount === 'number' && Number.isFinite(payload.amount) && payload.amount >= 0
      ? roundUsd(payload.amount)
      : null;

  const { error } = await client.from('drpos_sale_activity_logs').insert({
    owner_uid: user.uid,
    id,
    sale_name: saleName,
    sale_key: saleKey,
    owner_admin_email: normalizeEmail(payload.ownerAdminEmail || ''),
    action_type: String(payload.actionType || 'order_created').slice(0, 64),
    target_id: String(payload.targetId || '').trim().slice(0, 128),
    order_number: String(payload.orderNumber || '').trim().slice(0, 64),
    customer_name: String(payload.customerName || '').trim().slice(0, 200),
    amount: amt,
    summary: String(payload.summary || '').trim().slice(0, 500),
    created_at: nowIso,
    server_created_at: nowIso,
  });

  if (error) return { status: 500, body: { error: error.message } };
  void broadcastSupabaseDelta(user.uid, 'activity', 'created', [id]);
  return { status: 200, body: { ok: true, id } };
}

export async function runSupabasePurgeExpiredLogs(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const kind = payload.kind === 'activityLogs' ? 'activityLogs' : 'stockLogs';
  const days = Math.max(1, Math.floor(Number(payload.days) || LOG_RETENTION_DAYS));
  const cutoffIso = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const table = kind === 'activityLogs' ? 'drpos_sale_activity_logs' : 'drpos_stock_logs';

  const { data: deletedRows, error } = await client
    .from(table)
    .delete()
    .eq('owner_uid', user.uid)
    .lt('created_at', cutoffIso)
    .select('id');

  if (error) return { status: 500, body: { error: error.message } };
  const deletedIds = (deletedRows || []).map((r) => String((r as { id?: string }).id || '')).filter(Boolean);

  if (kind === 'stockLogs' && deletedIds.length > 0) {
    void mirrorStockLogsToMongoNonBlocking(user.uid, [], deletedIds);
  }
  return {
    status: 200,
    body: {
      ok: true,
      deletedCount: deletedIds.length,
      deletedIds,
    },
  };
}

export async function runSupabaseBackfill(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const uid = user.uid;
  const nowIso = new Date().toISOString();
  const products = Array.isArray(payload.products) ? (payload.products as Product[]) : [];
  const orders = Array.isArray(payload.orders) ? (payload.orders as Order[]) : [];
  const staff = Array.isArray(payload.staff) ? (payload.staff as StaffMember[]) : [];
  const priceRecords = Array.isArray(payload.priceRecords)
    ? (payload.priceRecords as PriceRecordItem[])
    : [];
  const stockLogs = Array.isArray(payload.stockLogs) ? (payload.stockLogs as StockLogEntry[]) : [];
  const problemCustomers = Array.isArray(payload.problemCustomers)
    ? (payload.problemCustomers as ProblemCustomer[])
    : [];

  // Only ignore rows already tombstoned in Supabase
  const { data: existingTombstones } = await client
    .from('drpos_tombstones')
    .select('kind, doc_id')
    .eq('owner_uid', uid)
    .limit(5000);
  const tombstoneSet = new Set<string>();
  for (const t of (existingTombstones || []) as Array<{ kind?: string; doc_id?: string }>) {
    if (t.kind && t.doc_id) tombstoneSet.add(`${t.kind}:${t.doc_id}`);
  }

  let synced = 0;

  if (products.length > 0) {
    const valid = products.filter((p) => p?.id && !tombstoneSet.has(`product:${p.id}`));
    for (let i = 0; i < valid.length; i += 300) {
      await client.from('drpos_products').upsert(
        valid.slice(i, i + 300).map((p) => ({
          owner_uid: uid,
          id: p.id,
          name: String(p.name || ''),
          image_url: String(p.imageUrl || '').slice(0, 2000),
          cost_price: Number(p.costPrice || 0),
          selling_price: Number(p.sellingPrice || 0),
          promotion: Number(p.promotion || 0),
          stock: Math.max(0, Math.floor(Number(p.stock) || 0)),
          barcode: String(p.barcode || ''),
          category: String(p.category || ''),
          warehouse: String(p.warehouse || ''),
          sort_order: Number(p.sortOrder || 0),
          operator_email: normalizeEmail(p.operatorEmail || ''),
          updated_at: String(p.updatedAt || nowIso),
          server_updated_at: nowIso,
        })),
        { onConflict: 'owner_uid,id', ignoreDuplicates: true }
      );
    }
    synced += valid.length;
  }

  if (orders.length > 0) {
    const valid = orders.filter((o) => o?.id && !tombstoneSet.has(`order:${o.id}`));
    for (let i = 0; i < valid.length; i += 200) {
      await client.from('drpos_orders').upsert(
        valid.slice(i, i + 200).map((o) => ({
          owner_uid: uid,
          id: o.id,
          order_number: String(o.orderNumber || ''),
          date: String(o.date || ''),
          time: String(o.time || ''),
          created_at: String(o.createdAt || nowIso),
          customer_name: String(o.customerName || ''),
          customer_phone: String(o.customerPhone || ''),
          customer_address: String(o.customerAddress || ''),
          store_name: String(o.storeName || ''),
          group_name: String(o.groupName || ''),
          staff_name: cleanStaffNameDisplay(o.staffName),
          staff_name_lower: normalizeStaffKey(o.staffName),
          warehouse: String(o.warehouse || ''),
          payment_status: o.paymentStatus === 'unpaid' ? 'unpaid' : 'paid',
          due_date: String(o.dueDate || ''),
          note: String(o.note || ''),
          items: Array.isArray(o.items) ? o.items : [],
          subtotal_amount: Number(o.subtotalAmount ?? o.totalAmount ?? 0),
          discount_type: o.discountType === 'percent' ? 'percent' : 'amount',
          discount_value: Number(o.discountValue || 0),
          discount_amount: Number(o.discountAmount || 0),
          total_amount: Number(o.totalAmount || 0),
          total_cost: Number(o.totalCost || 0),
          created_by_email: normalizeEmail(o.createdByEmail || ''),
          operator_email: normalizeEmail(o.operatorEmail || o.createdByEmail || ''),
          updated_at: String(o.createdAt || nowIso),
          server_updated_at: nowIso,
        })),
        { onConflict: 'owner_uid,id', ignoreDuplicates: true }
      );
    }
    synced += valid.length;
  }

  if (staff.length > 0) {
    const valid = staff.filter((s) => s?.id && !tombstoneSet.has(`staff:${s.id}`));
    await client.from('drpos_staff').upsert(
      valid.map((s) => ({
        owner_uid: uid,
        id: s.id,
        name: String(s.name || ''),
        photo_url: String(s.photoUrl || '').slice(0, 2000),
        position: String(s.position || ''),
        phone: String(s.phone || ''),
        address: String(s.address || ''),
        created_at: String(s.createdAt || nowIso),
        operator_email: normalizeEmail(s.operatorEmail || ''),
        server_updated_at: nowIso,
      })),
      { onConflict: 'owner_uid,id', ignoreDuplicates: true }
    );
    synced += valid.length;
  }

  if (priceRecords.length > 0) {
    const valid = priceRecords.filter((p) => p?.id && !tombstoneSet.has(`price_record:${p.id}`));
    await client.from('drpos_price_records').upsert(
      valid.map((p) => ({
        owner_uid: uid,
        id: p.id,
        product_name: String(p.productName || ''),
        image_url: String(p.imageUrl || '').slice(0, 2000),
        prices: Array.isArray(p.prices) ? p.prices : [],
        updated_at: String(p.updatedAt || nowIso),
        operator_email: normalizeEmail(p.operatorEmail || ''),
        server_updated_at: nowIso,
      })),
      { onConflict: 'owner_uid,id', ignoreDuplicates: true }
    );
    synced += valid.length;
  }

  if (stockLogs.length > 0) {
    const valid = stockLogs.filter((l) => l?.id && !tombstoneSet.has(`stock_log:${l.id}`));
    await client.from('drpos_stock_logs').upsert(
      valid.map((l) => ({
        owner_uid: uid,
        id: l.id,
        product_id: String(l.productId || ''),
        product_name: String(l.productName || ''),
        added_quantity: Math.max(0, Math.floor(Number(l.addedQuantity) || 0)),
        previous_stock: Math.max(0, Math.floor(Number(l.previousStock) || 0)),
        new_stock: Math.max(0, Math.floor(Number(l.newStock) || 0)),
        warehouse: String(l.warehouse || ''),
        date: String(l.date || ''),
        created_at: String(l.createdAt || nowIso),
        operator_email: normalizeEmail(l.operatorEmail || ''),
        server_updated_at: nowIso,
      })),
      { onConflict: 'owner_uid,id', ignoreDuplicates: true }
    );
    synced += valid.length;
  }

  if (problemCustomers.length > 0) {
    const valid = problemCustomers.filter(
      (c) => c?.id && !tombstoneSet.has(`problem_customer:${c.id}`)
    );
    await client.from('drpos_problem_customers').upsert(
      valid.map((c) => ({
        owner_uid: uid,
        id: c.id,
        name: String(c.name || ''),
        phone: String(c.phone || ''),
        normalized_phone: normalizePhone(c.phone || ''),
        note: String(c.note || ''),
        source_order_id: String(c.sourceOrderId || ''),
        created_at: String(c.createdAt || nowIso),
        server_updated_at: nowIso,
      })),
      { onConflict: 'owner_uid,id', ignoreDuplicates: true }
    );
    synced += valid.length;
  }

  void broadcastSupabaseDelta(uid, 'bulk', 'backfill', []);
  return { status: 200, body: { ok: true, synced } };
}

export async function runSupabaseDeleteWorkspace(
  headers: Record<string, string | string[] | undefined>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) return { status: 200, body: { configured: false, ok: false } };
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) return { status: 403, body: { error: 'Forbidden' } };
  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { error: 'Supabase unavailable' } };

  const uid = user.uid;
  const nowIso = new Date().toISOString();
  const tables = [
    'drpos_products',
    'drpos_orders',
    'drpos_staff',
    'drpos_price_records',
    'drpos_stock_logs',
    'drpos_problem_customers',
    'drpos_sale_presence',
    'drpos_sale_activity_logs',
    'drpos_tombstones',
  ];
  await Promise.all([
    ...tables.map((t) => client.from(t).delete().eq('owner_uid', uid)),
    Promise.resolve(
      client.from('drpos_workspace_settings').delete().eq('owner_uid', uid)
    ).catch(() => null),
    Promise.resolve(
      client.from('drpos_system_config').delete().eq('id', getSettingsConfigDocId(uid))
    ).catch(() => null),
  ]);
  await client.from('drpos_tombstones').upsert(
    {
      owner_uid: uid,
      kind: 'workspace',
      doc_id: uid,
      deleted_at: nowIso,
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    },
    { onConflict: 'owner_uid,kind,doc_id' }
  );
  void broadcastSupabaseDelta(uid, 'bulk', 'workspace_deleted', [uid]);
  return { status: 200, body: { ok: true } };
}

export async function runSupabaseSaveWorkspaceSettings(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) {
    return { status: 200, body: { configured: false, ok: false } };
  }
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }

  const client = getSupabaseAdminClient();
  if (!client) return { status: 503, body: { configured: true, ok: false, error: 'Supabase unavailable' } };

  const ownerEmail = normalizeEmail(payload.ownerEmail || user.email || scope.masterEmail);
  const cleanSettings =
    payload.settings && typeof payload.settings === 'object'
      ? sanitizeWorkspaceSettingsForPartition(payload.settings, ownerEmail)
      : undefined;
  const cleanLicense = payload.license
    ? sanitizeWorkspaceLicenseForPartition(payload.license)
    : undefined;

  if (!cleanSettings && !cleanLicense) {
    return { status: 400, body: { error: 'Missing settings or license payload' } };
  }

  const nowIso = new Date().toISOString();
  let finalSettings = cleanSettings;
  let finalLicense = cleanLicense;

  if (!finalSettings || !finalLicense) {
    const [wsRes, cfgRes, mongoFallback] = await Promise.all([
      client.from('drpos_workspace_settings').select('*').eq('owner_uid', user.uid).maybeSingle(),
      client
        .from('drpos_system_config')
        .select('id, state, updated_at, server_updated_at')
        .eq('id', getSettingsConfigDocId(user.uid))
        .maybeSingle(),
      loadWorkspaceSettingsFromMongoDirect(user.uid).catch(() => null),
    ]);
    const existingPicked = pickNewestWorkspaceBundle([
      !wsRes.error ? extractBundleFromWsRow(wsRes.data, ownerEmail) : null,
      !cfgRes.error ? extractBundleFromSysCfgRow(cfgRes.data, ownerEmail) : null,
      extractBundleFromMongoDoc(mongoFallback, ownerEmail),
    ]);
    if (!finalSettings) finalSettings = existingPicked.settings;
    if (!finalLicense) finalLicense = existingPicked.license;
  }

  const supaPersist = await persistWorkspaceSettingsToSupabaseTables(client, {
    uid: user.uid,
    ownerEmail,
    ...(finalSettings !== undefined ? { settings: finalSettings } : {}),
    ...(finalLicense !== undefined ? { license: finalLicense } : {}),
    nowIso,
  });

  // Always mirror settings/license into MongoDB too (non-blocking if unconfigured)
  const mongoOk = await saveWorkspaceSettingsToMongoDirect(
    user.uid,
    ownerEmail,
    finalSettings ?? null,
    finalLicense ?? null
  ).catch(() => false);

  if (!supaPersist.supabaseSaved) {
    return {
      status: 500,
      body: {
        configured: true,
        ok: false,
        supabaseSaved: false,
        mongoSaved: mongoOk,
        error:
          supaPersist.errorMessage ||
          'Failed to persist workspace settings to Supabase tables.',
      },
    };
  }

  g.__drposSupabase?.scopeCache?.clear();

  // Atomically keep Supabase developer vault & Sub-Admin / Warehouse / License registry in sync
  const registrySynced = await syncWorkspaceRegistryToVault({
    uid: user.uid,
    ownerEmail,
    displayName: finalSettings?.personalName || ownerEmail.split('@')[0] || 'Admin',
    settings: finalSettings,
    license: finalLicense,
    reconcileSubAdmins: Boolean(cleanSettings),
    reconcileWarehouses: Boolean(cleanSettings),
  }).catch(() => false);

  void broadcastSupabaseDelta(user.uid, 'settings', 'updated', [user.uid]);

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      supabaseSaved: true,
      wsSaved: supaPersist.wsSaved,
      cfgSaved: supaPersist.cfgSaved,
      mongoSaved: mongoOk,
      registrySynced,
      ...(finalSettings ? { settings: finalSettings } : {}),
      ...(finalLicense ? { license: finalLicense } : {}),
    },
  };
}

function normalizeSaleKeyServer(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export async function runSupabaseSaveSalePreferences(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isSupabaseConfigured()) {
    return { status: 200, body: { configured: false, ok: false } };
  }
  const user = await verifyFirebaseIdToken(headers);
  if (!user) return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  const scope = await resolveSupabaseCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }

  const client = getSupabaseAdminClient();
  if (!client) {
    return { status: 503, body: { configured: true, ok: false, error: 'Supabase unavailable' } };
  }

  const targetSaleKey = normalizeSaleKeyServer(String(payload.saleName || ''));
  const patchRaw =
    payload.preferences && typeof payload.preferences === 'object'
      ? (payload.preferences as Partial<SaleUserPreferences>)
      : {};
  if (!targetSaleKey) {
    return { status: 400, body: { error: 'Sale name required' } };
  }

  const ownerEmail = normalizeEmail(payload.ownerEmail || user.email || scope.masterEmail);

  const [existingRes, cfgRes, mongoFallback] = await Promise.all([
    client.from('drpos_workspace_settings').select('*').eq('owner_uid', user.uid).maybeSingle(),
    client
      .from('drpos_system_config')
      .select('id, state, updated_at, server_updated_at')
      .eq('id', getSettingsConfigDocId(user.uid))
      .maybeSingle(),
    loadWorkspaceSettingsFromMongoDirect(user.uid).catch(() => null),
  ]);

  const pickedExisting = pickNewestWorkspaceBundle([
    !existingRes.error ? extractBundleFromWsRow(existingRes.data, ownerEmail) : null,
    !cfgRes.error ? extractBundleFromSysCfgRow(cfgRes.data, ownerEmail) : null,
    extractBundleFromMongoDoc(mongoFallback, ownerEmail),
  ]);

  const baseSettings =
    pickedExisting.settings || sanitizeWorkspaceSettingsForPartition({}, ownerEmail);

  const currentProfiles: SaleProfile[] = Array.isArray(baseSettings.saleProfiles)
    ? baseSettings.saleProfiles
    : [];

  const matchingProfiles = currentProfiles.filter(
    (sp) => normalizeSaleKeyServer(sp?.name || '') === targetSaleKey
  );

  let latestPrevPrefs: SaleUserPreferences = {};
  let latestPrevMs = -1;
  for (const mp of matchingProfiles) {
    if (mp.preferences && typeof mp.preferences === 'object') {
      const ts = Date.parse(String(mp.preferences.updatedAt || '')) || 0;
      if (ts >= latestPrevMs) {
        latestPrevMs = ts;
        latestPrevPrefs = mp.preferences;
      }
    }
  }

  const nextPrefs: SaleUserPreferences = {
    ...(typeof patchRaw.darkMode === 'boolean'
      ? { darkMode: patchRaw.darkMode }
      : typeof latestPrevPrefs.darkMode === 'boolean'
        ? { darkMode: latestPrevPrefs.darkMode }
        : {}),
    ...(typeof patchRaw.soundEnabled === 'boolean'
      ? { soundEnabled: patchRaw.soundEnabled }
      : typeof latestPrevPrefs.soundEnabled === 'boolean'
        ? { soundEnabled: latestPrevPrefs.soundEnabled }
        : {}),
    ...(patchRaw.language === 'kh' || patchRaw.language === 'en' || patchRaw.language === 'kr'
      ? { language: patchRaw.language }
      : latestPrevPrefs.language === 'kh' ||
          latestPrevPrefs.language === 'en' ||
          latestPrevPrefs.language === 'kr'
        ? { language: latestPrevPrefs.language }
        : {}),
    updatedAt: new Date().toISOString().slice(0, 64),
  };

  if (matchingProfiles.length === 0) {
    return {
      status: 200,
      body: {
        configured: true,
        ok: true,
        preferences: nextPrefs,
      },
    };
  }

  const nextProfiles = currentProfiles
    .map((sp) =>
      normalizeSaleKeyServer(sp?.name || '') === targetSaleKey
        ? { ...sp, preferences: nextPrefs }
        : sp
    )
    .slice(0, 100);

  const finalSettings: WorkspaceSettings = {
    ...baseSettings,
    saleProfiles: nextProfiles,
  };

  const nowIso = new Date().toISOString();
  const existingLicense = pickedExisting.license;

  const supaPersist = await persistWorkspaceSettingsToSupabaseTables(client, {
    uid: user.uid,
    ownerEmail,
    settings: finalSettings,
    ...(existingLicense !== undefined ? { license: existingLicense } : {}),
    nowIso,
  });

  const mongoOk = await saveWorkspaceSettingsToMongoDirect(
    user.uid,
    ownerEmail,
    finalSettings,
    existingLicense ?? null
  ).catch(() => false);

  if (!supaPersist.supabaseSaved) {
    return {
      status: 500,
      body: {
        configured: true,
        ok: false,
        supabaseSaved: false,
        mongoSaved: mongoOk,
        error:
          supaPersist.errorMessage ||
          'Failed to save sale preferences to Supabase',
      },
    };
  }

  void broadcastSupabaseDelta(user.uid, 'settings', 'updated', [user.uid]);

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      supabaseSaved: true,
      mongoSaved: mongoOk,
      preferences: nextPrefs,
      settings: finalSettings,
    },
  };
}
