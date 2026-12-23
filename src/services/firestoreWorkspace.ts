import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  auth,
  clearFirestoreWriteQuotaExhausted,
  db,
  handleFirestoreError,
  isFirestoreWriteQuotaCooldownActive,
  markFirestoreWriteQuotaExhausted,
  OperationType,
} from '../firebase';
import {
  normalizeInvoiceLanguageCode,
  normalizePhone,
  normalizeSaleKey,
  roundUsdPrecision,
  sanitizeAdminCurrenciesMap,
  sanitizeAdminInvoiceLanguagesMap,
} from '../utils/helpers';
import {
  backfillWorkspaceToMongoOnce,
  deleteOrdersFromMongoBackground,
  deleteOrdersFromMongoSync,
  deleteStockLogsFromMongoBackground,
  deleteStockLogsFromMongoSync,
  deleteWorkspaceFromMongoSync,
  ensureMongoAvailable,
  getLastMongoErrorDetail,
  fetchMongoChanges,
  flushAllPendingMongoOps,
  loadWorkspaceSettingsFromMongo,
  markOrdersDeletedLocally,
  purgeExpiredStockLogsFromMongoSync,
  queryMoreOrdersFromMongo,
  queryMoreStockLogsFromMongo,
  queryOrdersByPeriodFromMongo,
  saveWorkspaceSettingsToMongo,
  subscribeToLocalSyncBroadcast,
  syncOrdersToMongoBackground,
  syncOrdersToMongoSync,
  syncStockLogsToMongoBackground,
  type MongoOrderDeleteScope,
} from './mongoPartitionClient';
import {
  addProblemCustomerSupabase,
  addStockLogSupabase,
  backfillWorkspaceToSupabaseOnce,
  bootstrapSupabaseWorkspace,
  bulkDeleteOrdersSupabase,
  createOrderSupabase,
  deleteOrderSupabase,
  deletePriceRecordSupabase,
  deleteProblemCustomerSupabase,
  deleteProductSupabase,
  deleteStaffSupabase,
  deleteWorkspaceFromSupabaseSync,
  ensureSupabaseAvailable,
  ensureSupabaseOrThrowIfConfigured,
  fetchGlobalProblemCustomersSupabase,
  fetchSupabaseChanges,
  getSupabaseDiagnosticMessage,
  isSupabaseActiveCached,
  isSupabaseConfiguredOnServer,
  isSupabaseRealtimeSubscribed,
  logSaleActivitySupabase,
  markSalePresenceOfflineSupabase,
  purgeExpiredLogsSupabase,
  queryOrdersSupabase,
  queryStockLogsSupabase,
  reorderProductsSupabase,
  savePriceRecordSupabase,
  saveProductSupabase,
  saveSalePreferencesSupabase,
  saveStaffSupabase,
  saveWorkspaceSettingsSupabase,
  subscribeRealtimeStatusChange,
  subscribeToGlobalProblemCustomersRealtime,
  subscribeToSupabaseRealtimeBroadcast,
  updateOrderSupabase,
  updateProductImageSupabase,
  upsertSalePresenceSupabase,
  type SupabaseDeltaPayload,
} from './supabasePartitionClient';
import {
  DEFAULT_TELEGRAM_URL,
  registerMasterAdminLicense,
  subscribeToDeveloperVault,
  unregisterWorkspaceAccountRegistry,
  type DeveloperVaultSnapshotData,
} from './developerLicense';
import type {
  AdminProfile,
  LanguageCode,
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
  UserAccessRule,
  WarehouseManagerProfile,
  WorkspaceData,
  WorkspaceLicense,
  WorkspacePaginationState,
  WorkspaceSettings,
} from '../types';

export function computeWarehouseUidsForOperator(
  warehouseProfiles: WarehouseManagerProfile[] | undefined,
  operatorEmail: string,
  masterEmail: string
): string[] {
  if (!Array.isArray(warehouseProfiles) || warehouseProfiles.length === 0) return [];
  const masterClean = masterEmail.trim().toLowerCase();
  const targetOp = (operatorEmail || masterClean).trim().toLowerCase();
  const set = new Set<string>();
  for (const wp of warehouseProfiles) {
    if (!wp || !wp.uid || wp.active === false) continue;
    const assigned = (wp.assignedAdminEmail || masterClean).trim().toLowerCase();
    if (assigned === targetOp) {
      set.add(wp.uid.trim());
    }
  }
  return Array.from(set).slice(0, 50);
}

export interface WarehouseDirectoryRecord {
  warehouseUid: string;
  masterUid: string;
  masterEmail: string;
  name: string;
  email: string;
  assignedAdminEmail: string;
  active: boolean;
}

export async function resolveWarehouseDirectoryForUid(
  _warehouseUid: string
): Promise<WarehouseDirectoryRecord | null> {
  // Warehouse identity & assignment is resolved via /api/auth/gate-check and developerVault
  return null;
}

export async function saveWarehouseMemberDocsFs(
  _masterUid: string,
  _masterEmail: string,
  _profile: WarehouseManagerProfile
): Promise<void> {
  // Warehouse profiles are persisted inside settings.accessRules and developerVault.subAdminEmails
}

export async function deleteWarehouseMemberDocsFs(
  _masterUid: string,
  _warehouseUid: string
): Promise<void> {
  // Warehouse profiles are removed via settings.accessRules and developerVault.subAdminEmails
}

export async function syncWarehouseUidsInFirestore(
  _masterUid: string,
  _warehouseProfiles: WarehouseManagerProfile[],
  _masterEmail: string
): Promise<void> {
  // Warehouse isolation is enforced strictly server-side by /api/warehouse/feed
}

function unpackSettingsFromFirestore(
  raw: Record<string, unknown> | undefined,
  email: string,
  displayName: string
): WorkspaceSettings {
  const base = defaultSettings(email, displayName);
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawAccess = Array.isArray(src.accessRules) ? src.accessRules : [];
  const cleanAccessRules: UserAccessRule[] = [];
  const whMap = new Map<string, WarehouseManagerProfile>();

  if (Array.isArray(src.warehouseProfiles)) {
    for (const wp of src.warehouseProfiles as Partial<WarehouseManagerProfile>[]) {
      if (!wp || typeof wp !== 'object') continue;
      const wpUid = String(wp.uid || '').trim();
      const wpEmail = String(wp.email || '').trim().toLowerCase();
      if (!wpUid || !wpEmail) continue;
      whMap.set(wpUid, {
        id: String(wp.id || `wh-${wpUid}`),
        uid: wpUid,
        name: String(wp.name || '').trim(),
        email: wpEmail,
        assignedAdminEmail: String(wp.assignedAdminEmail || email).trim().toLowerCase(),
        active: wp.active !== false,
        createdAt: String(wp.createdAt || ''),
        ...(wp.updatedAt ? { updatedAt: String(wp.updatedAt) } : {}),
      });
    }
  }

  let extractedInvoiceLang: unknown = src.invoiceLanguage;
  let extractedAdminCurrencies: Record<string, WorkspaceSettings['currency']> =
    sanitizeAdminCurrenciesMap(src.adminCurrencies);
  let extractedAdminInvoiceLanguages: Record<string, LanguageCode> =
    sanitizeAdminInvoiceLanguagesMap(src.adminInvoiceLanguages);
  let extractedProblemSyncEnabled =
    typeof src.problemCustomersRealtimeSync === 'boolean'
      ? src.problemCustomersRealtimeSync
      : undefined;

  for (const item of rawAccess) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.__whProfile === true) {
      const wpUid = String(obj.uid || '').trim();
      const wpEmail = String(obj.email || '').trim().toLowerCase();
      if (!wpUid || !wpEmail) continue;
      whMap.set(wpUid, {
        id: String(obj.id || `wh-${wpUid}`),
        uid: wpUid,
        name: String(obj.name || '').trim(),
        email: wpEmail,
        assignedAdminEmail: String(obj.assignedAdminEmail || email).trim().toLowerCase(),
        active: obj.active !== false,
        createdAt: String(obj.createdAt || ''),
        ...(obj.updatedAt ? { updatedAt: String(obj.updatedAt) } : {}),
      });
    } else if (obj.__invoicePrefs === true) {
      if (obj.invoiceLanguage !== undefined) {
        extractedInvoiceLang = obj.invoiceLanguage;
      }
    } else if (obj.__adminCurrencies === true) {
      extractedAdminCurrencies = {
        ...extractedAdminCurrencies,
        ...sanitizeAdminCurrenciesMap(obj.currencies),
      };
    } else if (obj.__adminInvoiceLanguages === true) {
      extractedAdminInvoiceLanguages = {
        ...extractedAdminInvoiceLanguages,
        ...sanitizeAdminInvoiceLanguagesMap(obj.languages),
      };
    } else if (obj.__problemSyncPrefs === true) {
      if (typeof obj.enabled === 'boolean') {
        extractedProblemSyncEnabled = obj.enabled;
      }
    } else {
      cleanAccessRules.push(item as UserAccessRule);
    }
  }

  const unpackedAdminProfiles = Array.isArray(src.adminProfiles)
    ? (src.adminProfiles as AdminProfile[]).map((adm) => {
        const em = String(adm?.email || '').trim().toLowerCase();
        const rawCur = adm?.currency;
        const validCur = rawCur === 'en' || rawCur === 'kh' || rawCur === 'kr' ? rawCur : undefined;
        if (em && validCur && !extractedAdminCurrencies[em]) {
          extractedAdminCurrencies[em] = validCur;
        }
        const rawInv = adm?.invoiceLanguage;
        const validInv = rawInv === 'en' || rawInv === 'kh' || rawInv === 'kr' ? rawInv : undefined;
        if (em && validInv && !extractedAdminInvoiceLanguages[em]) {
          extractedAdminInvoiceLanguages[em] = validInv;
        }
        return {
          ...adm,
          ...(validCur ? { currency: validCur } : {}),
          ...(validInv ? { invoiceLanguage: validInv } : {}),
          ...(!adm?.isMaster && adm?.hiddenFromSale === true ? { hiddenFromSale: true } : {}),
        };
      })
    : [];

  const normalizedInvoiceLang = normalizeInvoiceLanguageCode(extractedInvoiceLang, 'kr');

  return {
    ...base,
    ...(src as Partial<WorkspaceSettings>),
    invoiceLanguage: normalizedInvoiceLang,
    adminInvoiceLanguages: extractedAdminInvoiceLanguages,
    adminCurrencies: extractedAdminCurrencies,
    problemCustomersRealtimeSync: extractedProblemSyncEnabled !== false,
    saleProfiles: Array.isArray(src.saleProfiles) ? (src.saleProfiles as SaleProfile[]) : [],
    adminProfiles: unpackedAdminProfiles,
    accessRules: cleanAccessRules,
    warehouseProfiles: Array.from(whMap.values()),
  };
}

function packSettingsForFirestore(settings: WorkspaceSettings): Record<string, unknown> {
  const cleanAccess = (Array.isArray(settings.accessRules) ? settings.accessRules : [])
    .filter((r) => {
      if (!r || typeof r !== 'object') return false;
      const obj = r as unknown as Record<string, unknown>;
      return (
        !obj.__whProfile &&
        !obj.__invoicePrefs &&
        !obj.__adminCurrencies &&
        !obj.__adminInvoiceLanguages &&
        !obj.__problemSyncPrefs
      );
    })
    .slice(0, 56);

  const packedWh = (Array.isArray(settings.warehouseProfiles) ? settings.warehouseProfiles : [])
    .filter((wp) => Boolean(wp && wp.uid && wp.email))
    .slice(0, 40)
    .map((wp) => ({
      __whProfile: true,
      id: String(wp.id || `wh-${wp.uid}`),
      uid: String(wp.uid).trim(),
      name: String(wp.name || '').trim().slice(0, 200),
      email: String(wp.email || '').trim().toLowerCase().slice(0, 200),
      assignedAdminEmail: String(wp.assignedAdminEmail || '')
        .trim()
        .toLowerCase()
        .slice(0, 200),
      active: wp.active !== false,
      createdAt: String(wp.createdAt || ''),
      ...(wp.updatedAt ? { updatedAt: String(wp.updatedAt).slice(0, 64) } : {}),
    }));

  const normalizedInvoiceLang = normalizeInvoiceLanguageCode(settings.invoiceLanguage, 'kr');
  const packedInvoicePrefs = [
    {
      __invoicePrefs: true,
      invoiceLanguage: normalizedInvoiceLang,
    },
  ];

  const cleanCurrencies = sanitizeAdminCurrenciesMap(settings.adminCurrencies);
  const cleanInvoiceLangs = sanitizeAdminInvoiceLanguagesMap(settings.adminInvoiceLanguages);
  const packedAdminProfiles = (Array.isArray(settings.adminProfiles)
    ? settings.adminProfiles
    : []
  )
    .slice(0, 100)
    .map((adm) => {
      const em = String(adm?.email || '').trim().toLowerCase();
      const rawCur = adm?.currency;
      const resolvedProfileCur =
        rawCur === 'en' || rawCur === 'kh' || rawCur === 'kr'
          ? rawCur
          : em && cleanCurrencies[em]
          ? cleanCurrencies[em]
          : undefined;
      if (em && resolvedProfileCur && !cleanCurrencies[em]) {
        cleanCurrencies[em] = resolvedProfileCur;
      }
      const rawInv = adm?.invoiceLanguage;
      const resolvedProfileInvLang =
        rawInv === 'en' || rawInv === 'kh' || rawInv === 'kr'
          ? rawInv
          : em && cleanInvoiceLangs[em]
          ? cleanInvoiceLangs[em]
          : undefined;
      if (em && resolvedProfileInvLang && !cleanInvoiceLangs[em]) {
        cleanInvoiceLangs[em] = resolvedProfileInvLang;
      }
      const nextAdm: AdminProfile = {
        id: String(adm?.id || ''),
        name: String(adm?.name || ''),
        email: String(adm?.email || ''),
        ...(adm?.isMaster ? { isMaster: true } : {}),
        ...(!adm?.isMaster && adm?.hiddenFromSale === true ? { hiddenFromSale: true } : {}),
        ...(resolvedProfileCur ? { currency: resolvedProfileCur } : {}),
        ...(resolvedProfileInvLang ? { invoiceLanguage: resolvedProfileInvLang } : {}),
        createdAt: String(adm?.createdAt || ''),
      };
      return nextAdm;
    });

  const packedAdminCurrencies =
    Object.keys(cleanCurrencies).length > 0
      ? [
          {
            __adminCurrencies: true,
            currencies: cleanCurrencies,
          },
        ]
      : [];

  const packedAdminInvoiceLanguages =
    Object.keys(cleanInvoiceLangs).length > 0
      ? [
          {
            __adminInvoiceLanguages: true,
            languages: cleanInvoiceLangs,
          },
        ]
      : [];

  return {
    personalName: String(settings.personalName || '').slice(0, 200),
    personalPhone: String(settings.personalPhone || '').slice(0, 64),
    businessName: String(settings.businessName || 'DR-POS').slice(0, 200),
    darkMode: Boolean(settings.darkMode),
    language: settings.language === 'en' || settings.language === 'kr' ? settings.language : 'kh',
    currency: settings.currency === 'kh' || settings.currency === 'kr' ? settings.currency : 'en',
    soundEnabled: Boolean(settings.soundEnabled),
    warehouses: (Array.isArray(settings.warehouses) ? settings.warehouses : [])
      .map((x) => String(x || ''))
      .slice(0, 100),
    stores: (Array.isArray(settings.stores) ? settings.stores : [])
      .map((x) => String(x || ''))
      .slice(0, 100),
    groups: (Array.isArray(settings.groups) ? settings.groups : [])
      .map((x) => String(x || ''))
      .slice(0, 100),
    categories: (Array.isArray(settings.categories) ? settings.categories : [])
      .map((x) => String(x || ''))
      .slice(0, 100),
    accessRules: [
      ...cleanAccess,
      ...packedWh,
      ...packedInvoicePrefs,
      ...packedAdminCurrencies,
      ...packedAdminInvoiceLanguages,
      {
        __problemSyncPrefs: true,
        enabled: settings.problemCustomersRealtimeSync !== false,
      },
    ],
    saleProfiles: (Array.isArray(settings.saleProfiles) ? settings.saleProfiles : []).slice(0, 100),
    adminProfiles: packedAdminProfiles,
  };
}

export function markFirestoreQuotaExhausted(ms = 60 * 60 * 1000): void {
  markFirestoreWriteQuotaExhausted(ms);
}

export function clearFirestoreQuotaExhausted(): void {
  clearFirestoreWriteQuotaExhausted();
}

export function isFirestoreQuotaCooldownActive(): boolean {
  return isFirestoreWriteQuotaCooldownActive();
}

export async function fetchLatestWorkspaceSaleProfilesFromServer(
  uid: string
): Promise<SaleProfile[] | null> {
  if (await ensureSupabaseAvailable()) {
    const boot = await bootstrapSupabaseWorkspace({
      ordersLimit: 20,
      stockLogsLimit: 15,
      includeMonitoring: false,
    }).catch(() => null);
    if (boot?.ok && boot.settings?.saleProfiles) {
      return boot.settings.saleProfiles;
    }
  }
  if (!isFirestoreQuotaCooldownActive() && !isSupabaseConfiguredOnServer()) {
    try {
      const snap = await getDocFromServer(doc(db, 'workspaces', uid));
      if (snap.exists()) {
        const rawSettings = snap.data()?.settings || {};
        return Array.isArray(rawSettings.saleProfiles)
          ? (rawSettings.saleProfiles as SaleProfile[])
          : [];
      }
    } catch (err) {
      if (isQuotaFirestoreError(err)) {
        markFirestoreQuotaExhausted();
      }
    }
  }
  const mongoWs = await loadWorkspaceSettingsFromMongo().catch(() => ({ usedMongo: false as const }));
  if (mongoWs.usedMongo && mongoWs.settings?.saleProfiles) {
    return mongoWs.settings.saleProfiles;
  }
  return null;
}

export const ORDERS_PAGE_SIZE = 40;
export const STOCK_LOGS_PAGE_SIZE = 30;
export const LOG_RETENTION_DAYS = 30;
export const LOG_RETENTION_MS = LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export function getLogRetentionCutoffMs(days = LOG_RETENTION_DAYS): number {
  const safeDays = Math.max(1, Math.floor(Number(days) || LOG_RETENTION_DAYS));
  return Date.now() - safeDays * 24 * 60 * 60 * 1000;
}

export function getLogRetentionCutoffIso(days = LOG_RETENTION_DAYS): string {
  return new Date(getLogRetentionCutoffMs(days)).toISOString();
}

export function isTimestampExpired(
  createdAt?: string,
  serverMs?: number,
  cutoffMs = getLogRetentionCutoffMs()
): boolean {
  if (typeof serverMs === 'number' && Number.isFinite(serverMs) && serverMs > 0) {
    return serverMs < cutoffMs;
  }
  const parsed = Date.parse(String(createdAt || ''));
  return Number.isFinite(parsed) && parsed > 0 && parsed < cutoffMs;
}

export interface LoadPeriodOrdersParams {
  datePrefix?: string;
  dateFrom?: string;
  dateTo?: string;
  unpaidOnly?: boolean;
  paymentStatus?: 'paid' | 'unpaid' | '';
  operatorEmail?: string;
  staffName?: string;
  limit?: number;
  fetchAll?: boolean;
  mongoOnly?: boolean;
}

export interface WorkspaceSubscription {
  unsubscribe: () => void;
  retry?: () => void;
  loadMoreOrders: (scope?: { operatorEmail?: string; staffName?: string }) => Promise<boolean>;
  loadMoreStockLogs: () => Promise<boolean>;
  loadPeriodOrders: (params: LoadPeriodOrdersParams) => Promise<Order[]>;
  searchOrdersFromMongo: (params: {
    search: string;
    operatorEmail?: string;
    staffName?: string;
    paymentStatus?: 'paid' | 'unpaid' | '';
    limit?: number;
  }) => Promise<Order[]>;
  evictOrders: (ids: string[]) => void;
  evictStockLogs: (ids: string[]) => void;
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

function makeDocId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

const SAMPLE_CLEANED_KEY_PREFIX = 'drpos_sample_cleaned_v1_';

const LEGACY_SAMPLE_DOCS: Array<{
  sub: 'products' | 'staff' | 'orders' | 'priceRecords' | 'stockLogs' | 'problemCustomers';
  ids: string[];
}> = [
  { sub: 'products', ids: ['prd-1', 'prd-2', 'prd-3', 'prd-4'] },
  { sub: 'staff', ids: ['stf-1', 'stf-2', 'stf-3'] },
  {
    sub: 'orders',
    ids: [
      'ord-1004',
      'ord-1003',
      'ord-1002',
      'ord-1001',
      'ord-1000',
      'ord-0999',
      'ord-0998',
      'ord-0997',
    ],
  },
  { sub: 'priceRecords', ids: ['prc-1', 'prc-2'] },
  { sub: 'stockLogs', ids: ['stk-1', 'stk-2'] },
  { sub: 'problemCustomers', ids: ['prob-1', 'prob-2'] },
];

const SAMPLE_WAREHOUSES = new Set([
  'ឃ្លាំងភ្នំពេញ (Main)',
  'ឃ្លាំងសៀមរាប (Branch)',
  'ឃ្លាំងបាត់ដំបង',
]);
const SAMPLE_STORES = new Set([
  'DR-POS សាខាទួលគោក',
  'DR-POS សាខាបឹងកេងកង',
  'DR-POS សាខាសៀមរាប',
]);
const SAMPLE_GROUPS = new Set([
  'ក្រុមលក់ទី១ (VIP Online)',
  'ក្រុមលក់បោះដុំ (Wholesale)',
  'ក្រុមលក់រាយ (Retail Counter)',
]);
const SAMPLE_CATEGORIES = new Set([
  'ឧបករណ៍អេឡិចត្រូនិក',
  'ឧបករណ៍សំឡេង',
  'សម្ភារៈប្រើប្រាស់',
  'កុំព្យូទ័រ និងគ្រឿងបន្លាស់',
]);

function defaultSettings(email: string, displayName: string): WorkspaceSettings {
  return {
    personalName: displayName || email.split('@')[0] || 'DR-POS User',
    personalPhone: '',
    businessName: 'DR-POS',
    darkMode: false,
    language: 'kh',
    invoiceLanguage: 'kr',
    adminInvoiceLanguages: {},
    currency: 'en',
    adminCurrencies: {},
    soundEnabled: true,
    problemCustomersRealtimeSync: true,
    warehouses: [],
    stores: [],
    groups: [],
    categories: [],
    accessRules: [],
    saleProfiles: [],
    adminProfiles: [],
    warehouseProfiles: [],
  };
}

async function cleanupLegacySampleDataIfNeeded(
  uid: string,
  wsData: DocumentData | undefined,
  targetDb: Firestore
): Promise<void> {
  if (targetDb === db && auth.currentUser?.uid !== uid) return;
  if (isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive()) return;
  const storageKey = `${SAMPLE_CLEANED_KEY_PREFIX}${uid}`;
  try {
    if (localStorage.getItem(storageKey) === '1') return;
  } catch {
    // Ignore storage access restrictions
  }

  const refs = LEGACY_SAMPLE_DOCS.flatMap((group) =>
    group.ids.map((id) => doc(targetDb, 'workspaces', uid, group.sub, id))
  );

  const snaps = await Promise.all(refs.map((ref) => getDoc(ref).catch(() => null)));
  const batch = writeBatch(targetDb);
  let hasWrites = false;

  for (const s of snaps) {
    if (s && s.exists()) {
      batch.delete(s.ref);
      hasWrites = true;
    }
  }

  if (wsData && typeof wsData.settings === 'object' && wsData.settings) {
    const raw = wsData.settings as Partial<WorkspaceSettings>;
    const curWarehouses = Array.isArray(raw.warehouses) ? raw.warehouses : [];
    const curStores = Array.isArray(raw.stores) ? raw.stores : [];
    const curGroups = Array.isArray(raw.groups) ? raw.groups : [];
    const curCategories = Array.isArray(raw.categories) ? raw.categories : [];

    const nextWarehouses = curWarehouses.filter((w) => !SAMPLE_WAREHOUSES.has(w));
    const nextStores = curStores.filter((s) => !SAMPLE_STORES.has(s));
    const nextGroups = curGroups.filter((g) => !SAMPLE_GROUPS.has(g));
    const nextCategories = curCategories.filter((c) => !SAMPLE_CATEGORIES.has(c));
    const hasSamplePhone = raw.personalPhone === '012 990 881';

    if (
      nextWarehouses.length !== curWarehouses.length ||
      nextStores.length !== curStores.length ||
      nextGroups.length !== curGroups.length ||
      nextCategories.length !== curCategories.length ||
      hasSamplePhone
    ) {
      const unpacked = unpackSettingsFromFirestore(
        raw as Record<string, unknown>,
        String(wsData.ownerEmail || ''),
        String(raw.personalName || '')
      );
      const cleanedSettings: WorkspaceSettings = {
        ...unpacked,
        personalPhone: hasSamplePhone ? '' : String(raw.personalPhone || ''),
        warehouses: nextWarehouses,
        stores: nextStores,
        groups: nextGroups,
        categories: nextCategories,
      };
      batch.update(doc(targetDb, 'workspaces', uid), {
        settings: packSettingsForFirestore(cleanedSettings),
        serverUpdatedAt: serverTimestamp(),
      });
      hasWrites = true;
    }
  }

  if (hasWrites) {
    await batch.commit();
  }

  try {
    localStorage.setItem(storageKey, '1');
  } catch {
    // Ignore storage access restrictions
  }
}

export async function seedWorkspaceIfNeeded(
  uid: string,
  rawEmail: string,
  displayName: string,
  targetDb: Firestore = db
): Promise<void> {
  const email = rawEmail.trim().toLowerCase();
  const wsPath = `workspaces/${uid}`;
  const wsRef = doc(targetDb, 'workspaces', uid);

  await ensureSupabaseAvailable().catch(() => false);
  const skipFirestore = isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive();

  let existingSnapData: DocumentData | undefined;
  let exists = false;
  let firestoreReadQuotaBlocked = isFirestoreQuotaCooldownActive();
  if (!skipFirestore) {
    try {
      const snap = await getDoc(wsRef);
      exists = snap.exists();
      existingSnapData = snap.exists() ? snap.data() : undefined;
    } catch (err) {
      if (isQuotaFirestoreError(err)) {
        markFirestoreQuotaExhausted();
        firestoreReadQuotaBlocked = true;
      } else {
        handleFirestoreError(err, OperationType.GET, wsPath);
      }
    }
  }

  if (exists) {
    try {
      await cleanupLegacySampleDataIfNeeded(uid, existingSnapData, targetDb);
    } catch {
      // Non-fatal cleanup error; do not block workspace load
    }
    return;
  }

  if ((skipFirestore || firestoreReadQuotaBlocked) && auth.currentUser?.uid === uid) {
    const supaOk = await ensureSupabaseAvailable().catch(() => false);
    if (supaOk) {
      const boot = await bootstrapSupabaseWorkspace({
        ordersLimit: 20,
        stockLogsLimit: 15,
        includeMonitoring: false,
      }).catch(() => null);
      if (boot?.ok && boot.settings) {
        return;
      }
    }
    const mongoWs = await loadWorkspaceSettingsFromMongo().catch(() => ({ usedMongo: false as const }));
    if (mongoWs.usedMongo && mongoWs.settings) {
      return;
    }
  }

  const now = new Date();

  const initialLicense = await registerMasterAdminLicense({
    uid,
    email,
    displayName,
  });

  const initialSettings = defaultSettings(email, displayName);
  initialSettings.adminProfiles = [
    {
      id: `adm-${uid.slice(0, 8)}`,
      name: displayName || email.split('@')[0] || 'Master Admin',
      email,
      isMaster: true,
      createdAt: now.toISOString(),
    },
  ];

  const backendSeeded =
    auth.currentUser?.uid === uid
      ? await saveWorkspaceSettingsSupabase({
          ownerEmail: email,
          settings: initialSettings,
          license: initialLicense,
        }).catch(() => false)
      : false;

  if (backendSeeded || isFirestoreQuotaCooldownActive() || isSupabaseConfiguredOnServer()) {
    if (backendSeeded && !isFirestoreQuotaCooldownActive() && !isSupabaseConfiguredOnServer()) {
      void (async () => {
        const batch = writeBatch(targetDb);
        batch.set(wsRef, {
          ownerUid: uid,
          ownerEmail: email,
          settings: packSettingsForFirestore(initialSettings),
          license: initialLicense,
          serverCreatedAt: serverTimestamp(),
          serverUpdatedAt: serverTimestamp(),
        });
        try {
          await batch.commit();
        } catch (err) {
          if (isQuotaFirestoreError(err)) {
            markFirestoreQuotaExhausted();
          }
        }
      })();
    }
    return;
  }

  const batch = writeBatch(targetDb);

  batch.set(wsRef, {
    ownerUid: uid,
    ownerEmail: email,
    settings: packSettingsForFirestore(initialSettings),
    license: initialLicense,
    serverCreatedAt: serverTimestamp(),
    serverUpdatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (err) {
    if (isQuotaFirestoreError(err)) {
      markFirestoreQuotaExhausted();
    }
    handleFirestoreError(err, OperationType.WRITE, wsPath);
  }
}

function stripProduct(d: DocumentData): Product {
  return {
    id: String(d.id || ''),
    name: String(d.name || ''),
    imageUrl: String(d.imageUrl || ''),
    costPrice: Number(d.costPrice || 0),
    sellingPrice: Number(d.sellingPrice || 0),
    promotion: Number(d.promotion || 0),
    stock: Number(d.stock || 0),
    barcode: String(d.barcode || ''),
    category: String(d.category || ''),
    warehouse: String(d.warehouse || ''),
    sortOrder: Number(d.sortOrder || 0),
    updatedAt: String(d.updatedAt || ''),
    operatorEmail: d.operatorEmail ? String(d.operatorEmail) : undefined,
  };
}

function stripOrder(d: DocumentData): Order {
  return {
    id: String(d.id || ''),
    orderNumber: String(d.orderNumber || ''),
    date: String(d.date || ''),
    time: String(d.time || ''),
    createdAt: String(d.createdAt || ''),
    customerName: String(d.customerName || ''),
    customerPhone: String(d.customerPhone || ''),
    customerAddress: String(d.customerAddress || ''),
    storeName: String(d.storeName || ''),
    groupName: String(d.groupName || ''),
    staffName: String(d.staffName || ''),
    warehouse: String(d.warehouse || ''),
    paymentStatus: d.paymentStatus === 'unpaid' ? 'unpaid' : 'paid',
    dueDate: String(d.dueDate || ''),
    note: String(d.note || ''),
    items: Array.isArray(d.items) ? (d.items as OrderItem[]) : [],
    subtotalAmount:
      d.subtotalAmount !== undefined ? Number(d.subtotalAmount || 0) : undefined,
    discountType: d.discountType === 'percent' ? 'percent' : 'amount',
    discountValue: d.discountValue !== undefined ? Number(d.discountValue || 0) : 0,
    discountAmount: d.discountAmount !== undefined ? Number(d.discountAmount || 0) : 0,
    totalAmount: Number(d.totalAmount || 0),
    totalCost: Number(d.totalCost || 0),
    createdByEmail: String(d.createdByEmail || ''),
    operatorEmail: String(d.operatorEmail || ''),
  };
}

function stripStaff(d: DocumentData): StaffMember {
  return {
    id: String(d.id || ''),
    name: String(d.name || ''),
    photoUrl: String(d.photoUrl || ''),
    position: String(d.position || ''),
    phone: String(d.phone || ''),
    address: String(d.address || ''),
    createdAt: String(d.createdAt || ''),
    operatorEmail: d.operatorEmail ? String(d.operatorEmail) : undefined,
  };
}

function stripPriceRecord(d: DocumentData): PriceRecordItem {
  return {
    id: String(d.id || ''),
    productName: String(d.productName || ''),
    imageUrl: String(d.imageUrl || ''),
    prices: Array.isArray(d.prices) ? (d.prices as PriceTier[]) : [],
    updatedAt: String(d.updatedAt || ''),
    operatorEmail: d.operatorEmail ? String(d.operatorEmail) : undefined,
  };
}

function stripStockLog(d: DocumentData): StockLogEntry {
  return {
    id: String(d.id || ''),
    productId: String(d.productId || ''),
    productName: String(d.productName || ''),
    addedQuantity: Number(d.addedQuantity || 0),
    previousStock: Number(d.previousStock || 0),
    newStock: Number(d.newStock || 0),
    warehouse: String(d.warehouse || ''),
    date: String(d.date || ''),
    createdAt: String(d.createdAt || ''),
    operatorEmail: d.operatorEmail ? String(d.operatorEmail) : undefined,
  };
}

function stripProblemCustomer(d: DocumentData): ProblemCustomer {
  return {
    id: String(d.id || ''),
    ...(d.ownerUid ? { ownerUid: String(d.ownerUid) } : {}),
    name: String(d.name || ''),
    phone: String(d.phone || ''),
    normalizedPhone: String(d.normalizedPhone || ''),
    note: String(d.note || ''),
    sourceOrderId: String(d.sourceOrderId || ''),
    createdAt: String(d.createdAt || ''),
  };
}

function mergePaginatedById<T extends { id: string }>(
  liveHead: T[],
  olderPages: T[],
  deletedIds: Set<string>,
  compare: (a: T, b: T) => number
): T[] {
  if (olderPages.length === 0 && deletedIds.size === 0) {
    return [...liveHead].sort(compare);
  }
  const map = new Map<string, T>();
  for (const item of olderPages) {
    if (!deletedIds.has(item.id)) {
      map.set(item.id, item);
    }
  }
  for (const item of liveHead) {
    if (!deletedIds.has(item.id)) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values()).sort(compare);
}

function isFailedPreconditionError(err: unknown): boolean {
  const code = (err as { code?: string })?.code || '';
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    code === 'failed-precondition' ||
    msg.toLowerCase().includes('failed-precondition') ||
    msg.toLowerCase().includes('requires an index')
  );
}

function isQuotaFirestoreError(err: unknown): boolean {
  const code = String((err as { code?: string })?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('quota exceeded') ||
    msg.includes('quota limit exceeded') ||
    msg.includes('free daily read units')
  );
}

function isNonRetryableFirestoreError(err: unknown): boolean {
  const code = String((err as { code?: string })?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    isQuotaFirestoreError(err) ||
    code === 'permission-denied' ||
    code === 'unauthenticated' ||
    code === 'invalid-argument' ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('permission-denied')
  );
}

export interface WorkspaceCollectionReadiness {
  products: boolean;
  orders: boolean;
  staff: boolean;
  priceRecords: boolean;
  stockLogs: boolean;
  problemCustomers: boolean;
}

export function subscribeToWorkspace(
  uid: string,
  email: string,
  displayName: string,
  callbacks: {
    onUpdate: (data: {
      workspace: WorkspaceData;
      problemCustomers: ProblemCustomer[];
      newOrders: Order[];
      pagination: WorkspacePaginationState;
      rootFromCache?: boolean;
      hasTrustedSettings?: boolean;
      operationalBackend?: 'supabase' | 'firestore';
      collectionsLoaded?: WorkspaceCollectionReadiness;
    }) => void;
    onDeleted: () => void;
    onError: (err: Error) => void;
    onRecovered?: () => void;
  },
  options?: {
    isWarehouseViewer?: boolean;
    warehouseUid?: string;
    assignedAdminEmail?: string;
    fallbackSettings?: WorkspaceSettings;
    fallbackLicense?: WorkspaceLicense;
    allowQuotaRootFallback?: boolean;
  }
): WorkspaceSubscription {
  const isWarehouseViewer = Boolean(options?.isWarehouseViewer && options?.warehouseUid);
  const warehouseViewerUid = String(options?.warehouseUid || '').trim();
  const hasFallbackSettings = Boolean(options?.fallbackSettings);
  let hasTrustedSettings = hasFallbackSettings;
  let hasAuthoritativeSupabaseSettings = false;
  let rootReady = false;
  let rootFromCache = true;
  let rootQuotaBlocked = false;
  let pendingRootQuotaError: Error | null = null;
  let disposed = false;
  let initialProductsLoaded = false;
  let initialOrdersLoaded = false;
  let initialStaffLoaded = isWarehouseViewer;
  let initialPricesLoaded = isWarehouseViewer;
  let initialStockLogsLoaded = isWarehouseViewer;
  let initialProblemsLoaded = isWarehouseViewer;
  const knownOrderIds = new Set<string>();
  const deletedOrderIds = new Set<string>();
  const deletedStockLogIds = new Set<string>();

  let currentEmail = email.toLowerCase();
  const normalizedLoginEmail = email.trim().toLowerCase();
  let currentSettings: WorkspaceSettings = options?.fallbackSettings
    ? options.fallbackSettings
    : defaultSettings(currentEmail, displayName);
  let docLicense: WorkspaceLicense | undefined = options?.fallbackLicense;
  let vaultData: DeveloperVaultSnapshotData | null = null;
  let lastSyncedVaultLicenseSig = '';

  const mergeAdminProfilesNonDestructive = (
    settingsObj: WorkspaceSettings,
    incomingAdmins: AdminProfile[] | undefined
  ): WorkspaceSettings => {
    if (!Array.isArray(incomingAdmins) || incomingAdmins.length === 0) {
      return settingsObj;
    }
    const existingList = Array.isArray(settingsObj.adminProfiles) ? settingsObj.adminProfiles : [];
    const byEmail = new Map<string, AdminProfile>();
    for (const adm of existingList) {
      const em = String(adm?.email || '').trim().toLowerCase();
      if (em) byEmail.set(em, adm);
    }
    let added = false;
    for (const adm of incomingAdmins) {
      const em = String(adm?.email || '').trim().toLowerCase();
      if (em && !byEmail.has(em)) {
        byEmail.set(em, adm);
        added = true;
      }
    }
    if (!added) return settingsObj;
    return {
      ...settingsObj,
      adminProfiles: Array.from(byEmail.values()).slice(0, 100),
    };
  };
  let products: Product[] = [];
  let liveOrders: Order[] = [];
  let olderOrders: Order[] = [];
  let staff: StaffMember[] = [];
  let priceRecords: PriceRecordItem[] = [];
  let liveStockLogs: StockLogEntry[] = [];
  let olderStockLogs: StockLogEntry[] = [];
  let problemCustomers: ProblemCustomer[] = [];

  let liveOrdersTailDoc: QueryDocumentSnapshot<DocumentData> | null = null;
  let olderOrdersTailDoc: QueryDocumentSnapshot<DocumentData> | null = null;
  let hasPaginatedOrders = false;
  let hasMoreOrders = false;
  let loadingOrdersPage = false;
  let ordersOrderedQuerySupported = true;

  let liveStockLogsTailDoc: QueryDocumentSnapshot<DocumentData> | null = null;
  let olderStockLogsTailDoc: QueryDocumentSnapshot<DocumentData> | null = null;
  let hasPaginatedStockLogs = false;
  let hasMoreStockLogs = false;
  let loadingStockLogsPage = false;
  let stockLogsOrderedQuerySupported = true;
  let mongoOrdersCursor = '';
  let globalContiguousCursor = '';
  let globalHasMoreOrders = false;
  const scopedOrdersPagination = new Map<string, { cursor: string; hasMore: boolean }>();
  let mongoStockLogsCursor = '';
  let didTriggerMongoBackfill = false;
  let lastMongoDeltaCursor = '';
  let mongoDeltaInFlight = false;
  let autoSeedTriggered = false;
  let legacyCleanupTriggered = false;

  let hasEmittedInitial = false;
  let emitQueued = false;
  let emitTimerId: number | null = null;
  let pendingNewOrders: Order[] = [];

  // Memoized sorted caches so an update in one subcollection never re-sorts the other 5
  let productsDirty = true;
  let ordersDirty = true;
  let staffDirty = true;
  let pricesDirty = true;
  let stockLogsDirty = true;
  let problemsDirty = true;
  let cachedProducts: Product[] = [];
  let cachedOrders: Order[] = [];
  let cachedStaff: StaffMember[] = [];
  let cachedPrices: PriceRecordItem[] = [];
  let cachedStockLogs: StockLogEntry[] = [];
  let cachedProblems: ProblemCustomer[] = [];

  let backfillTimerId: number | null = null;
  let initialDeltaTimerId: number | null = null;
  let supabaseModeActive = false;
  let lastSupabaseDeltaCursor = '';
  let supabaseDeltaInFlight = false;
  let supabaseRealtimeUnsub: () => void = () => {};
  let globalProblemRealtimeUnsub: () => void = () => {};
  let globalProblemRealtimeAttached = false;
  let globalProblemPullInFlight = false;
  let supabasePollTimer: number | null = null;
  let supabaseRecoveryTimer: number | null = null;
  let supabaseDeltaDebounceTimer: number | null = null;
  const deletedProductIds = new Set<string>();
  const deletedStaffIds = new Set<string>();
  const deletedPriceIds = new Set<string>();
  const deletedProblemIds = new Set<string>();

  const isGlobalProblemSyncEnabled = () =>
    !isWarehouseViewer && currentSettings.problemCustomersRealtimeSync !== false;

  const runFullHistoricalArchiveToMongo = async () => {
    if (isWarehouseViewer || disposed || nonRetryableHalted || typeof window === 'undefined') return;
    const backfillKey = `drpos_mongo_full_backfill_v2_${uid}`;
    try {
      if (window.localStorage.getItem(backfillKey) === '1') return;
    } catch {
      // Ignore storage error
    }

    const available = await ensureMongoAvailable();
    if (!available || disposed || nonRetryableHalted) return;

    if (!liveOrdersTailDoc || liveOrders.length < ORDERS_PAGE_SIZE) {
      try {
        window.localStorage.setItem(backfillKey, '1');
      } catch {
        // Ignore storage error
      }
      return;
    }

    let cursor: QueryDocumentSnapshot<DocumentData> | null = liveOrdersTailDoc;
    const ordersCol = collection(db, 'workspaces', uid, 'orders');
    let completedAll = false;

    for (let page = 0; page < 50 && cursor && !disposed && !nonRetryableHalted; page++) {
      try {
        const nextQuery: Query<DocumentData> = ordersOrderedQuerySupported
          ? query(
              ordersCol,
              where('ownerUid', '==', uid),
              orderBy('createdAt', 'desc'),
              startAfter(cursor),
              limit(100)
            )
          : query(ordersCol, where('ownerUid', '==', uid), startAfter(cursor), limit(100));
        const snap = await getDocs(nextQuery);
        if (disposed || nonRetryableHalted) return;
        if (snap.empty) {
          completedAll = true;
          break;
        }
        const chunk = snap.docs
          .map((d) => stripOrder(d.data()))
          .filter((o) => o.id && !deletedOrderIds.has(o.id));
        if (chunk.length > 0) {
          const ok = await syncOrdersToMongoSync(chunk);
          if (!ok) break;
        }
        if (snap.docs.length < 100) {
          completedAll = true;
          break;
        }
        cursor = snap.docs[snap.docs.length - 1];
        await new Promise((r) => setTimeout(r, 150));
      } catch {
        break;
      }
    }

    if (completedAll) {
      try {
        window.localStorage.setItem(backfillKey, '1');
      } catch {
        // Ignore storage error
      }
    }
  };

  const triggerMongoBackfillIfReady = () => {
    if (isWarehouseViewer || didTriggerMongoBackfill || disposed || nonRetryableHalted) return;
    if (liveOrders.length === 0 && liveStockLogs.length === 0) return;
    didTriggerMongoBackfill = true;
    // Defer initial MongoDB backfill so mobile startup bandwidth goes 100% to Firestore UI boot
    if (typeof window !== 'undefined') {
      backfillTimerId = window.setTimeout(() => {
        backfillTimerId = null;
        if (!disposed && !nonRetryableHalted) {
          backfillWorkspaceToMongoOnce(uid, liveOrders, liveStockLogs);
          void runFullHistoricalArchiveToMongo();
        }
      }, 2800);
    } else {
      backfillWorkspaceToMongoOnce(uid, liveOrders, liveStockLogs);
    }
  };

  const resolveEffectiveLicense = (): WorkspaceLicense | undefined => {
    if (supabaseModeActive && docLicense) {
      return docLicense;
    }
    const vaultRec =
      vaultData?.masterAdmins[currentEmail] || vaultData?.masterAdmins[normalizedLoginEmail];
    if (!vaultRec) {
      if (vaultData?.exists && docLicense) {
        return {
          ...docLicense,
          telegramUrl: vaultData.telegramUrl || docLicense.telegramUrl || DEFAULT_TELEGRAM_URL,
        };
      }
      return docLicense;
    }
    const vaultLic: WorkspaceLicense = {
      trialStartedAt: vaultRec.trialStartedAt || docLicense?.trialStartedAt || '',
      expireAt: vaultRec.expireAt || docLicense?.expireAt || '',
      planType: vaultRec.planType === 'paid' ? 'paid' : 'trial',
      telegramUrl: vaultData?.telegramUrl || docLicense?.telegramUrl || DEFAULT_TELEGRAM_URL,
      developerUpdatedAt: vaultRec.developerUpdatedAt || '',
    };
    if (
      docLicense?.developerUpdatedAt &&
      docLicense.developerUpdatedAt > (vaultLic.developerUpdatedAt || '')
    ) {
      return docLicense;
    }
    return vaultLic;
  };

  let supabaseStatusChecked = false;

  const syncEffectiveLicenseToWorkspaceDoc = () => {
    if (
      isWarehouseViewer ||
      !rootReady ||
      disposed ||
      !supabaseStatusChecked ||
      supabaseModeActive ||
      isSupabaseConfiguredOnServer() ||
      isFirestoreQuotaCooldownActive() ||
      nonRetryableHalted ||
      !vaultData?.exists
    ) {
      return;
    }
    if (!auth.currentUser || auth.currentUser.uid !== uid) return;
    const effective = resolveEffectiveLicense();
    if (!effective) return;
    const differs =
      !docLicense ||
      docLicense.expireAt !== effective.expireAt ||
      docLicense.planType !== effective.planType ||
      docLicense.telegramUrl !== effective.telegramUrl ||
      docLicense.developerUpdatedAt !== effective.developerUpdatedAt;
    if (!differs) return;
    const sig = `${effective.expireAt}|${effective.planType}|${effective.telegramUrl}|${effective.developerUpdatedAt}`;
    if (sig === lastSyncedVaultLicenseSig) return;
    lastSyncedVaultLicenseSig = sig;
    queueMicrotask(() => {
      if (
        disposed ||
        (!supabaseModeActive && nonRetryableHalted) ||
        !auth.currentUser ||
        auth.currentUser.uid !== uid
      ) {
        return;
      }
      updateWorkspaceLicenseFs(uid, effective).catch(() => {
        lastSyncedVaultLicenseSig = '';
      });
    });
  };

  const flushEmit = () => {
    emitQueued = false;
    emitTimerId = null;
    if (!rootReady || disposed) return;
    hasEmittedInitial = true;

    if (productsDirty) {
      cachedProducts = [...products].sort((a, b) => a.sortOrder - b.sortOrder);
      productsDirty = false;
    }
    if (ordersDirty) {
      cachedOrders = mergePaginatedById(liveOrders, olderOrders, deletedOrderIds, (a, b) =>
        b.createdAt.localeCompare(a.createdAt)
      );
      ordersDirty = false;
    }
    if (staffDirty) {
      cachedStaff = [...staff].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      staffDirty = false;
    }
    if (pricesDirty) {
      cachedPrices = [...priceRecords].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      pricesDirty = false;
    }
    if (stockLogsDirty) {
      cachedStockLogs = mergePaginatedById(
        liveStockLogs,
        olderStockLogs,
        deletedStockLogIds,
        (a, b) => b.createdAt.localeCompare(a.createdAt)
      ).filter((l) => !isTimestampExpired(l.createdAt));
      stockLogsDirty = false;
    }
    if (problemsDirty) {
      cachedProblems = [...problemCustomers].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt)
      );
      problemsDirty = false;
    }

    const newOrdersBatch = pendingNewOrders;
    pendingNewOrders = [];
    callbacks.onUpdate({
      workspace: {
        email: currentEmail,
        products: cachedProducts,
        orders: cachedOrders,
        staff: cachedStaff,
        priceRecords: cachedPrices,
        stockLogs: cachedStockLogs,
        settings: currentSettings,
        license: resolveEffectiveLicense(),
      },
      problemCustomers: cachedProblems,
      newOrders: newOrdersBatch,
      pagination: {
        hasMoreOrders,
        hasMoreStockLogs,
      },
      rootFromCache,
      hasTrustedSettings,
      operationalBackend: supabaseModeActive ? 'supabase' : 'firestore',
      collectionsLoaded: {
        products: initialProductsLoaded,
        orders: initialOrdersLoaded,
        staff: initialStaffLoaded,
        priceRecords: initialPricesLoaded,
        stockLogs: initialStockLogsLoaded,
        problemCustomers: initialProblemsLoaded,
      },
    });
  };

  const emit = (newOrders: Order[] = []) => {
    if (newOrders.length > 0) {
      pendingNewOrders.push(...newOrders);
    }
    if (!rootReady || emitQueued || disposed) return;
    emitQueued = true;
    // Fire first root render immediately; coalesce rapid multi-subcollection bursts into 1 smooth render
    if (!hasEmittedInitial || typeof window === 'undefined') {
      queueMicrotask(flushEmit);
    } else {
      emitTimerId = window.setTimeout(flushEmit, 45);
    }
  };

  const wsPath = `workspaces/${uid}`;

  if (isWarehouseViewer) {
    let lastFeedVersion = '';
    let feedPollInFlight = false;
    let pollTimerId: number | null = null;
    let lastVaultSig = '';

    const pollWarehouseFeed = async (forceRefresh = false) => {
      if (disposed || feedPollInFlight) return;
      feedPollInFlight = true;
      try {
        const token = await auth.currentUser?.getIdToken().catch(() => '');
        if (!token || disposed) return;
        const qp = new URLSearchParams();
        if (lastFeedVersion && !forceRefresh) {
          qp.set('sinceVersion', lastFeedVersion);
        }
        if (forceRefresh) {
          qp.set('force', '1');
        }
        const res = await fetch(`/api/warehouse/feed?${qp.toString()}`, {
          method: 'GET',
          cache: 'no-store',
          headers: {
            Authorization: `Bearer ${token}`,
            'Cache-Control': 'no-cache',
          },
        });
        if (disposed) return;

        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          unchanged?: boolean;
          version?: string;
          masterEmail?: string;
          settings?: WorkspaceSettings;
          license?: WorkspaceLicense;
          products?: Product[];
          orders?: Order[];
          error?: string;
        };

        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            if (pollTimerId !== null && typeof window !== 'undefined') {
              window.clearInterval(pollTimerId);
              pollTimerId = null;
            }
            callbacks.onError(
              new Error(
                data.error ||
                  'គ្មានសិទ្ធិចូលប្រើទិន្នន័យឃ្លាំងនេះទេ។ សូមពិនិត្យការចូលគណនី Gmail ម្ដងទៀត។'
              )
            );
          }
          return;
        }

        if (data.version) {
          lastFeedVersion = data.version;
        }
        if (data.unchanged) {
          return;
        }

        if (data.masterEmail) {
          currentEmail = String(data.masterEmail).toLowerCase();
        }
        if (data.settings) {
          currentSettings = {
            ...defaultSettings(currentEmail, displayName),
            ...data.settings,
          };
        }
        docLicense = data.license;

        const nextProducts = Array.isArray(data.products) ? data.products : [];
        const nextOrders = Array.isArray(data.orders) ? data.orders : [];

        const newlyArrived: Order[] = [];
        if (!initialOrdersLoaded) {
          for (const o of nextOrders) {
            if (o?.id) knownOrderIds.add(o.id);
          }
          initialOrdersLoaded = true;
        } else {
          for (const o of nextOrders) {
            if (o?.id && !knownOrderIds.has(o.id)) {
              knownOrderIds.add(o.id);
              newlyArrived.push(o);
            }
          }
        }

        products = nextProducts;
        productsDirty = true;
        liveOrders = nextOrders;
        olderOrders = [];
        ordersDirty = true;
        hasMoreOrders = false;
        initialProductsLoaded = true;
        initialStaffLoaded = true;
        initialPricesLoaded = true;
        initialStockLogsLoaded = true;
        initialProblemsLoaded = true;
        rootFromCache = false;
        rootReady = true;

        emit(newlyArrived);
      } catch {
        // Keep retrying smoothly on transient network blips
      } finally {
        feedPollInFlight = false;
      }
    };

    const unsubDeveloperVault =
      isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive()
        ? () => {}
        : subscribeToDeveloperVault(
            (nextVault) => {
              if (disposed) return;
              vaultData = nextVault;
              const myEntry = Object.values(nextVault.warehouseEmails || {}).find(
                (w) => w.uid === warehouseViewerUid
              );
              const nextSig = myEntry
                ? `${myEntry.name}|${myEntry.assignedAdminEmail}|${myEntry.active}|${nextVault.updatedAt}`
                : `missing|${nextVault.updatedAt}`;
              if (nextSig !== lastVaultSig) {
                lastVaultSig = nextSig;
                void pollWarehouseFeed(true);
              }
            },
            () => {}
          );

    void pollWarehouseFeed(true);

    const onWarehouseFocus = () => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void pollWarehouseFeed(true);
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWarehouseFocus);
      window.addEventListener('online', onWarehouseFocus);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onWarehouseFocus);
      }
      pollTimerId = window.setInterval(() => {
        if (disposed) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        void pollWarehouseFeed(false);
      }, 3500);
    }

    return {
      unsubscribe: () => {
        disposed = true;
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', onWarehouseFocus);
          window.removeEventListener('online', onWarehouseFocus);
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onWarehouseFocus);
          }
          if (pollTimerId !== null) {
            window.clearInterval(pollTimerId);
            pollTimerId = null;
          }
          if (emitTimerId !== null) {
            window.clearTimeout(emitTimerId);
            emitTimerId = null;
          }
        }
        unsubDeveloperVault();
      },
      loadMoreOrders: async () => false,
      loadMoreStockLogs: async () => false,
      loadPeriodOrders: async () => [],
      searchOrdersFromMongo: async () => [],
      evictOrders: () => {},
      evictStockLogs: () => {},
    };
  }

  let syncErrorReported = false;
  let nonRetryableHalted = false;
  const retryTimers = new Map<string, number>();
  const retryAttempts = new Map<string, number>();
  const listenerReattachers = new Map<string, () => void>();

  let unsubRoot: Unsubscribe = () => {};
  let unsubDeveloperVault: Unsubscribe = () => {};
  let unsubProducts: Unsubscribe = () => {};
  let unsubOrders: Unsubscribe = () => {};
  let unsubStaff: Unsubscribe = () => {};
  let unsubPrices: Unsubscribe = () => {};
  let unsubStockLogs: Unsubscribe = () => {};
  let unsubProblems: Unsubscribe = () => {};

  const detachAllListeners = () => {
    unsubRoot();
    unsubDeveloperVault();
    unsubProducts();
    unsubOrders();
    unsubStaff();
    unsubPrices();
    unsubStockLogs();
    unsubProblems();
  };

  const clearRetryTimer = (key: string) => {
    const tid = retryTimers.get(key);
    if (tid !== undefined && typeof window !== 'undefined') {
      window.clearTimeout(tid);
    }
    retryTimers.delete(key);
  };

  const clearAllRetryTimers = () => {
    for (const key of Array.from(retryTimers.keys())) {
      clearRetryTimer(key);
    }
  };

  const markListenerHealthy = (key: string, fromServerSnapshot = true) => {
    clearRetryTimer(key);
    retryAttempts.delete(key);
    if (fromServerSnapshot && syncErrorReported && !nonRetryableHalted) {
      syncErrorReported = false;
      callbacks.onRecovered?.();
    }
  };

  let legacyCleanupTimer: number | null = null;
  let initOperationalInFlight = false;
  let activeInitOperationalPromise: Promise<void> | null = null;

  const activateQuotaRootFallbackIfReady = (): boolean => {
    if (disposed || !rootQuotaBlocked || rootReady) return rootReady;
    if (!hasFallbackSettings && !hasTrustedSettings && !supabaseModeActive) {
      return false;
    }
    rootFromCache = true;
    rootReady = true;
    emit();
    return true;
  };

  const handleListenerFailure = (
    key: string,
    op: OperationType,
    path: string,
    err: unknown,
    reattach: () => void
  ) => {
    if (disposed || nonRetryableHalted) return;
    listenerReattachers.set(key, reattach);
    let wrappedErr: Error;
    try {
      handleFirestoreError(err, op, path);
      wrappedErr = new Error(String(err));
    } catch (wrapped) {
      wrappedErr = wrapped instanceof Error ? wrapped : new Error(String(wrapped));
    }

    if (isNonRetryableFirestoreError(err)) {
      nonRetryableHalted = true;
      clearAllRetryTimers();
      detachAllListeners();
      if (isQuotaFirestoreError(err)) {
        markFirestoreQuotaExhausted();
      }
      if (key === 'root' && isQuotaFirestoreError(err)) {
        rootQuotaBlocked = true;
        activateQuotaRootFallbackIfReady();
        if (supabaseModeActive) {
          pendingRootQuotaError = null;
          return;
        }
        if (initOperationalInFlight) {
          pendingRootQuotaError = wrappedErr;
          return;
        }
      } else if (isQuotaFirestoreError(err) && (supabaseModeActive || initOperationalInFlight)) {
        return;
      }
      syncErrorReported = true;
      callbacks.onError(wrappedErr);
      return;
    }

    const attempt = retryAttempts.get(key) || 0;
    if (attempt < 4 && typeof window !== 'undefined') {
      retryAttempts.set(key, attempt + 1);
      clearRetryTimer(key);
      const delayMs = Math.min(25_000, 2200 * Math.pow(2, attempt));
      const tid = window.setTimeout(() => {
        retryTimers.delete(key);
        if (!disposed && !nonRetryableHalted) {
          reattach();
        }
      }, delayMs);
      retryTimers.set(key, tid);
    }

    if (!syncErrorReported || attempt >= 1) {
      syncErrorReported = true;
      callbacks.onError(wrappedErr);
    }
  };

  const attachRootListener = () => {
    if (disposed || nonRetryableHalted) return;
    unsubRoot();
    unsubRoot = onSnapshot(
      doc(db, 'workspaces', uid),
      { includeMetadataChanges: true },
      (snap) => {
        if (!snap.exists()) {
          if (rootReady) {
            callbacks.onDeleted();
          } else if (!isWarehouseViewer && !snap.metadata.fromCache && !autoSeedTriggered) {
            autoSeedTriggered = true;
            void seedWorkspaceIfNeeded(uid, email, displayName).catch((err) => {
              if (!disposed) {
                callbacks.onError(err instanceof Error ? err : new Error(String(err)));
              }
            });
          }
          return;
        }
        rootFromCache = Boolean(snap.metadata.fromCache);
        rootQuotaBlocked = false;
        pendingRootQuotaError = null;
        markListenerHealthy('root', !rootFromCache);
        const d = snap.data();
        currentEmail = String(d.ownerEmail || email).toLowerCase();
        const rawSettings = (d.settings || {}) as Record<string, unknown>;
        if (!hasAuthoritativeSupabaseSettings && (!rootFromCache || !hasTrustedSettings)) {
          currentSettings = unpackSettingsFromFirestore(rawSettings, currentEmail, displayName);
          hasTrustedSettings = true;
        }
        if (d.license && typeof d.license === 'object') {
          docLicense = {
            trialStartedAt: String(d.license.trialStartedAt || ''),
            expireAt: String(d.license.expireAt || ''),
            planType: d.license.planType === 'paid' ? 'paid' : 'trial',
            telegramUrl: String(d.license.telegramUrl || DEFAULT_TELEGRAM_URL),
            developerUpdatedAt: String(d.license.developerUpdatedAt || ''),
          };
        } else {
          docLicense = undefined;
        }
        rootReady = true;
        if (!isWarehouseViewer && !rootFromCache && !hasAuthoritativeSupabaseSettings && typeof window !== 'undefined') {
          const effectiveLic = resolveEffectiveLicense();
          const settingsSyncSig = JSON.stringify({
            b: currentSettings.businessName,
            p: currentSettings.personalName,
            c: currentSettings.currency,
            l: currentSettings.language,
            il: currentSettings.invoiceLanguage,
            ail: currentSettings.adminInvoiceLanguages || {},
            ac: currentSettings.adminCurrencies || {},
            ap: (currentSettings.adminProfiles || []).map(
              (a) => `${a.email}:${a.name}:${a.currency || ''}:${a.invoiceLanguage || ''}`
            ),
            sp: (currentSettings.saleProfiles || []).map((s) => `${s.name}:${s.active}:${s.ownerAdminEmail || ''}:${s.avatarUrl || ''}`),
            wp: (currentSettings.warehouseProfiles || []).map((w) => `${w.uid}:${w.email}:${w.active}:${w.assignedAdminEmail}`),
            ar: currentSettings.accessRules.length,
            st: currentSettings.stores,
            wh: currentSettings.warehouses,
            gr: currentSettings.groups,
            ct: currentSettings.categories,
            lic: effectiveLic ? `${effectiveLic.expireAt}:${effectiveLic.planType}:${effectiveLic.developerUpdatedAt}` : '',
          });
          const settingsSyncKey = `drpos_ws_settings_sync_v1_${uid}`;
          let prevSig = '';
          try {
            prevSig = window.localStorage.getItem(settingsSyncKey) || '';
          } catch {
            // Ignore storage access errors
          }
          if (settingsSyncSig !== prevSig) {
            void saveWorkspaceSettingsSupabase({
              ownerEmail: currentEmail,
              settings: currentSettings,
              ...(effectiveLic ? { license: effectiveLic } : {}),
            }).then((ok) => {
              if (ok) {
                try {
                  window.localStorage.setItem(settingsSyncKey, settingsSyncSig);
                } catch {
                  // Ignore storage access errors
                }
              }
            });
          }
        }
        if (!isWarehouseViewer && !legacyCleanupTriggered && !rootFromCache) {
          legacyCleanupTriggered = true;
          if (typeof window !== 'undefined') {
            legacyCleanupTimer = window.setTimeout(() => {
              legacyCleanupTimer = null;
              if (
                disposed ||
                nonRetryableHalted ||
                supabaseModeActive ||
                isSupabaseConfiguredOnServer()
              ) {
                return;
              }
              void cleanupLegacySampleDataIfNeeded(uid, d, db).catch(() => {});
            }, 4000);
          }
        }
        syncEffectiveLicenseToWorkspaceDoc();
        emit();
      },
      (err) => {
        handleListenerFailure('root', OperationType.GET, wsPath, err, attachRootListener);
      }
    );
  };
  listenerReattachers.set('root', attachRootListener);
  if (isFirestoreQuotaCooldownActive()) {
    rootQuotaBlocked = true;
    activateQuotaRootFallbackIfReady();
  }

  const attachDeveloperVaultListener = () => {
    if (
      disposed ||
      nonRetryableHalted ||
      supabaseModeActive ||
      isSupabaseConfiguredOnServer() ||
      isFirestoreQuotaCooldownActive()
    ) {
      return;
    }
    unsubDeveloperVault();
    unsubDeveloperVault = subscribeToDeveloperVault(
      (nextVault) => {
        if (disposed || nonRetryableHalted || supabaseModeActive) return;
        vaultData = nextVault;
        syncEffectiveLicenseToWorkspaceDoc();
        emit();
      },
      (err) => {
        if (isQuotaFirestoreError(err)) {
          markFirestoreQuotaExhausted();
          unsubDeveloperVault();
        }
        // Non-fatal fallback; periodic server sync remains active
      }
    );
  };
  listenerReattachers.set('developerVault', attachDeveloperVaultListener);
  // Defer root/developerVault Firestore listeners until initOperationalBackend confirms Supabase is not configured

  const productsCol = collection(db, 'workspaces', uid, 'products');
  const productsQuery = isWarehouseViewer
    ? query(
        productsCol,
        where('ownerUid', '==', uid),
        where('warehouseUids', 'array-contains', warehouseViewerUid)
      )
    : query(productsCol, where('ownerUid', '==', uid));

  const attachProductsListener = () => {
    if (disposed || nonRetryableHalted) return;
    unsubProducts();
    unsubProducts = onSnapshot(
      productsQuery,
      (snap) => {
        markListenerHealthy('products', !snap.metadata.fromCache);
        products = snap.docs.map((d) => stripProduct(d.data()));
        initialProductsLoaded = true;
        productsDirty = true;
        emit();
      },
      (err) => {
        handleListenerFailure(
          'products',
          OperationType.LIST,
          `${wsPath}/products`,
          err,
          attachProductsListener
        );
      }
    );
  };

  const attachOrdersListener = (withOrderBy: boolean) => {
    if (disposed || nonRetryableHalted) return;
    unsubOrders();
    ordersOrderedQuerySupported = withOrderBy;
    const ordersCol = collection(db, 'workspaces', uid, 'orders');
    const ordersQuery = isWarehouseViewer
      ? withOrderBy
        ? query(
            ordersCol,
            where('ownerUid', '==', uid),
            where('warehouseUids', 'array-contains', warehouseViewerUid),
            orderBy('createdAt', 'desc'),
            limit(ORDERS_PAGE_SIZE)
          )
        : query(
            ordersCol,
            where('ownerUid', '==', uid),
            where('warehouseUids', 'array-contains', warehouseViewerUid),
            limit(ORDERS_PAGE_SIZE)
          )
      : withOrderBy
      ? query(
          ordersCol,
          where('ownerUid', '==', uid),
          orderBy('createdAt', 'desc'),
          limit(ORDERS_PAGE_SIZE)
        )
      : query(ordersCol, where('ownerUid', '==', uid), limit(ORDERS_PAGE_SIZE));

    unsubOrders = onSnapshot(
      ordersQuery,
      (snap) => {
        markListenerHealthy('orders', !snap.metadata.fromCache);
        const nextOrders = snap.docs.map((d) => stripOrder(d.data()));
        const nextOrderIdSet = new Set(nextOrders.map((o) => o.id));
        const tailCreatedAt =
          nextOrders.length > 0 ? nextOrders[nextOrders.length - 1].createdAt : '';
        const removedIds: string[] = [];
        const windowShiftedCandidates: Order[] = [];
        const changedOrders: Order[] = [];

        for (const ch of snap.docChanges()) {
          if (ch.type === 'removed') {
            const removedOrder = stripOrder(ch.doc.data());
            const shiftedPastWindow =
              snap.docs.length >= ORDERS_PAGE_SIZE &&
              ordersOrderedQuerySupported &&
              Boolean(tailCreatedAt) &&
              Boolean(removedOrder.createdAt) &&
              removedOrder.createdAt <= tailCreatedAt;

            if (shiftedPastWindow) {
              windowShiftedCandidates.push(removedOrder);
            } else {
              deletedOrderIds.add(ch.doc.id);
              removedIds.push(ch.doc.id);
            }
          } else {
            deletedOrderIds.delete(ch.doc.id);
            if (initialOrdersLoaded) {
              changedOrders.push(stripOrder(ch.doc.data()));
            }
          }
        }

        if (windowShiftedCandidates.length > 0 && !nonRetryableHalted) {
          const existingOlder = new Set(olderOrders.map((o) => o.id));
          const toPreserve = windowShiftedCandidates.filter(
            (o) => o.id && !deletedOrderIds.has(o.id) && !nextOrderIdSet.has(o.id) && !existingOlder.has(o.id)
          );
          if (toPreserve.length > 0) {
            olderOrders = [...toPreserve, ...olderOrders];
          }
          // Verify asynchronously whether shifted-out docs actually still exist on Firestore server
          for (const candidate of windowShiftedCandidates) {
            if (!candidate.id || disposed || nonRetryableHalted) continue;
            void getDocFromServer(doc(db, 'workspaces', uid, 'orders', candidate.id))
              .then((serverSnap) => {
                if (disposed || nonRetryableHalted) return;
                if (!serverSnap.exists()) {
                  evictOrders([candidate.id]);
                  if (!isWarehouseViewer) {
                    deleteOrdersFromMongoBackground([candidate.id]);
                  }
                }
              })
              .catch(() => {
                // Keep preserved candidate if offline / server check transient failure
              });
          }
        }

        if (olderOrders.length > 0 && (removedIds.length > 0 || nextOrderIdSet.size > 0)) {
          const removedSet = new Set(removedIds);
          olderOrders = olderOrders.filter(
            (o) => !removedSet.has(o.id) && !nextOrderIdSet.has(o.id) && !deletedOrderIds.has(o.id)
          );
        }

        const newlyArrived: Order[] = [];
        if (!initialOrdersLoaded) {
          for (const o of nextOrders) knownOrderIds.add(o.id);
          initialOrdersLoaded = true;
        } else {
          for (const o of nextOrders) {
            if (!knownOrderIds.has(o.id)) {
              knownOrderIds.add(o.id);
              newlyArrived.push(o);
            }
          }
        }
        liveOrders = nextOrders;
        ordersDirty = true;
        liveOrdersTailDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
        if (!hasPaginatedOrders) {
          hasMoreOrders = snap.docs.length >= ORDERS_PAGE_SIZE;
        }
        if (!isWarehouseViewer) {
          triggerMongoBackfillIfReady();
          if (changedOrders.length > 0) {
            syncOrdersToMongoBackground(changedOrders);
          }
          if (removedIds.length > 0) {
            deleteOrdersFromMongoBackground(removedIds);
          }
        }
        emit(newlyArrived);
      },
      (err) => {
        if (withOrderBy && isFailedPreconditionError(err) && !disposed && !nonRetryableHalted) {
          attachOrdersListener(false);
          return;
        }
        handleListenerFailure('orders', OperationType.LIST, `${wsPath}/orders`, err, () =>
          attachOrdersListener(ordersOrderedQuerySupported)
        );
      }
    );
  };

  const attachStaffListener = () => {
    if (isWarehouseViewer || disposed || nonRetryableHalted) return;
    unsubStaff();
    unsubStaff = onSnapshot(
      query(collection(db, 'workspaces', uid, 'staff'), where('ownerUid', '==', uid)),
      (snap) => {
        markListenerHealthy('staff', !snap.metadata.fromCache);
        staff = snap.docs.map((d) => stripStaff(d.data()));
        initialStaffLoaded = true;
        staffDirty = true;
        emit();
      },
      (err) => {
        handleListenerFailure(
          'staff',
          OperationType.LIST,
          `${wsPath}/staff`,
          err,
          attachStaffListener
        );
      }
    );
  };

  const attachPricesListener = () => {
    if (isWarehouseViewer || disposed || nonRetryableHalted) return;
    unsubPrices();
    unsubPrices = onSnapshot(
      query(collection(db, 'workspaces', uid, 'priceRecords'), where('ownerUid', '==', uid)),
      (snap) => {
        markListenerHealthy('priceRecords', !snap.metadata.fromCache);
        priceRecords = snap.docs.map((d) => stripPriceRecord(d.data()));
        initialPricesLoaded = true;
        pricesDirty = true;
        emit();
      },
      (err) => {
        handleListenerFailure(
          'priceRecords',
          OperationType.LIST,
          `${wsPath}/priceRecords`,
          err,
          attachPricesListener
        );
      }
    );
  };

  const attachStockLogsListener = (withOrderBy: boolean) => {
    if (isWarehouseViewer || disposed || nonRetryableHalted) return;
    unsubStockLogs();
    stockLogsOrderedQuerySupported = withOrderBy;
    const stockLogsCol = collection(db, 'workspaces', uid, 'stockLogs');
    const stockLogsQuery = withOrderBy
      ? query(
          stockLogsCol,
          where('ownerUid', '==', uid),
          orderBy('createdAt', 'desc'),
          limit(STOCK_LOGS_PAGE_SIZE)
        )
      : query(stockLogsCol, where('ownerUid', '==', uid), limit(STOCK_LOGS_PAGE_SIZE));

    unsubStockLogs = onSnapshot(
      stockLogsQuery,
      (snap) => {
        markListenerHealthy('stockLogs', !snap.metadata.fromCache);
        const nextLogs = snap.docs.map((d) => stripStockLog(d.data()));
        const nextLogIdSet = new Set(nextLogs.map((l) => l.id));
        const tailCreatedAt = nextLogs.length > 0 ? nextLogs[nextLogs.length - 1].createdAt : '';
        const removedLogIds: string[] = [];
        const windowShiftedLogs: StockLogEntry[] = [];
        const changedLogs: StockLogEntry[] = [];

        for (const ch of snap.docChanges()) {
          if (ch.type === 'removed') {
            const removedLog = stripStockLog(ch.doc.data());
            const shiftedPastWindow =
              snap.docs.length >= STOCK_LOGS_PAGE_SIZE &&
              stockLogsOrderedQuerySupported &&
              Boolean(tailCreatedAt) &&
              Boolean(removedLog.createdAt) &&
              removedLog.createdAt <= tailCreatedAt;

            if (shiftedPastWindow) {
              windowShiftedLogs.push(removedLog);
            } else {
              deletedStockLogIds.add(ch.doc.id);
              removedLogIds.push(ch.doc.id);
            }
          } else {
            deletedStockLogIds.delete(ch.doc.id);
            if (initialStockLogsLoaded) {
              changedLogs.push(stripStockLog(ch.doc.data()));
            }
          }
        }

        if (windowShiftedLogs.length > 0 && !nonRetryableHalted) {
          const existingOlder = new Set(olderStockLogs.map((l) => l.id));
          const toPreserve = windowShiftedLogs.filter(
            (l) => l.id && !deletedStockLogIds.has(l.id) && !nextLogIdSet.has(l.id) && !existingOlder.has(l.id)
          );
          if (toPreserve.length > 0) {
            olderStockLogs = [...toPreserve, ...olderStockLogs];
          }
          for (const candidate of windowShiftedLogs) {
            if (!candidate.id || disposed || nonRetryableHalted) continue;
            void getDocFromServer(doc(db, 'workspaces', uid, 'stockLogs', candidate.id))
              .then((serverSnap) => {
                if (disposed || nonRetryableHalted) return;
                if (!serverSnap.exists()) {
                  deletedStockLogIds.add(candidate.id);
                  olderStockLogs = olderStockLogs.filter((l) => l.id !== candidate.id);
                  liveStockLogs = liveStockLogs.filter((l) => l.id !== candidate.id);
                  stockLogsDirty = true;
                  deleteStockLogsFromMongoBackground([candidate.id]);
                  emit();
                }
              })
              .catch(() => {});
          }
        }

        if (olderStockLogs.length > 0 && (removedLogIds.length > 0 || nextLogIdSet.size > 0)) {
          const removedSet = new Set(removedLogIds);
          olderStockLogs = olderStockLogs.filter(
            (l) => !removedSet.has(l.id) && !nextLogIdSet.has(l.id) && !deletedStockLogIds.has(l.id)
          );
        }

        initialStockLogsLoaded = true;
        liveStockLogs = nextLogs;
        stockLogsDirty = true;
        liveStockLogsTailDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
        if (!hasPaginatedStockLogs) {
          hasMoreStockLogs = snap.docs.length >= STOCK_LOGS_PAGE_SIZE;
        }
        triggerMongoBackfillIfReady();
        if (changedLogs.length > 0) {
          syncStockLogsToMongoBackground(changedLogs);
        }
        if (removedLogIds.length > 0) {
          deleteStockLogsFromMongoBackground(removedLogIds);
        }
        emit();
      },
      (err) => {
        if (withOrderBy && isFailedPreconditionError(err) && !disposed && !nonRetryableHalted) {
          attachStockLogsListener(false);
          return;
        }
        handleListenerFailure('stockLogs', OperationType.LIST, `${wsPath}/stockLogs`, err, () =>
          attachStockLogsListener(stockLogsOrderedQuerySupported)
        );
      }
    );
  };

  const attachProblemsListener = () => {
    if (isWarehouseViewer || disposed || nonRetryableHalted) return;
    unsubProblems();
    unsubProblems = onSnapshot(
      query(collection(db, 'workspaces', uid, 'problemCustomers'), where('ownerUid', '==', uid)),
      (snap) => {
        markListenerHealthy('problemCustomers', !snap.metadata.fromCache);
        problemCustomers = snap.docs.map((d) => stripProblemCustomer(d.data()));
        initialProblemsLoaded = true;
        problemsDirty = true;
        emit();
      },
      (err) => {
        handleListenerFailure(
          'problemCustomers',
          OperationType.LIST,
          `${wsPath}/problemCustomers`,
          err,
          attachProblemsListener
        );
      }
    );
  };

  const attachFirestoreSubcollectionFallback = () => {
    if (disposed || nonRetryableHalted || supabaseModeActive || isSupabaseActiveCached()) return;
    if (!isFirestoreQuotaCooldownActive()) {
      attachRootListener();
      attachDeveloperVaultListener();
    }
    listenerReattachers.set('products', attachProductsListener);
    attachProductsListener();

    listenerReattachers.set('orders', () => attachOrdersListener(ordersOrderedQuerySupported));
    attachOrdersListener(true);

    if (!isWarehouseViewer) {
      listenerReattachers.set('staff', attachStaffListener);
      attachStaffListener();

      listenerReattachers.set('priceRecords', attachPricesListener);
      attachPricesListener();

      listenerReattachers.set('stockLogs', () =>
        attachStockLogsListener(stockLogsOrderedQuerySupported)
      );
      attachStockLogsListener(true);

      listenerReattachers.set('problemCustomers', attachProblemsListener);
      attachProblemsListener();
    }
  };

  const applyLocalSupabaseDelta = (ev: SupabaseDeltaPayload): Order[] => {
    let mutated = false;
    const newlyArrived: Order[] = [];

    if (Array.isArray(ev.updatedProducts) && ev.updatedProducts.length > 0) {
      const map = new Map(products.map((p) => [p.id, p]));
      for (const up of ev.updatedProducts) {
        if (up?.id && !deletedProductIds.has(up.id)) {
          map.set(up.id, up);
          mutated = true;
          productsDirty = true;
        }
      }
      if (mutated) products = Array.from(map.values());
    }

    if (ev.product?.id && !deletedProductIds.has(ev.product.id)) {
      const idx = products.findIndex((p) => p.id === ev.product!.id);
      if (idx >= 0) products[idx] = ev.product;
      else products = [...products, ev.product];
      productsDirty = true;
      mutated = true;
    }

    if (Array.isArray(ev.deletedProductIds) && ev.deletedProductIds.length > 0) {
      const rm = new Set(ev.deletedProductIds);
      for (const id of ev.deletedProductIds) deletedProductIds.add(id);
      products = products.filter((p) => !rm.has(p.id));
      productsDirty = true;
      mutated = true;
    }

    if (ev.order?.id && !deletedOrderIds.has(ev.order.id)) {
      if (!knownOrderIds.has(ev.order.id)) {
        knownOrderIds.add(ev.order.id);
        newlyArrived.push(ev.order);
      }
      const li = liveOrders.findIndex((o) => o.id === ev.order!.id);
      if (li >= 0) liveOrders[li] = ev.order;
      else liveOrders = [ev.order, ...liveOrders];
      ordersDirty = true;
      mutated = true;
    }

    if (Array.isArray(ev.deletedOrderIds) && ev.deletedOrderIds.length > 0) {
      const rm = new Set(ev.deletedOrderIds);
      for (const id of ev.deletedOrderIds) deletedOrderIds.add(id);
      liveOrders = liveOrders.filter((o) => !rm.has(o.id));
      olderOrders = olderOrders.filter((o) => !rm.has(o.id));
      ordersDirty = true;
      mutated = true;
    }

    if (ev.stockLog?.id && !deletedStockLogIds.has(ev.stockLog.id)) {
      const li = liveStockLogs.findIndex((l) => l.id === ev.stockLog!.id);
      if (li >= 0) liveStockLogs[li] = ev.stockLog;
      else liveStockLogs = [ev.stockLog, ...liveStockLogs];
      stockLogsDirty = true;
      mutated = true;
    }

    if (ev.staff?.id && !deletedStaffIds.has(ev.staff.id)) {
      const idx = staff.findIndex((s) => s.id === ev.staff!.id);
      if (idx >= 0) staff[idx] = ev.staff;
      else staff = [...staff, ev.staff];
      staffDirty = true;
      mutated = true;
    }

    if (Array.isArray(ev.deletedStaffIds) && ev.deletedStaffIds.length > 0) {
      const rm = new Set(ev.deletedStaffIds);
      for (const id of ev.deletedStaffIds) deletedStaffIds.add(id);
      staff = staff.filter((s) => !rm.has(s.id));
      staffDirty = true;
      mutated = true;
    }

    if (ev.priceRecord?.id && !deletedPriceIds.has(ev.priceRecord.id)) {
      const idx = priceRecords.findIndex((p) => p.id === ev.priceRecord!.id);
      if (idx >= 0) priceRecords[idx] = ev.priceRecord;
      else priceRecords = [ev.priceRecord, ...priceRecords];
      pricesDirty = true;
      mutated = true;
    }

    if (Array.isArray(ev.deletedPriceIds) && ev.deletedPriceIds.length > 0) {
      const rm = new Set(ev.deletedPriceIds);
      for (const id of ev.deletedPriceIds) deletedPriceIds.add(id);
      priceRecords = priceRecords.filter((p) => !rm.has(p.id));
      pricesDirty = true;
      mutated = true;
    }

    if (
      ev.problemCustomer?.id &&
      !deletedProblemIds.has(ev.problemCustomer.id) &&
      (isGlobalProblemSyncEnabled() ||
        !ev.problemCustomer.ownerUid ||
        ev.problemCustomer.ownerUid === uid)
    ) {
      const idx = problemCustomers.findIndex((c) => c.id === ev.problemCustomer!.id);
      if (idx >= 0) problemCustomers[idx] = ev.problemCustomer;
      else problemCustomers = [ev.problemCustomer, ...problemCustomers];
      problemsDirty = true;
      mutated = true;
    }

    if (Array.isArray(ev.deletedProblemIds) && ev.deletedProblemIds.length > 0) {
      const rm = new Set(ev.deletedProblemIds);
      for (const id of ev.deletedProblemIds) deletedProblemIds.add(id);
      problemCustomers = problemCustomers.filter((c) => !rm.has(c.id));
      problemsDirty = true;
      mutated = true;
    }

    if (ev.kind === 'settings' && !isWarehouseViewer) {
      if (ev.settings) {
        const prevGlobalSync = isGlobalProblemSyncEnabled();
        currentSettings = {
          ...defaultSettings(currentEmail, displayName),
          ...ev.settings,
        };
        hasTrustedSettings = true;
        hasAuthoritativeSupabaseSettings = true;
        reconcileGlobalProblemSyncState(prevGlobalSync);
        mutated = true;
      }
      if (ev.license) {
        docLicense = ev.license;
        mutated = true;
      }
    }

    if (mutated) {
      emit(newlyArrived);
    }
    return newlyArrived;
  };

  const pullGlobalProblemCustomersNow = async () => {
    if (
      disposed ||
      !supabaseModeActive ||
      !isGlobalProblemSyncEnabled() ||
      globalProblemPullInFlight
    ) {
      return;
    }
    globalProblemPullInFlight = true;
    try {
      const res = await fetchGlobalProblemCustomersSupabase();
      if (disposed || !res.ok || !isGlobalProblemSyncEnabled()) return;
      for (const delId of res.deletedProblemIds) {
        deletedProblemIds.add(delId);
      }
      const nextMap = new Map<string, ProblemCustomer>();
      for (const ownC of problemCustomers) {
        if (ownC?.id && (!ownC.ownerUid || ownC.ownerUid === uid) && !deletedProblemIds.has(ownC.id)) {
          nextMap.set(ownC.id, ownC);
        }
      }
      for (const c of res.problemCustomers) {
        if (c?.id && !deletedProblemIds.has(c.id)) {
          nextMap.set(c.id, c);
        }
      }
      problemCustomers = Array.from(nextMap.values());
      problemsDirty = true;
      emit();
    } finally {
      globalProblemPullInFlight = false;
    }
  };

  function reconcileGlobalProblemSyncState(prevEnabled: boolean, pullIfEnabled = false): void {
    if (disposed || !supabaseModeActive || isWarehouseViewer) return;
    const nowEnabled = isGlobalProblemSyncEnabled();
    if (nowEnabled) {
      if (!globalProblemRealtimeAttached) {
        globalProblemRealtimeUnsub();
        globalProblemRealtimeAttached = true;
        globalProblemRealtimeUnsub = subscribeToGlobalProblemCustomersRealtime((ev) => {
          if (disposed || !supabaseModeActive || !isGlobalProblemSyncEnabled()) return;
          if (ev.originUid && ev.originUid === uid) return;
          scheduleSupabaseDeltaCheck();
        });
      }
      if (!prevEnabled || pullIfEnabled) {
        void pullGlobalProblemCustomersNow();
      }
    } else {
      if (globalProblemRealtimeAttached) {
        globalProblemRealtimeUnsub();
        globalProblemRealtimeUnsub = () => {};
        globalProblemRealtimeAttached = false;
      }
      const ownOnly = problemCustomers.filter((c) => !c.ownerUid || c.ownerUid === uid);
      if (ownOnly.length !== problemCustomers.length) {
        problemCustomers = ownOnly;
        problemsDirty = true;
      }
    }
  }

  const runSupabaseDeltaCheck = async () => {
    if (disposed || !supabaseModeActive || supabaseDeltaInFlight || !lastSupabaseDeltaCursor) return;
    supabaseDeltaInFlight = true;
    try {
      const globalSyncAtStart = isGlobalProblemSyncEnabled();
      const delta = await fetchSupabaseChanges(lastSupabaseDeltaCursor, false, globalSyncAtStart);
      if (disposed || !delta || !delta.ok) return;
      if (delta.serverNow) {
        lastSupabaseDeltaCursor = delta.serverNow;
      }
      if (delta.workspaceDeleted) {
        callbacks.onDeleted();
        return;
      }

      let mutated = false;
      const newlyArrived: Order[] = [];

      if (delta.tombstones.products.length > 0) {
        const rm = new Set(delta.tombstones.products);
        for (const id of delta.tombstones.products) deletedProductIds.add(id);
        const next = products.filter((p) => !rm.has(p.id));
        if (next.length !== products.length) {
          products = next;
          productsDirty = true;
          mutated = true;
        }
      }
      if (delta.products.length > 0) {
        const map = new Map(products.map((p) => [p.id, p]));
        for (const p of delta.products) {
          if (p?.id && !deletedProductIds.has(p.id)) {
            map.set(p.id, p);
            productsDirty = true;
            mutated = true;
          }
        }
        products = Array.from(map.values());
      }

      if (delta.tombstones.orders.length > 0) {
        const rm = new Set(delta.tombstones.orders);
        for (const id of delta.tombstones.orders) deletedOrderIds.add(id);
        const nLive = liveOrders.filter((o) => !rm.has(o.id));
        const nOlder = olderOrders.filter((o) => !rm.has(o.id));
        if (nLive.length !== liveOrders.length || nOlder.length !== olderOrders.length) {
          liveOrders = nLive;
          olderOrders = nOlder;
          ordersDirty = true;
          mutated = true;
        }
      }
      if (delta.orders.length > 0) {
        const liveMap = new Map(liveOrders.map((o, i) => [o.id, i]));
        const olderMap = new Map(olderOrders.map((o, i) => [o.id, i]));
        const unshifted: Order[] = [];
        for (const o of delta.orders) {
          if (!o?.id || deletedOrderIds.has(o.id)) continue;
          if (!knownOrderIds.has(o.id)) {
            knownOrderIds.add(o.id);
            newlyArrived.push(o);
          }
          const li = liveMap.get(o.id);
          if (li !== undefined) {
            liveOrders[li] = o;
          } else {
            const oi = olderMap.get(o.id);
            if (oi !== undefined) {
              olderOrders[oi] = o;
            } else {
              const ui = unshifted.findIndex((x) => x.id === o.id);
              if (ui >= 0) unshifted[ui] = o;
              else unshifted.push(o);
            }
          }
          ordersDirty = true;
          mutated = true;
        }
        if (unshifted.length > 0) {
          liveOrders = [...unshifted, ...liveOrders];
        }
      }

      if (delta.tombstones.stockLogs.length > 0) {
        const rm = new Set(delta.tombstones.stockLogs);
        for (const id of delta.tombstones.stockLogs) deletedStockLogIds.add(id);
        liveStockLogs = liveStockLogs.filter((l) => !rm.has(l.id));
        olderStockLogs = olderStockLogs.filter((l) => !rm.has(l.id));
        stockLogsDirty = true;
        mutated = true;
      }
      if (delta.stockLogs.length > 0) {
        const map = new Map(liveStockLogs.map((l) => [l.id, l]));
        for (const l of delta.stockLogs) {
          if (l?.id && !deletedStockLogIds.has(l.id)) {
            map.set(l.id, l);
            stockLogsDirty = true;
            mutated = true;
          }
        }
        liveStockLogs = Array.from(map.values());
      }

      if (delta.tombstones.staff.length > 0 || delta.staff.length > 0) {
        const rm = new Set(delta.tombstones.staff);
        for (const id of delta.tombstones.staff) deletedStaffIds.add(id);
        const map = new Map(staff.filter((s) => !rm.has(s.id)).map((s) => [s.id, s]));
        for (const s of delta.staff) {
          if (s?.id && !deletedStaffIds.has(s.id)) map.set(s.id, s);
        }
        staff = Array.from(map.values());
        staffDirty = true;
        mutated = true;
      }

      if (delta.tombstones.priceRecords.length > 0 || delta.priceRecords.length > 0) {
        const rm = new Set(delta.tombstones.priceRecords);
        for (const id of delta.tombstones.priceRecords) deletedPriceIds.add(id);
        const map = new Map(priceRecords.filter((p) => !rm.has(p.id)).map((p) => [p.id, p]));
        for (const p of delta.priceRecords) {
          if (p?.id && !deletedPriceIds.has(p.id)) map.set(p.id, p);
        }
        priceRecords = Array.from(map.values());
        pricesDirty = true;
        mutated = true;
      }

      if (!isWarehouseViewer) {
        if (delta.workspaceSettings) {
          const prevGlobalSync = isGlobalProblemSyncEnabled();
          currentSettings = {
            ...defaultSettings(currentEmail, displayName),
            ...delta.workspaceSettings,
          };
          hasTrustedSettings = true;
          hasAuthoritativeSupabaseSettings = true;
          reconcileGlobalProblemSyncState(prevGlobalSync);
          mutated = true;
        }
        if (delta.workspaceLicense) {
          docLicense = delta.workspaceLicense;
          mutated = true;
        }
      }

      if (
        (delta.tombstones.problemCustomers.length > 0 || delta.problemCustomers.length > 0) &&
        isGlobalProblemSyncEnabled()
      ) {
        const rm = new Set(delta.tombstones.problemCustomers);
        for (const id of delta.tombstones.problemCustomers) deletedProblemIds.add(id);
        const map = new Map(
          problemCustomers.filter((c) => !rm.has(c.id)).map((c) => [c.id, c])
        );
        for (const c of delta.problemCustomers) {
          if (c?.id && !deletedProblemIds.has(c.id)) map.set(c.id, c);
        }
        problemCustomers = Array.from(map.values());
        problemsDirty = true;
        mutated = true;
      } else if (delta.tombstones.problemCustomers.length > 0 || delta.problemCustomers.length > 0) {
        const rm = new Set(delta.tombstones.problemCustomers);
        for (const id of delta.tombstones.problemCustomers) deletedProblemIds.add(id);
        const map = new Map(
          problemCustomers
            .filter((c) => !rm.has(c.id) && (!c.ownerUid || c.ownerUid === uid))
            .map((c) => [c.id, c])
        );
        for (const c of delta.problemCustomers) {
          if (c?.id && !deletedProblemIds.has(c.id) && (!c.ownerUid || c.ownerUid === uid)) {
            map.set(c.id, c);
          }
        }
        problemCustomers = Array.from(map.values());
        problemsDirty = true;
        mutated = true;
      }

      if (mutated) {
        emit(newlyArrived);
      }
    } finally {
      supabaseDeltaInFlight = false;
    }
  };

  const scheduleSupabaseDeltaCheck = () => {
    if (disposed || !supabaseModeActive || typeof window === 'undefined') return;
    if (supabaseDeltaDebounceTimer !== null) return;
    supabaseDeltaDebounceTimer = window.setTimeout(() => {
      supabaseDeltaDebounceTimer = null;
      void runSupabaseDeltaCheck();
    }, 75);
  };

  const scheduleSupabaseRecoveryRetry = () => {
    if (disposed || supabaseModeActive || typeof window === 'undefined') return;
    if (supabaseRecoveryTimer !== null) return;
    supabaseRecoveryTimer = window.setInterval(() => {
      if (disposed || supabaseModeActive) {
        if (supabaseRecoveryTimer !== null) {
          window.clearInterval(supabaseRecoveryTimer);
          supabaseRecoveryTimer = null;
        }
        return;
      }
      void initOperationalBackend(true);
    }, 15_000);
  };

  const initOperationalBackend = async (forceStatusCheck = false): Promise<void> => {
    if (disposed || supabaseModeActive) return;
    if (initOperationalInFlight) {
      if (activeInitOperationalPromise) {
        await activeInitOperationalPromise;
      }
      return;
    }
    initOperationalInFlight = true;
    const runPromise = (async () => {
    try {
      const supaReady = await ensureSupabaseAvailable(forceStatusCheck);
      supabaseStatusChecked = true;
      if (disposed) return;
      if (!supaReady) {
        if (isSupabaseConfiguredOnServer()) {
          // Supabase is configured on the server (e.g. missing GRANT or schema); do NOT burn Firestore quota
          pendingRootQuotaError = null;
          syncErrorReported = true;
          callbacks.onError(new Error(getSupabaseDiagnosticMessage()));
          scheduleSupabaseRecoveryRetry();
          return;
        }
        if (!nonRetryableHalted) {
          attachFirestoreSubcollectionFallback();
        }
        if (!isWarehouseViewer && (liveOrders.length === 0 || !hasTrustedSettings)) {
          const [mongoOrd, mongoStk, mongoWs] = await Promise.all([
            liveOrders.length === 0
              ? queryMoreOrdersFromMongo({ cursorCreatedAt: '', excludeIds: [], limit: ORDERS_PAGE_SIZE })
              : Promise.resolve({ usedMongo: false, orders: [] as Order[], hasMore: false, nextCursor: '' }),
            liveStockLogs.length === 0
              ? queryMoreStockLogsFromMongo({ cursorCreatedAt: '', excludeIds: [], limit: STOCK_LOGS_PAGE_SIZE })
              : Promise.resolve({ usedMongo: false, stockLogs: [] as StockLogEntry[], hasMore: false, nextCursor: '' }),
            !hasTrustedSettings || !docLicense
              ? loadWorkspaceSettingsFromMongo()
              : Promise.resolve<{
                  usedMongo: boolean;
                  settings?: WorkspaceSettings;
                  license?: WorkspaceLicense;
                }>({ usedMongo: false }),
          ]);
          if (!disposed) {
            let hydratedMongoAnything = false;
            if (mongoOrd.usedMongo && mongoOrd.orders.length > 0 && liveOrders.length === 0) {
              liveOrders = mongoOrd.orders;
              globalContiguousCursor =
                mongoOrd.nextCursor ||
                mongoOrd.orders[mongoOrd.orders.length - 1]?.createdAt ||
                '';
              globalHasMoreOrders = mongoOrd.hasMore;
              mongoOrdersCursor = globalContiguousCursor;
              scopedOrdersPagination.clear();
              hasMoreOrders = mongoOrd.hasMore;
              for (const o of liveOrders) if (o?.id) knownOrderIds.add(o.id);
              initialOrdersLoaded = true;
              ordersDirty = true;
              hydratedMongoAnything = true;
            }
            if (mongoStk.usedMongo && mongoStk.stockLogs.length > 0 && liveStockLogs.length === 0) {
              liveStockLogs = mongoStk.stockLogs;
              hasMoreStockLogs = mongoStk.hasMore;
              initialStockLogsLoaded = true;
              stockLogsDirty = true;
              hydratedMongoAnything = true;
            }
            if (mongoWs.usedMongo) {
              if (!hasTrustedSettings && mongoWs.settings) {
                currentSettings = {
                  ...defaultSettings(currentEmail, displayName),
                  ...mongoWs.settings,
                };
                hasTrustedSettings = true;
                hydratedMongoAnything = true;
              }
              if (!docLicense && mongoWs.license) {
                docLicense = mongoWs.license;
                hydratedMongoAnything = true;
              }
              if (hasFallbackSettings && !mongoWs.settings) {
                void saveWorkspaceSettingsToMongo(currentEmail, currentSettings, docLicense || null);
              }
            }
            if (hydratedMongoAnything) {
              activateQuotaRootFallbackIfReady();
              emit();
            }
          }
        }
        return;
      }

      const boot = await bootstrapSupabaseWorkspace({
        ordersLimit: 200,
        stockLogsLimit: STOCK_LOGS_PAGE_SIZE,
        includeMonitoring: false,
      });
      if (disposed) return;

      if (!boot || !boot.ok) {
        if (isSupabaseConfiguredOnServer()) {
          pendingRootQuotaError = null;
          syncErrorReported = true;
          callbacks.onError(new Error(getSupabaseDiagnosticMessage()));
          scheduleSupabaseRecoveryRetry();
          return;
        }
        if (!nonRetryableHalted) {
          attachFirestoreSubcollectionFallback();
        }
        return;
      }

      if (supabaseRecoveryTimer !== null && typeof window !== 'undefined') {
        window.clearInterval(supabaseRecoveryTimer);
        supabaseRecoveryTimer = null;
      }

      supabaseModeActive = true;
      clearAllRetryTimers();
      detachAllListeners();
      rootQuotaBlocked = false;
      rootFromCache = false;
      rootReady = true;
      pendingRootQuotaError = null;
      lastSupabaseDeltaCursor = boot.serverNow;
      if (syncErrorReported) {
        syncErrorReported = false;
        callbacks.onRecovered?.();
      }

      for (const id of boot.tombstones.orders) deletedOrderIds.add(id);
      for (const id of boot.tombstones.stockLogs) deletedStockLogIds.add(id);
      for (const id of boot.tombstones.products) deletedProductIds.add(id);
      for (const id of boot.tombstones.staff) deletedStaffIds.add(id);
      for (const id of boot.tombstones.priceRecords) deletedPriceIds.add(id);
      for (const id of boot.tombstones.problemCustomers) deletedProblemIds.add(id);

      const bootOrderIdSet = new Set(boot.orders.map((o) => o.id));
      const priorLoadedOrders = [...liveOrders, ...olderOrders].filter(
        (o) => o?.id && !deletedOrderIds.has(o.id) && !bootOrderIdSet.has(o.id)
      );
      products = boot.products;
      liveOrders = boot.orders;
      if (priorLoadedOrders.length > 0) {
        olderOrders = mergePaginatedById(olderOrders, priorLoadedOrders, deletedOrderIds, (a, b) =>
          b.createdAt.localeCompare(a.createdAt)
        );
      }
      staff = boot.staff;
      priceRecords = boot.priceRecords;
      liveStockLogs = boot.stockLogs;
      problemCustomers = boot.problemCustomers;
      globalContiguousCursor =
        boot.orders.length > 0 ? boot.orders[boot.orders.length - 1].createdAt : '';
      globalHasMoreOrders = boot.hasMoreOrders;
      mongoOrdersCursor = globalContiguousCursor;
      scopedOrdersPagination.clear();
      hasMoreOrders = boot.hasMoreOrders;
      hasMoreStockLogs = boot.hasMoreStockLogs;

      // One-time seamless Firestore -> Supabase backfill if Supabase workspace is empty
      const supaIsEmpty =
        products.length === 0 &&
        liveOrders.length === 0 &&
        staff.length === 0 &&
        priceRecords.length === 0 &&
        liveStockLogs.length === 0 &&
        problemCustomers.length === 0;
      const backfillKey = `drpos_supa_backfilled_v1_${uid}`;
      const alreadyBackfilled =
        typeof window !== 'undefined' && window.localStorage.getItem(backfillKey) === '1';
      let safeToPurgeNonMgmtFirestore = !supaIsEmpty || alreadyBackfilled;

      if (
        supaIsEmpty &&
        !alreadyBackfilled &&
        !isWarehouseViewer &&
        !nonRetryableHalted &&
        !isFirestoreQuotaCooldownActive()
      ) {
        try {
          const [pSnap, oSnap, sSnap, prSnap, stkSnap, pcSnap] = await Promise.all([
            getDocs(query(collection(db, 'workspaces', uid, 'products'), where('ownerUid', '==', uid))),
            getDocs(query(collection(db, 'workspaces', uid, 'orders'), where('ownerUid', '==', uid), limit(250))),
            getDocs(query(collection(db, 'workspaces', uid, 'staff'), where('ownerUid', '==', uid))),
            getDocs(query(collection(db, 'workspaces', uid, 'priceRecords'), where('ownerUid', '==', uid))),
            getDocs(query(collection(db, 'workspaces', uid, 'stockLogs'), where('ownerUid', '==', uid), limit(150))),
            getDocs(query(collection(db, 'workspaces', uid, 'problemCustomers'), where('ownerUid', '==', uid))),
          ]);
          if (!disposed) {
            const fsProducts = pSnap.docs.map((d) => stripProduct(d.data())).filter((p) => !deletedProductIds.has(p.id));
            const fsOrders = oSnap.docs.map((d) => stripOrder(d.data())).filter((o) => !deletedOrderIds.has(o.id));
            const fsStaff = sSnap.docs.map((d) => stripStaff(d.data())).filter((s) => !deletedStaffIds.has(s.id));
            const fsPrices = prSnap.docs.map((d) => stripPriceRecord(d.data())).filter((p) => !deletedPriceIds.has(p.id));
            const fsLogs = stkSnap.docs.map((d) => stripStockLog(d.data())).filter((l) => !deletedStockLogIds.has(l.id));
            const fsProblems = pcSnap.docs.map((d) => stripProblemCustomer(d.data())).filter((c) => !deletedProblemIds.has(c.id));

            if (
              fsProducts.length > 0 ||
              fsOrders.length > 0 ||
              fsStaff.length > 0 ||
              fsPrices.length > 0 ||
              fsLogs.length > 0 ||
              fsProblems.length > 0
            ) {
              products = fsProducts;
              liveOrders = fsOrders.slice(0, ORDERS_PAGE_SIZE);
              olderOrders = fsOrders.slice(ORDERS_PAGE_SIZE);
              staff = fsStaff;
              priceRecords = fsPrices;
              liveStockLogs = fsLogs.slice(0, STOCK_LOGS_PAGE_SIZE);
              olderStockLogs = fsLogs.slice(STOCK_LOGS_PAGE_SIZE);
              problemCustomers = fsProblems;
              hasMoreOrders = fsOrders.length >= ORDERS_PAGE_SIZE;
              hasMoreStockLogs = fsLogs.length >= STOCK_LOGS_PAGE_SIZE;

              const backfillOk = await backfillWorkspaceToSupabaseOnce(uid, {
                products: fsProducts,
                orders: fsOrders,
                staff: fsStaff,
                priceRecords: fsPrices,
                stockLogs: fsLogs,
                problemCustomers: fsProblems,
              });
              safeToPurgeNonMgmtFirestore = backfillOk;
            } else {
              if (typeof window !== 'undefined') {
                window.localStorage.setItem(backfillKey, '1');
              }
              safeToPurgeNonMgmtFirestore = true;
            }
          }
        } catch (err) {
          if (isQuotaFirestoreError(err)) {
            markFirestoreQuotaExhausted();
          }
          safeToPurgeNonMgmtFirestore = false;
        }
      }

      if (liveOrders.length === 0 && !isWarehouseViewer) {
        const [mongoOrd, mongoStk] = await Promise.all([
          queryMoreOrdersFromMongo({ cursorCreatedAt: '', excludeIds: [], limit: ORDERS_PAGE_SIZE }),
          liveStockLogs.length === 0
            ? queryMoreStockLogsFromMongo({ cursorCreatedAt: '', excludeIds: [], limit: STOCK_LOGS_PAGE_SIZE })
            : Promise.resolve({ usedMongo: false, stockLogs: [] as StockLogEntry[], hasMore: false, nextCursor: '' }),
        ]);
        if (!disposed && mongoOrd.usedMongo) {
          if (mongoOrd.orders.length > 0) {
            liveOrders = mongoOrd.orders;
            globalContiguousCursor =
              mongoOrd.nextCursor ||
              mongoOrd.orders[mongoOrd.orders.length - 1]?.createdAt ||
              '';
            globalHasMoreOrders = mongoOrd.hasMore;
            mongoOrdersCursor = globalContiguousCursor;
            scopedOrdersPagination.clear();
            hasMoreOrders = mongoOrd.hasMore;
          }
          if (mongoStk.usedMongo && mongoStk.stockLogs.length > 0 && liveStockLogs.length === 0) {
            liveStockLogs = mongoStk.stockLogs;
            hasMoreStockLogs = mongoStk.hasMore;
          }
        }
      }

      for (const o of [...liveOrders, ...olderOrders]) {
        if (o?.id) knownOrderIds.add(o.id);
      }

      if (!isWarehouseViewer) {
        if (boot.settings) {
          if (!hasAuthoritativeSupabaseSettings) {
            currentSettings = {
              ...defaultSettings(currentEmail, displayName),
              ...boot.settings,
            };
            hasTrustedSettings = true;
            hasAuthoritativeSupabaseSettings = true;
          }
        } else if (!hasTrustedSettings || rootFromCache || rootQuotaBlocked) {
          const mongoWs = await loadWorkspaceSettingsFromMongo().catch(() => ({ usedMongo: false as const }));
          if (!disposed && mongoWs.usedMongo) {
            if (mongoWs.settings) {
              currentSettings = {
                ...defaultSettings(currentEmail, displayName),
                ...mongoWs.settings,
              };
              hasTrustedSettings = true;
              hasAuthoritativeSupabaseSettings = true;
            }
            if (!docLicense && mongoWs.license) {
              docLicense = mongoWs.license;
            }
          }
        }
        if (!boot.settings && hasTrustedSettings && !disposed) {
          const effLic = resolveEffectiveLicense();
          void saveWorkspaceSettingsSupabase({
            ownerEmail: currentEmail,
            settings: currentSettings,
            ...(effLic ? { license: effLic } : {}),
          }).catch(() => {});
        }
        if (Array.isArray(boot.vaultSubAdmins) && boot.vaultSubAdmins.length > 0) {
          currentSettings = mergeAdminProfilesNonDestructive(currentSettings, boot.vaultSubAdmins);
          if (boot.vaultSubAdmins.length > 1) {
            hasTrustedSettings = true;
          }
        }
        if (boot.license) {
          docLicense = boot.license;
        }
        if (!hasTrustedSettings) {
          hasTrustedSettings = true;
        }
      }

      if (!isGlobalProblemSyncEnabled()) {
        problemCustomers = problemCustomers.filter((c) => !c.ownerUid || c.ownerUid === uid);
      }

      initialProductsLoaded = true;
      initialOrdersLoaded = true;
      initialStaffLoaded = true;
      initialPricesLoaded = true;
      initialStockLogsLoaded = true;
      initialProblemsLoaded = true;
      productsDirty = true;
      ordersDirty = true;
      staffDirty = true;
      pricesDirty = true;
      stockLogsDirty = true;
      problemsDirty = true;

      activateQuotaRootFallbackIfReady();
      emit();
      if (!isWarehouseViewer) {
        triggerMongoBackfillIfReady();
      }

      supabaseRealtimeUnsub();
      const rawBroadcastUnsub = subscribeToSupabaseRealtimeBroadcast(boot.realtimeTopic, (ev) => {
        if (disposed || !supabaseModeActive) return;
        const hasInlinePayload = Boolean(
          ev.order ||
            ev.product ||
            ev.stockLog ||
            ev.staff ||
            ev.priceRecord ||
            ev.problemCustomer ||
            ev.settings ||
            ev.license ||
            ev.updatedProducts?.length ||
            ev.deletedOrderIds?.length ||
            ev.deletedProductIds?.length ||
            ev.deletedStaffIds?.length ||
            ev.deletedPriceIds?.length ||
            ev.deletedProblemIds?.length
        );
        if (hasInlinePayload) {
          applyLocalSupabaseDelta(ev);
        } else if (ev.kind !== 'presence' && ev.kind !== 'activity') {
          scheduleSupabaseDeltaCheck();
        }
      });

      reconcileGlobalProblemSyncState(isGlobalProblemSyncEnabled(), false);

      const scheduleNextSupaPoll = () => {
        if (disposed || !supabaseModeActive || typeof window === 'undefined') return;
        if (supabasePollTimer !== null) {
          window.clearTimeout(supabasePollTimer);
          supabasePollTimer = null;
        }
        const pollMs = isSupabaseRealtimeSubscribed() ? 15_000 : 2_800;
        supabasePollTimer = window.setTimeout(() => {
          supabasePollTimer = null;
          if (disposed || !supabaseModeActive) return;
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
            void runSupabaseDeltaCheck();
          }
          scheduleNextSupaPoll();
        }, pollMs);
      };

      const unsubRealtimeStatus = subscribeRealtimeStatusChange(() => {
        if (!disposed && supabaseModeActive) {
          scheduleNextSupaPoll();
        }
      });

      supabaseRealtimeUnsub = () => {
        rawBroadcastUnsub();
        unsubRealtimeStatus();
      };

      scheduleNextSupaPoll();
    } finally {
      initOperationalInFlight = false;
      activeInitOperationalPromise = null;
      if (emitQueued && rootReady && !disposed) {
        if (emitTimerId !== null && typeof window !== 'undefined') {
          window.clearTimeout(emitTimerId);
          emitTimerId = null;
        }
        flushEmit();
      }
      if (pendingRootQuotaError && !disposed && !supabaseModeActive && !rootReady) {
        const errToReport = pendingRootQuotaError;
        pendingRootQuotaError = null;
        if (!syncErrorReported) {
          syncErrorReported = true;
          callbacks.onError(errToReport);
        }
      } else {
        pendingRootQuotaError = null;
      }
    }
    })();
    activeInitOperationalPromise = runPromise;
    await runPromise;
  };

  void initOperationalBackend();

  const loadMoreOrders = async (scope?: {
    operatorEmail?: string;
    staffName?: string;
  }): Promise<boolean> => {
    if (disposed || loadingOrdersPage) return false;

    const targetStaff = String(scope?.staffName || '').trim();
    const targetOpEmail = String(scope?.operatorEmail || '').trim().toLowerCase();
    const targetStaffKey = targetStaff ? normalizeSaleKey(targetStaff) : '';
    const isScoped = Boolean(targetStaffKey || targetOpEmail);
    const scopeKey = targetStaffKey
      ? `staff:${targetOpEmail}|${targetStaffKey}`
      : targetOpEmail
      ? `op:${targetOpEmail}`
      : 'global';

    // Read the dedicated contiguous cursor for this scope.
    // NEVER compute the cursor from MIN(olderOrders.createdAt) because sparse fetches
    // (unpaid preload, date filter, server search) store old orders inside `olderOrders`,
    // which would jump the cursor over months of paid orders!
    const existingState = scopedOrdersPagination.get(scopeKey);
    const canContinue = existingState
      ? existingState.hasMore
      : supabaseModeActive || Boolean(globalContiguousCursor || mongoOrdersCursor)
      ? globalHasMoreOrders || hasMoreOrders
      : hasMoreOrders;
    if (!canContinue) {
      if (hasMoreOrders) {
        hasMoreOrders = false;
        emit();
      }
      return false;
    }

    const baseCursor =
      existingState?.cursor ||
      globalContiguousCursor ||
      mongoOrdersCursor ||
      (liveOrders.length > 0 ? liveOrders[liveOrders.length - 1].createdAt : '');

    const LOAD_MORE_LIMIT = 80;
    loadingOrdersPage = true;
    try {
      const oldestLoadedCreatedAt = baseCursor;

      if (supabaseModeActive) {
        let supaCursor = oldestLoadedCreatedAt;
        const existingSet = new Set([
          ...liveOrders.map((o) => o.id),
          ...olderOrders.map((o) => o.id),
        ]);
        let collectedFresh: Order[] = [];
        let supaUsedAny = false;
        let lastHasMore = false;
        let lastNextCursor = oldestLoadedCreatedAt;

        for (let attempt = 0; attempt < 8 && !disposed; attempt++) {
          const supaRes = await queryOrdersSupabase({
            cursorCreatedAt: supaCursor,
            ...(targetOpEmail ? { operatorEmail: targetOpEmail } : {}),
            ...(targetStaff ? { staffName: targetStaff } : {}),
            limit: LOAD_MORE_LIMIT,
          });
          if (disposed) return false;
          if (!supaRes.usedSupabase) break;
          supaUsedAny = true;
          hasPaginatedOrders = true;
          lastHasMore = supaRes.hasMore;
          lastNextCursor =
            supaRes.nextCursor ||
            (supaRes.orders.length > 0
              ? supaRes.orders[supaRes.orders.length - 1].createdAt
              : supaCursor);
          const fresh = supaRes.orders.filter(
            (o) => o?.id && !existingSet.has(o.id) && !deletedOrderIds.has(o.id)
          );
          for (const o of fresh) {
            existingSet.add(o.id);
            knownOrderIds.add(o.id);
          }
          collectedFresh = [...collectedFresh, ...fresh];
          if (
            collectedFresh.length > 0 ||
            !supaRes.hasMore ||
            !lastNextCursor ||
            lastNextCursor === supaCursor
          ) {
            break;
          }
          supaCursor = lastNextCursor;
        }

        if (supaUsedAny) {
          scopedOrdersPagination.set(scopeKey, {
            cursor: lastNextCursor,
            hasMore: lastHasMore,
          });
          if (!isScoped) {
            globalContiguousCursor = lastNextCursor;
            globalHasMoreOrders = lastHasMore;
            mongoOrdersCursor = lastNextCursor;
          }
          if (collectedFresh.length > 0) {
            olderOrders = [...olderOrders, ...collectedFresh];
            ordersDirty = true;
            hasMoreOrders = lastHasMore;
            emit();
            return true;
          }
          if (!lastHasMore) {
            hasMoreOrders = false;
            emit();
            return false;
          }
          return false;
        }
      }

      if (oldestLoadedCreatedAt) {
        const excludeIds = [
          ...liveOrders.map((o) => o.id),
          ...olderOrders.slice(-200).map((o) => o.id),
        ];
        const mongoRes = await queryMoreOrdersFromMongo({
          cursorCreatedAt: oldestLoadedCreatedAt,
          excludeIds,
          ...(targetOpEmail ? { operatorEmail: targetOpEmail } : {}),
          ...(targetStaff ? { staffName: targetStaff } : {}),
          limit: LOAD_MORE_LIMIT,
        });
        if (disposed) return false;

        if (mongoRes.usedMongo) {
          hasPaginatedOrders = true;
          const nextCur =
            mongoRes.nextCursor ||
            (mongoRes.orders.length > 0
              ? mongoRes.orders[mongoRes.orders.length - 1].createdAt
              : oldestLoadedCreatedAt);
          scopedOrdersPagination.set(scopeKey, {
            cursor: nextCur,
            hasMore: mongoRes.hasMore,
          });
          if (!isScoped) {
            globalContiguousCursor = nextCur;
            globalHasMoreOrders = mongoRes.hasMore;
            mongoOrdersCursor = nextCur;
          }
          if (mongoRes.orders.length > 0) {
            const existingSet = new Set([
              ...liveOrders.map((o) => o.id),
              ...olderOrders.map((o) => o.id),
            ]);
            const fresh = mongoRes.orders.filter(
              (o) => !existingSet.has(o.id) && !deletedOrderIds.has(o.id)
            );
            for (const o of fresh) {
              knownOrderIds.add(o.id);
            }
            if (fresh.length > 0) {
              olderOrders = [...olderOrders, ...fresh];
              ordersDirty = true;
              hasMoreOrders = mongoRes.hasMore;
              emit();
              return true;
            }
          }
          if (!mongoRes.hasMore) {
            hasMoreOrders = false;
            emit();
            return false;
          }
        }
      }

      if (nonRetryableHalted || isSupabaseConfiguredOnServer()) {
        return false;
      }

      const cursor = olderOrdersTailDoc || liveOrdersTailDoc;
      if (!cursor) {
        hasMoreOrders = false;
        emit();
        return false;
      }

      const ordersCol = collection(db, 'workspaces', uid, 'orders');
      const nextQuery = isWarehouseViewer
        ? ordersOrderedQuerySupported
          ? query(
              ordersCol,
              where('ownerUid', '==', uid),
              where('warehouseUids', 'array-contains', warehouseViewerUid),
              orderBy('createdAt', 'desc'),
              startAfter(cursor),
              limit(ORDERS_PAGE_SIZE)
            )
          : query(
              ordersCol,
              where('ownerUid', '==', uid),
              where('warehouseUids', 'array-contains', warehouseViewerUid),
              startAfter(cursor),
              limit(ORDERS_PAGE_SIZE)
            )
        : ordersOrderedQuerySupported
        ? query(
            ordersCol,
            where('ownerUid', '==', uid),
            orderBy('createdAt', 'desc'),
            startAfter(cursor),
            limit(ORDERS_PAGE_SIZE)
          )
        : query(ordersCol, where('ownerUid', '==', uid), startAfter(cursor), limit(ORDERS_PAGE_SIZE));

      const snap = await getDocs(nextQuery);
      if (disposed) return false;

      hasPaginatedOrders = true;
      if (snap.empty) {
        hasMoreOrders = false;
        emit();
        return false;
      }

      const fetched = snap.docs.map((d) => stripOrder(d.data()));
      for (const o of fetched) {
        knownOrderIds.add(o.id);
      }
      olderOrders = [...olderOrders, ...fetched];
      ordersDirty = true;
      olderOrdersTailDoc = snap.docs[snap.docs.length - 1];
      hasMoreOrders = snap.docs.length >= ORDERS_PAGE_SIZE;
      if (!isWarehouseViewer) {
        syncOrdersToMongoBackground(fetched);
      }
      emit();
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, `${wsPath}/orders`);
      } catch (wrapped) {
        callbacks.onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
      return false;
    } finally {
      loadingOrdersPage = false;
    }
  };

  const loadMoreStockLogs = async (): Promise<boolean> => {
    if (disposed || loadingStockLogsPage || !hasMoreStockLogs) return false;

    loadingStockLogsPage = true;
    try {
      const oldestLogCreatedAt =
        mongoStockLogsCursor ||
        (olderStockLogs.length > 0 ? olderStockLogs[olderStockLogs.length - 1].createdAt : '') ||
        (liveStockLogs.length > 0 ? liveStockLogs[liveStockLogs.length - 1].createdAt : '');

      if (oldestLogCreatedAt && supabaseModeActive) {
        const supaRes = await queryStockLogsSupabase({
          cursorCreatedAt: oldestLogCreatedAt,
          limit: STOCK_LOGS_PAGE_SIZE,
        });
        if (disposed) return false;
        if (supaRes.usedSupabase && supaRes.stockLogs.length > 0) {
          hasPaginatedStockLogs = true;
          const existingSet = new Set([
            ...liveStockLogs.map((l) => l.id),
            ...olderStockLogs.map((l) => l.id),
          ]);
          const fresh = supaRes.stockLogs.filter((l) => !existingSet.has(l.id));
          if (fresh.length > 0) {
            olderStockLogs = [...olderStockLogs, ...fresh];
            stockLogsDirty = true;
            mongoStockLogsCursor = supaRes.nextCursor || fresh[fresh.length - 1].createdAt;
            hasMoreStockLogs = supaRes.hasMore;
            emit();
            return true;
          }
        }
      }

      if (oldestLogCreatedAt) {
        const excludeIds = [
          ...liveStockLogs.map((l) => l.id),
          ...olderStockLogs.slice(-200).map((l) => l.id),
        ];
        const mongoRes = await queryMoreStockLogsFromMongo({
          cursorCreatedAt: oldestLogCreatedAt,
          excludeIds,
          limit: STOCK_LOGS_PAGE_SIZE,
        });
        if (disposed) return false;

        if (mongoRes.usedMongo && mongoRes.stockLogs.length > 0) {
          hasPaginatedStockLogs = true;
          const existingSet = new Set([
            ...liveStockLogs.map((l) => l.id),
            ...olderStockLogs.map((l) => l.id),
          ]);
          const fresh = mongoRes.stockLogs.filter((l) => !existingSet.has(l.id));
          if (fresh.length > 0) {
            olderStockLogs = [...olderStockLogs, ...fresh];
            stockLogsDirty = true;
            mongoStockLogsCursor = mongoRes.nextCursor || fresh[fresh.length - 1].createdAt;
            hasMoreStockLogs = mongoRes.hasMore;
            emit();
            return true;
          }
        }
      }

      if (nonRetryableHalted || isSupabaseConfiguredOnServer()) {
        return false;
      }

      const cursor = olderStockLogsTailDoc || liveStockLogsTailDoc;
      if (!cursor) {
        hasMoreStockLogs = false;
        emit();
        return false;
      }

      const stockLogsCol = collection(db, 'workspaces', uid, 'stockLogs');
      const nextQuery = stockLogsOrderedQuerySupported
        ? query(
            stockLogsCol,
            where('ownerUid', '==', uid),
            orderBy('createdAt', 'desc'),
            startAfter(cursor),
            limit(STOCK_LOGS_PAGE_SIZE)
          )
        : query(
            stockLogsCol,
            where('ownerUid', '==', uid),
            startAfter(cursor),
            limit(STOCK_LOGS_PAGE_SIZE)
          );

      const snap = await getDocs(nextQuery);
      if (disposed) return false;

      hasPaginatedStockLogs = true;
      if (snap.empty) {
        hasMoreStockLogs = false;
        emit();
        return false;
      }

      const fetched = snap.docs.map((d) => stripStockLog(d.data()));
      olderStockLogs = [...olderStockLogs, ...fetched];
      stockLogsDirty = true;
      olderStockLogsTailDoc = snap.docs[snap.docs.length - 1];
      hasMoreStockLogs = snap.docs.length >= STOCK_LOGS_PAGE_SIZE;
      syncStockLogsToMongoBackground(fetched);
      emit();
      return true;
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, `${wsPath}/stockLogs`);
      } catch (wrapped) {
        callbacks.onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
      return false;
    } finally {
      loadingStockLogsPage = false;
    }
  };

  const loadPeriodOrders = async (params: LoadPeriodOrdersParams): Promise<Order[]> => {
    if (disposed || isWarehouseViewer) return [];
    // Wait for Supabase bootstrap if it is still initializing (or retry once if configured but inactive)
    if (!supabaseModeActive && !params.mongoOnly && !disposed) {
      const waitPromise =
        activeInitOperationalPromise ||
        (!supabaseStatusChecked || isSupabaseConfiguredOnServer()
          ? initOperationalBackend(false)
          : null);
      if (waitPromise) {
        await Promise.race([
          waitPromise.catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 8000)),
        ]);
      }
      if (disposed) return [];
    }
    const limitNum = Math.min(999, Math.max(20, params.limit || 999));
    const maxPages = params.fetchAll ? 20 : 1;

    const mergeIntoCache = (batch: Order[]) => {
      if (disposed || batch.length === 0) return;
      const existingSet = new Set([
        ...liveOrders.map((o) => o.id),
        ...olderOrders.map((o) => o.id),
      ]);
      const fresh = batch.filter(
        (o) => o?.id && !existingSet.has(o.id) && !deletedOrderIds.has(o.id)
      );
      if (fresh.length > 0) {
        for (const o of fresh) knownOrderIds.add(o.id);
        olderOrders = [...olderOrders, ...fresh];
        ordersDirty = true;
        emit();
      }
    };

    const collectedMap = new Map<string, Order>();
    const addToCollected = (batch: Order[]) => {
      const freshForReturn: Order[] = [];
      for (const o of batch) {
        if (!o?.id || deletedOrderIds.has(o.id)) continue;
        if (!collectedMap.has(o.id)) {
          collectedMap.set(o.id, o);
          freshForReturn.push(o);
        }
      }
      mergeIntoCache(freshForReturn);
    };

    let usedAnyRemote = false;

    // 1. MongoDB paginated fetch
    let mongoCursor = '';
    let mongoUsed = false;
    for (let page = 0; page < maxPages && !disposed; page++) {
      const mongoRes = await queryOrdersByPeriodFromMongo({
        operatorEmail: params.operatorEmail || '',
        staffName: params.staffName || '',
        datePrefix: params.datePrefix || '',
        dateFrom: params.dateFrom || '',
        dateTo: params.dateTo || '',
        paymentStatus: params.paymentStatus || '',
        unpaidOnly: Boolean(params.unpaidOnly),
        cursorCreatedAt: mongoCursor,
        limit: limitNum,
      });
      if (!mongoRes.usedMongo) break;
      mongoUsed = true;
      usedAnyRemote = true;
      addToCollected(mongoRes.orders);
      const nextCur =
        mongoRes.nextCursor ||
        (mongoRes.orders.length > 0 ? mongoRes.orders[mongoRes.orders.length - 1].createdAt : '');
      if (!mongoRes.hasMore || !nextCur || nextCur === mongoCursor) break;
      mongoCursor = nextCur;
    }

    if (disposed) return [];

    // 2. Supabase paginated fetch (runs both alongside Mongo and in Supabase-only mode)
    if (supabaseModeActive && !params.mongoOnly) {
      let supaCursor = '';
      for (let page = 0; page < maxPages && !disposed; page++) {
        const supaRes = await queryOrdersSupabase({
          operatorEmail: params.operatorEmail || '',
          staffName: params.staffName || '',
          datePrefix: params.datePrefix || '',
          dateFrom: params.dateFrom || '',
          dateTo: params.dateTo || '',
          paymentStatus: params.paymentStatus || '',
          unpaidOnly: Boolean(params.unpaidOnly),
          cursorCreatedAt: supaCursor,
          limit: limitNum,
        });
        if (!supaRes.usedSupabase) break;
        usedAnyRemote = true;
        addToCollected(supaRes.orders);
        const nextCur =
          supaRes.nextCursor ||
          (supaRes.orders.length > 0 ? supaRes.orders[supaRes.orders.length - 1].createdAt : '');
        if (!supaRes.hasMore || !nextCur || nextCur === supaCursor) break;
        supaCursor = nextCur;
      }
    }

    if (usedAnyRemote || mongoUsed) {
      return Array.from(collectedMap.values());
    }

    if (params.mongoOnly || nonRetryableHalted || isSupabaseConfiguredOnServer()) {
      return [];
    }

    // 3. Firebase-only fallback: query matching date/status/staff range directly from Firestore
    const targetStaffKey = params.staffName ? normalizeSaleKey(params.staffName) : '';
    try {
      const ordersCol = collection(db, 'workspaces', uid, 'orders');
      let rangeStart = params.dateFrom || '';
      let rangeEnd = params.dateTo || '';
      if (!rangeStart && !rangeEnd && params.datePrefix) {
        const p = params.datePrefix.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(p)) {
          rangeStart = p;
          rangeEnd = p;
        } else if (/^\d{4}-\d{2}$/.test(p)) {
          rangeStart = `${p}-01`;
          rangeEnd = `${p}-31`;
        } else if (/^\d{4}-?$/.test(p)) {
          const yr = p.slice(0, 4);
          rangeStart = `${yr}-01-01`;
          rangeEnd = `${yr}-12-31`;
        }
      }

      if (params.unpaidOnly || params.paymentStatus === 'unpaid') {
        const snap = await getDocs(
          query(
            ordersCol,
            where('ownerUid', '==', uid),
            where('paymentStatus', '==', 'unpaid'),
            limit(limitNum)
          )
        );
        const list = snap.docs
          .map((d) => stripOrder(d.data()))
          .filter((o) => !targetStaffKey || normalizeSaleKey(o.staffName) === targetStaffKey);
        addToCollected(list);
      } else if (rangeStart || rangeEnd) {
        const clauses = [where('ownerUid', '==', uid)];
        if (rangeStart) clauses.push(where('date', '>=', rangeStart));
        if (rangeEnd) clauses.push(where('date', '<=', rangeEnd));
        const snap = await getDocs(query(ordersCol, ...clauses, limit(limitNum)));
        const list = snap.docs
          .map((d) => stripOrder(d.data()))
          .filter((o) => !targetStaffKey || normalizeSaleKey(o.staffName) === targetStaffKey);
        addToCollected(list);
      } else {
        const snap = await getDocs(query(ordersCol, where('ownerUid', '==', uid), limit(limitNum)));
        const list = snap.docs
          .map((d) => stripOrder(d.data()))
          .filter((o) => !targetStaffKey || normalizeSaleKey(o.staffName) === targetStaffKey);
        addToCollected(list);
        if (snap.docs.length < limitNum) {
          hasMoreOrders = false;
        }
      }
    } catch {
      // Fallback: drain remaining paginated pages from Firestore if compound query lacks index
      let cursor = olderOrdersTailDoc || liveOrdersTailDoc;
      const ordersCol = collection(db, 'workspaces', uid, 'orders');
      const fsPageCap = params.fetchAll ? 15 : 10;
      for (let p = 0; p < fsPageCap && cursor && !disposed; p++) {
        const q = ordersOrderedQuerySupported
          ? query(
              ordersCol,
              where('ownerUid', '==', uid),
              orderBy('createdAt', 'desc'),
              startAfter(cursor),
              limit(100)
            )
          : query(ordersCol, where('ownerUid', '==', uid), startAfter(cursor), limit(100));
        const snap = await getDocs(q).catch(() => null);
        if (!snap || snap.empty) break;
        const pageList = snap.docs
          .map((d) => stripOrder(d.data()))
          .filter((o) => !targetStaffKey || normalizeSaleKey(o.staffName) === targetStaffKey);
        addToCollected(pageList);
        if (snap.docs.length < 100) {
          hasMoreOrders = false;
          break;
        }
        cursor = snap.docs[snap.docs.length - 1];
      }
    }

    return Array.from(collectedMap.values());
  };

  const searchOrdersFromMongo = async (params: {
    search: string;
    operatorEmail?: string;
    staffName?: string;
    paymentStatus?: 'paid' | 'unpaid' | '';
    limit?: number;
  }): Promise<Order[]> => {
    if (disposed) return [];
    const q = String(params.search || '').trim();
    if (!q) return [];
    const [mongoRes, supaRes] = await Promise.all([
      queryMoreOrdersFromMongo({
        cursorCreatedAt: '',
        excludeIds: [],
        search: q,
        operatorEmail: params.operatorEmail || '',
        staffName: params.staffName || '',
        paymentStatus: params.paymentStatus || '',
        limit: params.limit || 60,
      }),
      supabaseModeActive
        ? queryOrdersSupabase({
            search: q,
            operatorEmail: params.operatorEmail || '',
            staffName: params.staffName || '',
            paymentStatus: params.paymentStatus || '',
            limit: params.limit || 60,
          })
        : Promise.resolve({ usedSupabase: false, orders: [] as Order[], hasMore: false, nextCursor: '' }),
    ]);
    if (disposed) return [];
    const combinedMap = new Map<string, Order>();
    for (const o of supaRes.usedSupabase ? supaRes.orders : []) {
      if (o?.id && !deletedOrderIds.has(o.id)) combinedMap.set(o.id, o);
    }
    for (const o of mongoRes.usedMongo ? mongoRes.orders : []) {
      if (o?.id && !deletedOrderIds.has(o.id) && !combinedMap.has(o.id)) {
        combinedMap.set(o.id, o);
      }
    }
    const mergedResults = Array.from(combinedMap.values());
    if (mergedResults.length === 0) return [];

    const existingSet = new Set([
      ...liveOrders.map((o) => o.id),
      ...olderOrders.map((o) => o.id),
    ]);
    const fresh = mergedResults.filter(
      (o) => o?.id && !existingSet.has(o.id) && !deletedOrderIds.has(o.id)
    );
    if (fresh.length > 0) {
      for (const o of fresh) knownOrderIds.add(o.id);
      olderOrders = [...olderOrders, ...fresh];
      ordersDirty = true;
      emit();
    }
    return mergedResults;
  };

  const evictOrders = (ids: string[]) => {
    if (!ids.length || disposed) return;
    const removeSet = new Set(ids);
    for (const id of ids) {
      deletedOrderIds.add(id);
    }
    olderOrders = olderOrders.filter((o) => !removeSet.has(o.id));
    liveOrders = liveOrders.filter((o) => !removeSet.has(o.id));
    ordersDirty = true;
    emit();
  };

  const evictStockLogs = (ids: string[]) => {
    if (!ids.length || disposed) return;
    const removeSet = new Set(ids);
    for (const id of ids) {
      deletedStockLogIds.add(id);
    }
    olderStockLogs = olderStockLogs.filter((l) => !removeSet.has(l.id));
    liveStockLogs = liveStockLogs.filter((l) => !removeSet.has(l.id));
    stockLogsDirty = true;
    emit();
  };

  const ordersDiffer = (a: Order, b: Order): boolean =>
    a.paymentStatus !== b.paymentStatus ||
    a.totalAmount !== b.totalAmount ||
    a.totalCost !== b.totalCost ||
    a.customerName !== b.customerName ||
    a.customerPhone !== b.customerPhone ||
    a.customerAddress !== b.customerAddress ||
    a.dueDate !== b.dueDate ||
    a.note !== b.note ||
    a.staffName !== b.staffName ||
    a.items.length !== b.items.length;

  const stockLogsDiffer = (a: StockLogEntry, b: StockLogEntry): boolean =>
    a.addedQuantity !== b.addedQuantity ||
    a.newStock !== b.newStock ||
    a.productName !== b.productName;

  const runMongoDeltaCheck = async () => {
    if (disposed || mongoDeltaInFlight) return;
    mongoDeltaInFlight = true;
    try {
      await flushAllPendingMongoOps();
      const delta = await fetchMongoChanges(lastMongoDeltaCursor);
      if (disposed || !delta || !delta.configured || !delta.ok) return;
      if (delta.serverNow) {
        lastMongoDeltaCursor = delta.serverNow;
      }
      if (delta.workspaceDeleted) {
        callbacks.onDeleted();
        return;
      }

      let mutated = false;

      if (delta.deletedOrderIds.length > 0) {
        const removeSet = new Set(delta.deletedOrderIds);
        for (const id of delta.deletedOrderIds) {
          if (!deletedOrderIds.has(id)) {
            deletedOrderIds.add(id);
            mutated = true;
            ordersDirty = true;
          }
        }
        const nextOlder = olderOrders.filter((o) => !removeSet.has(o.id));
        const nextLive = liveOrders.filter((o) => !removeSet.has(o.id));
        if (nextOlder.length !== olderOrders.length || nextLive.length !== liveOrders.length) {
          olderOrders = nextOlder;
          liveOrders = nextLive;
          ordersDirty = true;
          mutated = true;
        }
      }

      if (delta.deletedStockLogIds.length > 0) {
        const removeSet = new Set(delta.deletedStockLogIds);
        for (const id of delta.deletedStockLogIds) {
          if (!deletedStockLogIds.has(id)) {
            deletedStockLogIds.add(id);
            mutated = true;
            stockLogsDirty = true;
          }
        }
        const nextOlderLogs = olderStockLogs.filter((l) => !removeSet.has(l.id));
        const nextLiveLogs = liveStockLogs.filter((l) => !removeSet.has(l.id));
        if (
          nextOlderLogs.length !== olderStockLogs.length ||
          nextLiveLogs.length !== liveStockLogs.length
        ) {
          olderStockLogs = nextOlderLogs;
          liveStockLogs = nextLiveLogs;
          stockLogsDirty = true;
          mutated = true;
        }
      }

      if (delta.recentOrders.length > 0) {
        const liveIdxMap = new Map(liveOrders.map((o, idx) => [o.id, idx]));
        const olderIdxMap = new Map(olderOrders.map((o, idx) => [o.id, idx]));
        for (const ro of delta.recentOrders) {
          if (!ro?.id || deletedOrderIds.has(ro.id)) continue;
          const li = liveIdxMap.get(ro.id);
          if (li !== undefined) {
            if (ordersDiffer(liveOrders[li], ro)) {
              liveOrders[li] = ro;
              ordersDirty = true;
              mutated = true;
            }
          } else {
            const oi = olderIdxMap.get(ro.id);
            if (oi !== undefined) {
              if (ordersDiffer(olderOrders[oi], ro)) {
                olderOrders[oi] = ro;
                ordersDirty = true;
                mutated = true;
              }
            } else {
              olderOrders = [ro, ...olderOrders];
              ordersDirty = true;
              mutated = true;
            }
          }
        }
      }

      if (delta.recentStockLogs.length > 0) {
        const liveIdxMap = new Map(liveStockLogs.map((l, idx) => [l.id, idx]));
        const olderIdxMap = new Map(olderStockLogs.map((l, idx) => [l.id, idx]));
        for (const rl of delta.recentStockLogs) {
          if (!rl?.id || deletedStockLogIds.has(rl.id)) continue;
          const li = liveIdxMap.get(rl.id);
          if (li !== undefined) {
            if (stockLogsDiffer(liveStockLogs[li], rl)) {
              liveStockLogs[li] = rl;
              stockLogsDirty = true;
              mutated = true;
            }
          } else {
            const oi = olderIdxMap.get(rl.id);
            if (oi !== undefined) {
              if (stockLogsDiffer(olderStockLogs[oi], rl)) {
                olderStockLogs[oi] = rl;
                stockLogsDirty = true;
                mutated = true;
              }
            } else {
              olderStockLogs = [rl, ...olderStockLogs];
              stockLogsDirty = true;
              mutated = true;
            }
          }
        }
      }

      if (mutated) {
        emit();
      }
    } finally {
      mongoDeltaInFlight = false;
    }
  };

  // Defer initial background MongoDB delta sync by 2.2s so cold mobile boot is uncontested
  if (typeof window !== 'undefined') {
    initialDeltaTimerId = window.setTimeout(() => {
      initialDeltaTimerId = null;
      if (!disposed) {
        void runMongoDeltaCheck();
      }
    }, 2200);
  }

  const unsubLocalBroadcast = subscribeToLocalSyncBroadcast((msg) => {
    if (disposed) return;
    if (msg.type === 'workspace:deleted') {
      callbacks.onDeleted();
      return;
    }
    if (msg.type === 'mongo:deleted' && msg.kind === 'order' && Array.isArray(msg.ids)) {
      evictOrders(msg.ids);
    } else if (msg.type === 'mongo:deleted' && msg.kind === 'stock_log' && Array.isArray(msg.ids)) {
      evictStockLogs(msg.ids);
    }
    void runMongoDeltaCheck();
  });

  const onVisibleOrOnline = () => {
    if (disposed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (supabaseModeActive) {
      void runSupabaseDeltaCheck();
    }
    void runMongoDeltaCheck();
  };

  let mongoPollTimer: number | null = null;
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onVisibleOrOnline);
    window.addEventListener('online', onVisibleOrOnline);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibleOrOnline);
    }
    // Firestore realtime onSnapshot or Supabase Realtime handles live updates; poll MongoDB every 30s for cross-device archival sync
    mongoPollTimer = window.setInterval(() => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void runMongoDeltaCheck();
    }, 30_000);
  }

  let retryProbeInFlight = false;
  const retryListeners = () => {
    if (disposed || retryProbeInFlight) return;
    clearFirestoreQuotaExhausted();
    if (supabaseModeActive) {
      void runSupabaseDeltaCheck();
      if (syncErrorReported) {
        syncErrorReported = false;
        callbacks.onRecovered?.();
      }
      return;
    }
    void initOperationalBackend(true);
    if (!nonRetryableHalted) {
      syncErrorReported = false;
      clearAllRetryTimers();
      for (const [key, fn] of listenerReattachers.entries()) {
        retryAttempts.delete(key);
        fn();
      }
      return;
    }

    retryProbeInFlight = true;
    void getDocFromServer(doc(db, 'workspaces', uid))
      .then(() => {
        if (disposed) return;
        nonRetryableHalted = false;
        rootQuotaBlocked = false;
        pendingRootQuotaError = null;
        syncErrorReported = false;
        clearAllRetryTimers();
        for (const [key, fn] of listenerReattachers.entries()) {
          retryAttempts.delete(key);
          fn();
        }
      })
      .catch((err) => {
        if (disposed) return;
        if (supabaseModeActive) return;
        let wrappedErr: Error;
        try {
          handleFirestoreError(err, OperationType.GET, wsPath);
          wrappedErr = new Error(String(err));
        } catch (wrapped) {
          wrappedErr = wrapped instanceof Error ? wrapped : new Error(String(wrapped));
        }
        if (isNonRetryableFirestoreError(err)) {
          nonRetryableHalted = true;
          syncErrorReported = true;
          if (isQuotaFirestoreError(err)) {
            markFirestoreQuotaExhausted();
          }
        }
        callbacks.onError(wrappedErr);
      })
      .finally(() => {
        retryProbeInFlight = false;
      });
  };

  return {
    unsubscribe: () => {
      disposed = true;
      clearAllRetryTimers();
      unsubLocalBroadcast();
      supabaseRealtimeUnsub();
      globalProblemRealtimeUnsub();
      globalProblemRealtimeUnsub = () => {};
      globalProblemRealtimeAttached = false;
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onVisibleOrOnline);
        window.removeEventListener('online', onVisibleOrOnline);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisibleOrOnline);
        }
        if (mongoPollTimer !== null) {
          window.clearInterval(mongoPollTimer);
          mongoPollTimer = null;
        }
        if (supabasePollTimer !== null) {
          window.clearTimeout(supabasePollTimer);
          supabasePollTimer = null;
        }
        if (supabaseRecoveryTimer !== null) {
          window.clearInterval(supabaseRecoveryTimer);
          supabaseRecoveryTimer = null;
        }
        if (supabaseDeltaDebounceTimer !== null) {
          window.clearTimeout(supabaseDeltaDebounceTimer);
          supabaseDeltaDebounceTimer = null;
        }
        if (emitTimerId !== null) {
          window.clearTimeout(emitTimerId);
          emitTimerId = null;
        }
        if (backfillTimerId !== null) {
          window.clearTimeout(backfillTimerId);
          backfillTimerId = null;
        }
        if (initialDeltaTimerId !== null) {
          window.clearTimeout(initialDeltaTimerId);
          initialDeltaTimerId = null;
        }
        if (legacyCleanupTimer !== null) {
          window.clearTimeout(legacyCleanupTimer);
          legacyCleanupTimer = null;
        }
      }
      detachAllListeners();
    },
    retry: retryListeners,
    loadMoreOrders,
    loadMoreStockLogs,
    loadPeriodOrders,
    searchOrdersFromMongo,
    evictOrders,
    evictStockLogs,
  };
}

/* =========================================================
   MUTATIONS
   ========================================================= */

export async function saveProductFs(
  uid: string,
  payload: Partial<Product>,
  currentProducts: Product[],
  settings: WorkspaceSettings,
  operatorEmail = ''
): Promise<void> {
  const name = String(payload.name || '').trim().slice(0, 200);
  if (!name) throw new Error('សូមបញ្ចូលឈ្មោះទំនិញ។');

  const now = new Date();
  const cleanStock = Math.max(0, Math.floor(Number(payload.stock) || 0));
  const cleanCost = Math.max(0, Number(payload.costPrice) || 0);
  const cleanSell = Math.max(0, Number(payload.sellingPrice) || 0);
  const cleanPromo = Math.max(0, Number(payload.promotion) || 0);
  const cleanOp = operatorEmail.trim().toLowerCase().slice(0, 200);

  if (await ensureSupabaseOrThrowIfConfigured()) {
    await saveProductSupabase(payload, {
      operatorEmail: cleanOp,
      defaultWarehouse: settings.warehouses[0] || '',
      defaultCategory: settings.categories[0] || 'ទូទៅ',
    });
    return;
  }

  const existing = payload.id ? currentProducts.find((p) => p.id === payload.id) : undefined;
  if (existing) {
    const prodPath = `workspaces/${uid}/products/${existing.id}`;
    const prodRef = doc(db, 'workspaces', uid, 'products', existing.id);
    const delta = cleanStock - existing.stock;
    const batch = writeBatch(db);
    batch.update(prodRef, {
      name,
      imageUrl: String(payload.imageUrl ?? existing.imageUrl).slice(0, 2000),
      costPrice: cleanCost,
      sellingPrice: cleanSell,
      promotion: cleanPromo,
      stock: cleanStock,
      barcode: String(payload.barcode ?? existing.barcode).trim().slice(0, 120),
      category: String(payload.category ?? existing.category).trim().slice(0, 120),
      warehouse: String(payload.warehouse ?? existing.warehouse).trim().slice(0, 120),
      updatedAt: now.toISOString(),
      serverUpdatedAt: serverTimestamp(),
    });
    let createdStockLog: StockLogEntry | null = null;
    if (delta > 0) {
      const logId = makeDocId('stk');
      createdStockLog = {
        id: logId,
        productId: existing.id,
        productName: name,
        addedQuantity: delta,
        previousStock: existing.stock,
        newStock: cleanStock,
        warehouse: String(payload.warehouse ?? existing.warehouse).trim().slice(0, 120),
        date: `${formatDateLocal(now)} ${formatTimeLocal(now)}`,
        createdAt: now.toISOString(),
        ...(cleanOp ? { operatorEmail: cleanOp } : {}),
      };
      batch.set(doc(db, 'workspaces', uid, 'stockLogs', logId), {
        ...createdStockLog,
        ownerUid: uid,
        serverCreatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
      if (createdStockLog) {
        syncStockLogsToMongoBackground([createdStockLog]);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, prodPath);
    }
    return;
  }

  const newId = makeDocId('prd');
  const prodPath = `workspaces/${uid}/products/${newId}`;
  const maxSort = currentProducts.reduce((m, p) => Math.max(m, p.sortOrder), -1);
  const warehouse = String(payload.warehouse || settings.warehouses[0] || '')
    .trim()
    .slice(0, 120);

  const batch = writeBatch(db);
  batch.set(doc(db, 'workspaces', uid, 'products', newId), {
    id: newId,
    ownerUid: uid,
    name,
    imageUrl: String(payload.imageUrl || '').slice(0, 2000),
    costPrice: cleanCost,
    sellingPrice: cleanSell,
    promotion: cleanPromo,
    stock: cleanStock,
    barcode: String(payload.barcode || '').trim().slice(0, 120),
    category: String(payload.category || settings.categories[0] || 'ទូទៅ').trim().slice(0, 120),
    warehouse,
    sortOrder: maxSort + 1,
    updatedAt: now.toISOString(),
    ...(cleanOp ? { operatorEmail: cleanOp } : {}),
    serverUpdatedAt: serverTimestamp(),
  });

  let createdStockLog: StockLogEntry | null = null;
  if (cleanStock > 0) {
    const logId = makeDocId('stk');
    createdStockLog = {
      id: logId,
      productId: newId,
      productName: name,
      addedQuantity: cleanStock,
      previousStock: 0,
      newStock: cleanStock,
      warehouse,
      date: `${formatDateLocal(now)} ${formatTimeLocal(now)}`,
      createdAt: now.toISOString(),
      ...(cleanOp ? { operatorEmail: cleanOp } : {}),
    };
    batch.set(doc(db, 'workspaces', uid, 'stockLogs', logId), {
      ...createdStockLog,
      ownerUid: uid,
      serverCreatedAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
    if (createdStockLog) {
      syncStockLogsToMongoBackground([createdStockLog]);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, prodPath);
  }
}

export async function updateProductImageFs(
  uid: string,
  productId: string,
  imageUrl: string
): Promise<void> {
  const cleanId = String(productId || '').trim();
  const cleanUrl = String(imageUrl || '').trim().slice(0, 2000);
  if (!cleanId) throw new Error('Product ID is required.');
  if (!cleanUrl) throw new Error('Product image URL is required.');

  if (await ensureSupabaseOrThrowIfConfigured()) {
    await updateProductImageSupabase(cleanId, cleanUrl);
    return;
  }

  const prodPath = `workspaces/${uid}/products/${cleanId}`;
  try {
    await updateDoc(doc(db, 'workspaces', uid, 'products', cleanId), {
      imageUrl: cleanUrl,
      updatedAt: new Date().toISOString(),
      serverUpdatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, prodPath);
  }
}

export async function deleteProductFs(uid: string, productId: string): Promise<void> {
  if (await ensureSupabaseOrThrowIfConfigured()) {
    await deleteProductSupabase(productId);
    return;
  }
  const path = `workspaces/${uid}/products/${productId}`;
  try {
    await deleteDoc(doc(db, 'workspaces', uid, 'products', productId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function reorderProductsFs(uid: string, orderedIds: string[]): Promise<void> {
  if (await ensureSupabaseOrThrowIfConfigured()) {
    await reorderProductsSupabase(orderedIds);
    return;
  }
  const path = `workspaces/${uid}/products`;
  const batch = writeBatch(db);
  orderedIds.forEach((id, idx) => {
    batch.update(doc(db, 'workspaces', uid, 'products', id), {
      sortOrder: idx,
      serverUpdatedAt: serverTimestamp(),
    });
  });
  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function addStockLogFs(
  uid: string,
  productId: string,
  addedQuantity: number,
  operatorEmail = ''
): Promise<void> {
  const qty = Math.floor(Number(addedQuantity) || 0);
  if (!productId || qty <= 0) {
    throw new Error('សូមជ្រើសរើសទំនិញ និងចំនួនស្តុកបន្ថែមអោយបានត្រឹមត្រូវ។');
  }
  const cleanOp = operatorEmail.trim().toLowerCase().slice(0, 200);

  if (await ensureSupabaseOrThrowIfConfigured()) {
    await addStockLogSupabase(productId, qty, cleanOp);
    return;
  }

  const prodRef = doc(db, 'workspaces', uid, 'products', productId);
  const logId = makeDocId('stk');
  const logRef = doc(db, 'workspaces', uid, 'stockLogs', logId);
  const now = new Date();
  let createdEntry: StockLogEntry | null = null;

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(prodRef);
      if (!snap.exists()) throw new Error('រកមិនឃើញទំនិញនេះទេ។');
      const prod = stripProduct(snap.data());
      const newStock = prod.stock + qty;
      tx.update(prodRef, {
        stock: newStock,
        updatedAt: now.toISOString(),
        serverUpdatedAt: serverTimestamp(),
      });
      createdEntry = {
        id: logId,
        productId: prod.id,
        productName: prod.name,
        addedQuantity: qty,
        previousStock: prod.stock,
        newStock,
        warehouse: prod.warehouse,
        date: `${formatDateLocal(now)} ${formatTimeLocal(now)}`,
        createdAt: now.toISOString(),
        ...(cleanOp ? { operatorEmail: cleanOp } : {}),
      };
      tx.set(logRef, {
        ...createdEntry,
        ownerUid: uid,
        serverCreatedAt: serverTimestamp(),
      });
    });
    if (createdEntry) {
      syncStockLogsToMongoBackground([createdEntry]);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('សូមជ្រើសរើស')) throw err;
    handleFirestoreError(err, OperationType.WRITE, `workspaces/${uid}/stockLogs/${logId}`);
  }
}

export async function createOrderFs(
  uid: string,
  userEmail: string,
  operatorEmail: string,
  displayName: string,
  payload: Record<string, unknown>,
  _currentOrdersCount: number,
  settings: WorkspaceSettings,
  staff: StaffMember[],
  currentProducts: Product[] = []
): Promise<Order> {
  const rawItems = Array.isArray(payload.items)
    ? (payload.items as Array<{
        productId: string;
        quantity: number;
        customUnitPrice?: number;
      }>)
    : [];
  if (rawItems.length === 0) {
    throw new Error('កន្ត្រកទំនិញទទេ! សូមជ្រើសរើសទំនិញជាមុនសិន។');
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error(
      'មិនមានការតភ្ជាប់អ៊ីនធឺណិតទេ! សូមពិនិត្យអ៊ីនធឺណិត រួចព្យាយាមបញ្ជាទិញម្ដងទៀត។'
    );
  }

  const preQtyByProdId = new Map<string, number>();
  for (let i = 0; i < rawItems.length; i++) {
    const pid = String(rawItems[i].productId || '').trim();
    const qty = Math.floor(Number(rawItems[i].quantity) || 0);
    if (!pid || qty <= 0) {
      throw new Error('ទិន្នន័យទំនិញមិនត្រឹមត្រូវ។');
    }
    preQtyByProdId.set(pid, (preQtyByProdId.get(pid) || 0) + qty);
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
    throw new Error(
      'មិនអនុញ្ញាតឱ្យបញ្ជាទិញជាដាច់ខាត៖ សូមបំពេញ ឈ្មោះអតិថិជន, លេខទូរស័ព្ទ, អាសយដ្ឋាន, ឈ្មោះហាង និង ឈ្មោះ Groups ជាមុនសិន!'
    );
  }

  if (await ensureSupabaseOrThrowIfConfigured()) {
    const resolvedStaffName = String(payload.staffName || staff[0]?.name || displayName)
      .trim()
      .slice(0, 120);
    const res = await createOrderSupabase({
      items: rawItems,
      ...(payload.date ? { date: String(payload.date).slice(0, 32) } : {}),
      ...(payload.time ? { time: String(payload.time).slice(0, 32) } : {}),
      customerName: customerNameClean,
      customerPhone: customerPhoneClean,
      customerAddress: customerAddressClean,
      storeName: storeNameClean,
      groupName: groupNameClean,
      staffName: resolvedStaffName,
      defaultWarehouse: settings.warehouses[0] || '',
      paymentStatus: payload.paymentStatus === 'unpaid' ? 'unpaid' : 'paid',
      dueDate: String(payload.dueDate || '').trim().slice(0, 32),
      note: String(payload.note || '').trim().slice(0, 1000),
      discountType: payload.discountType === 'percent' ? 'percent' : 'amount',
      discountValue: Math.max(0, Number(payload.discountValue) || 0),
      createdByEmail: userEmail,
      operatorEmail: operatorEmail || userEmail,
    });
    return res.order;
  }

  const orderId = makeDocId('ord');
  const orderRef = doc(db, 'workspaces', uid, 'orders', orderId);
  const now = new Date();
  const nowIso = now.toISOString();
  const dateStamp = `${String(now.getFullYear()).slice(-2)}${String(
    now.getMonth() + 1
  ).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const uniqSuffix = crypto.randomUUID().replace(/-/g, '').slice(0, 5).toUpperCase();
  const paymentStatus: 'paid' | 'unpaid' =
    payload.paymentStatus === 'unpaid' ? 'unpaid' : 'paid';
  const uniquePids = Array.from(preQtyByProdId.keys());
  const localProductMap = new Map<string, Product>(currentProducts.map((p) => [p.id, p]));

  let committedOrder: Order | null = null;

  try {
    await runTransaction(db, async (tx) => {
      const prodSnaps = await Promise.all(
        uniquePids.map((pid) => tx.get(doc(db, 'workspaces', uid, 'products', pid)))
      );

      const prodMap = new Map<
        string,
        { ref: (typeof prodSnaps)[0]['ref']; prod: Product; raw: DocumentData }
      >();

      for (let i = 0; i < uniquePids.length; i++) {
        const pid = uniquePids[i];
        const snap = prodSnaps[i];
        if (!snap.exists()) {
          const fallbackName = localProductMap.get(pid)?.name || pid;
          throw new Error(
            `មិនអាចរក្សាទុកការបញ្ជាទិញបានទេ៖ រកមិនឃើញទំនិញ "${fallbackName}" ក្នុងឃ្លាំងស្តុកទេ។`
          );
        }
        const raw = snap.data();
        const prod = stripProduct(raw);
        prodMap.set(pid, { ref: snap.ref, prod, raw });
      }

      // Check cumulative quantity requested per product against live Firestore stock
      for (const [pid, qtyUsed] of preQtyByProdId.entries()) {
        const entry = prodMap.get(pid)!;
        if (entry.prod.stock <= 0) {
          throw new Error(
            `ទំនិញ "${entry.prod.name}" អស់ពីស្តុកហើយ! មិនអនុញ្ញាតឱ្យបញ្ជាទិញជាដាច់ខាត។`
          );
        }
        if (entry.prod.stock < qtyUsed) {
          throw new Error(
            `ស្តុកទំនិញ "${entry.prod.name}" មិនគ្រប់គ្រាន់ទេ (នៅសល់ ${Math.max(0, entry.prod.stock)})។`
          );
        }
      }

      const builtItems: OrderItem[] = [];
      let subtotalAmount = 0;
      let totalCost = 0;

      for (let i = 0; i < rawItems.length; i++) {
        const pid = String(rawItems[i].productId || '').trim();
        const qty = Math.floor(Number(rawItems[i].quantity) || 0);
        const entry = prodMap.get(pid);
        if (!entry || qty <= 0) {
          throw new Error('ទិន្នន័យទំនិញមិនត្រឹមត្រូវ។');
        }
        const prod = entry.prod;
        const catalogUnitPrice = Math.max(0, prod.sellingPrice - (prod.promotion || 0));
        const hasManualPrice =
          rawItems[i].customUnitPrice !== undefined &&
          Number.isFinite(Number(rawItems[i].customUnitPrice)) &&
          Number(rawItems[i].customUnitPrice) >= 0;
        const effectiveUnitPrice = hasManualPrice
          ? roundUsdPrecision(Number(rawItems[i].customUnitPrice))
          : catalogUnitPrice;

        subtotalAmount += effectiveUnitPrice * qty;
        totalCost += prod.costPrice * qty;
        builtItems.push({
          productId: prod.id,
          productName: prod.name,
          quantity: qty,
          unitPrice: effectiveUnitPrice,
          ...(Math.abs(effectiveUnitPrice - catalogUnitPrice) > 0.0001
            ? { catalogUnitPrice }
            : {}),
          costPrice: prod.costPrice,
          warehouse: prod.warehouse,
        });
      }

      const cleanSubtotal = roundUsdPrecision(subtotalAmount);
      const discountType: 'amount' | 'percent' =
        payload.discountType === 'percent' ? 'percent' : 'amount';
      const rawDiscountVal = Math.max(0, Number(payload.discountValue) || 0);
      const cleanDiscountValue =
        discountType === 'percent'
          ? Math.min(100, Math.round(rawDiscountVal * 100) / 100)
          : roundUsdPrecision(rawDiscountVal);
      const discountAmount =
        discountType === 'percent'
          ? Math.min(
              cleanSubtotal,
              roundUsdPrecision(cleanSubtotal * (cleanDiscountValue / 100))
            )
          : Math.min(cleanSubtotal, cleanDiscountValue);
      const finalTotalAmount = Math.max(0, roundUsdPrecision(cleanSubtotal - discountAmount));

      const nextOrder: Order = {
        id: orderId,
        orderNumber: `DR-${dateStamp}-${uniqSuffix}`,
        date: String(payload.date || formatDateLocal(now)).slice(0, 32),
        time: String(payload.time || formatTimeLocal(now)).slice(0, 32),
        createdAt: nowIso,
        customerName: customerNameClean,
        customerPhone: customerPhoneClean,
        customerAddress: customerAddressClean,
        storeName: storeNameClean,
        groupName: groupNameClean,
        staffName: String(payload.staffName || staff[0]?.name || displayName)
          .trim()
          .slice(0, 120),
        warehouse: (builtItems[0]?.warehouse || settings.warehouses[0] || '').slice(0, 120),
        paymentStatus,
        dueDate: String(payload.dueDate || '').trim().slice(0, 32),
        note: String(payload.note || '').trim().slice(0, 1000),
        items: builtItems,
        subtotalAmount: cleanSubtotal,
        discountType,
        discountValue: cleanDiscountValue,
        discountAmount,
        totalAmount: finalTotalAmount,
        totalCost: roundUsdPrecision(totalCost),
        createdByEmail: userEmail,
        operatorEmail: operatorEmail || userEmail,
      };

      // Atomically deduct stock from each ordered product and write the order
      for (const [pid, qtyUsed] of preQtyByProdId.entries()) {
        const entry = prodMap.get(pid)!;
        const nextStock = Math.max(0, entry.prod.stock - qtyUsed);
        const raw = entry.raw;
        const prodPatch: Record<string, unknown> = {
          stock: nextStock,
          updatedAt: nowIso,
          serverUpdatedAt: serverTimestamp(),
        };
        if (typeof raw.imageUrl !== 'string' || raw.imageUrl.length > 2000) {
          prodPatch.imageUrl = String(raw.imageUrl || '').slice(0, 2000);
        }
        if (typeof raw.barcode !== 'string' || raw.barcode.length > 120) {
          prodPatch.barcode = String(raw.barcode || '').trim().slice(0, 120);
        }
        if (typeof raw.category !== 'string' || raw.category.length > 120) {
          prodPatch.category = String(raw.category || '').trim().slice(0, 120);
        }
        if (typeof raw.warehouse !== 'string' || raw.warehouse.length > 120) {
          prodPatch.warehouse = String(raw.warehouse || '').trim().slice(0, 120);
        }
        if (
          typeof raw.costPrice !== 'number' ||
          !Number.isFinite(raw.costPrice) ||
          raw.costPrice < 0
        ) {
          prodPatch.costPrice = Math.max(0, Number(raw.costPrice) || 0);
        }
        if (
          typeof raw.sellingPrice !== 'number' ||
          !Number.isFinite(raw.sellingPrice) ||
          raw.sellingPrice < 0
        ) {
          prodPatch.sellingPrice = Math.max(0, Number(raw.sellingPrice) || 0);
        }
        if (
          typeof raw.promotion !== 'number' ||
          !Number.isFinite(raw.promotion) ||
          raw.promotion < 0
        ) {
          prodPatch.promotion = Math.max(0, Number(raw.promotion) || 0);
        }
        if (
          typeof raw.sortOrder !== 'number' ||
          !Number.isFinite(raw.sortOrder) ||
          raw.sortOrder < 0
        ) {
          prodPatch.sortOrder = Math.max(0, Number(raw.sortOrder) || 0);
        }
        tx.update(entry.ref, prodPatch);
      }

      tx.set(orderRef, {
        ...nextOrder,
        ownerUid: uid,
        serverCreatedAt: serverTimestamp(),
        serverUpdatedAt: serverTimestamp(),
      });

      committedOrder = nextOrder;
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('ស្តុក') ||
        err.message.includes('ទិន្នន័យទំនិញ') ||
        err.message.includes('មិនអនុញ្ញាតឱ្យបញ្ជាទិញ') ||
        err.message.includes('រកមិនឃើញទំនិញ') ||
        err.message.includes('អ៊ីនធឺណិត'))
    ) {
      throw err;
    }
    const code = (err as { code?: string })?.code || '';
    if (code === 'unavailable' || code === 'deadline-exceeded') {
      throw new Error(
        'ការភ្ជាប់ទៅ Cloud Firestore ត្រូវបានកាត់ផ្ដាច់ ឬយឺតពេក។ សូមពិនិត្យអ៊ីនធឺណិត រួចព្យាយាមបញ្ជាទិញម្ដងទៀត (ស្តុកមិនទាន់ត្រូវបានកាត់ទេ)។'
      );
    }
    handleFirestoreError(err, OperationType.CREATE, `workspaces/${uid}/orders/${orderId}`);
  }

  if (!committedOrder) {
    throw new Error('មិនអាចរក្សាទុកការបញ្ជាទិញបានទេ។ សូមព្យាយាមម្ដងទៀត។');
  }

  syncOrdersToMongoBackground([committedOrder]);
  return committedOrder;
}

export async function updateOrderFs(
  uid: string,
  orderId: string,
  payload: Partial<Order>
): Promise<void> {
  if (await ensureSupabaseOrThrowIfConfigured()) {
    await updateOrderSupabase(orderId, payload);
    return;
  }

  const orderRef = doc(db, 'workspaces', uid, 'orders', orderId);
  const now = new Date();
  let mirroredOrder: Order | null = null;

  try {
    await runTransaction(db, async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists()) throw new Error('រកមិនឃើញការបញ្ជាទិញនេះទេ។');
      const existing = stripOrder(orderSnap.data());

      if (!Array.isArray(payload.items)) {
        const nextStatus: 'paid' | 'unpaid' =
          payload.paymentStatus === 'paid' || payload.paymentStatus === 'unpaid'
            ? payload.paymentStatus
            : existing.paymentStatus;

        const hasOtherFields =
          payload.date !== undefined ||
          payload.time !== undefined ||
          payload.customerName !== undefined ||
          payload.customerPhone !== undefined ||
          payload.customerAddress !== undefined ||
          payload.storeName !== undefined ||
          payload.groupName !== undefined ||
          payload.staffName !== undefined ||
          payload.note !== undefined;

        const nextDueDate = payload.dueDate !== undefined ? String(payload.dueDate) : existing.dueDate;

        if (!hasOtherFields) {
          mirroredOrder = {
            ...existing,
            paymentStatus: nextStatus,
            dueDate: nextDueDate,
          };
          tx.update(orderRef, {
            paymentStatus: nextStatus,
            dueDate: nextDueDate,
            serverUpdatedAt: serverTimestamp(),
          });
          return;
        }

        const updatedFields = {
          date: payload.date !== undefined ? String(payload.date) : existing.date,
          time: payload.time !== undefined ? String(payload.time) : existing.time,
          customerName:
            payload.customerName !== undefined
              ? String(payload.customerName).trim().slice(0, 200)
              : existing.customerName,
          customerPhone:
            payload.customerPhone !== undefined
              ? String(payload.customerPhone).trim().slice(0, 64)
              : existing.customerPhone,
          customerAddress:
            payload.customerAddress !== undefined
              ? String(payload.customerAddress).trim().slice(0, 500)
              : existing.customerAddress,
          storeName: payload.storeName !== undefined ? String(payload.storeName) : existing.storeName,
          groupName: payload.groupName !== undefined ? String(payload.groupName) : existing.groupName,
          staffName: payload.staffName !== undefined ? String(payload.staffName) : existing.staffName,
          paymentStatus: nextStatus,
          dueDate: nextDueDate,
          note: payload.note !== undefined ? String(payload.note) : existing.note,
        };
        mirroredOrder = { ...existing, ...updatedFields };
        tx.update(orderRef, {
          ...updatedFields,
          serverUpdatedAt: serverTimestamp(),
        });
        return;
      }

      if (payload.items.length === 0) {
        throw new Error('ការបញ្ជាទិញត្រូវមានទំនិញយ៉ាងតិច 1 មុខ។');
      }

      const involvedIds = Array.from(
        new Set([
          ...existing.items.map((i) => i.productId),
          ...payload.items.map((i) => i.productId),
        ])
      );

      const prodSnaps = await Promise.all(
        involvedIds.map((pid) => tx.get(doc(db, 'workspaces', uid, 'products', pid)))
      );
      const prodMap = new Map<string, { ref: (typeof prodSnaps)[0]['ref']; prod: Product }>();
      const tempStock = new Map<string, number>();

      for (const snap of prodSnaps) {
        if (snap.exists()) {
          const p = stripProduct(snap.data());
          prodMap.set(p.id, { ref: snap.ref, prod: p });
          tempStock.set(p.id, p.stock);
        }
      }

      for (const oldItem of existing.items) {
        if (tempStock.has(oldItem.productId)) {
          tempStock.set(
            oldItem.productId,
            (tempStock.get(oldItem.productId) || 0) + oldItem.quantity
          );
        }
      }

      for (const newItem of payload.items) {
        const qty = Math.floor(Number(newItem.quantity) || 0);
        if (qty <= 0) throw new Error('ចំនួនទំនិញត្រូវធំជាង 0។');
        if (tempStock.has(newItem.productId)) {
          const avail = tempStock.get(newItem.productId)!;
          if (avail <= 0) {
            const pName = prodMap.get(newItem.productId)?.prod.name || newItem.productName;
            throw new Error(
              `ទំនិញ "${pName}" អស់ពីស្តុកហើយ! មិនអនុញ្ញាតឱ្យបញ្ជាទិញជាដាច់ខាត។`
            );
          }
          if (avail < qty) {
            const pName = prodMap.get(newItem.productId)?.prod.name || newItem.productName;
            throw new Error(`ស្តុក "${pName}" មិនគ្រប់គ្រាន់ទេ (អាចប្រើបាន ${avail})។`);
          }
          tempStock.set(newItem.productId, avail - qty);
        }
      }

      for (const [pid, entry] of prodMap.entries()) {
        const nextStock = tempStock.get(pid);
        if (nextStock !== undefined && nextStock !== entry.prod.stock) {
          tx.update(entry.ref, {
            stock: nextStock,
            updatedAt: now.toISOString(),
            serverUpdatedAt: serverTimestamp(),
          });
        }
      }

      const finalItems: OrderItem[] = payload.items.map((it) => {
        const prod = prodMap.get(it.productId)?.prod;
        const qty = Math.floor(Number(it.quantity) || 1);
        const unitPrice = roundUsdPrecision(
          Number(it.unitPrice ?? (prod ? Math.max(0, prod.sellingPrice - prod.promotion) : 0))
        );
        const costPrice = Math.max(0, Number(it.costPrice ?? (prod ? prod.costPrice : 0)));
        return {
          productId: it.productId,
          productName: prod?.name || it.productName,
          quantity: qty,
          unitPrice,
          ...(it.catalogUnitPrice !== undefined
            ? { catalogUnitPrice: Number(it.catalogUnitPrice) }
            : {}),
          costPrice,
          warehouse: prod?.warehouse || it.warehouse || existing.warehouse,
        };
      });

      const subtotalAmount = roundUsdPrecision(
        finalItems.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0)
      );
      const discountType: 'amount' | 'percent' =
        (payload.discountType ?? existing.discountType) === 'percent' ? 'percent' : 'amount';
      const rawDiscountVal = Math.max(
        0,
        Number(payload.discountValue ?? existing.discountValue ?? 0) || 0
      );
      const cleanDiscountValue =
        discountType === 'percent'
          ? Math.min(100, Math.round(rawDiscountVal * 100) / 100)
          : roundUsdPrecision(rawDiscountVal);
      const discountAmount =
        discountType === 'percent'
          ? Math.min(
              subtotalAmount,
              roundUsdPrecision(subtotalAmount * (cleanDiscountValue / 100))
            )
          : Math.min(subtotalAmount, cleanDiscountValue);
      const totalAmount = Math.max(0, roundUsdPrecision(subtotalAmount - discountAmount));
      const totalCost = roundUsdPrecision(
        finalItems.reduce((sum, i) => sum + i.costPrice * i.quantity, 0)
      );

      const nextStatus: 'paid' | 'unpaid' =
        payload.paymentStatus === 'paid' || payload.paymentStatus === 'unpaid'
          ? payload.paymentStatus
          : existing.paymentStatus;

      const fullUpdateFields = {
        date: payload.date !== undefined ? String(payload.date) : existing.date,
        time: payload.time !== undefined ? String(payload.time) : existing.time,
        customerName:
          payload.customerName !== undefined
            ? String(payload.customerName).trim().slice(0, 200)
            : existing.customerName,
        customerPhone:
          payload.customerPhone !== undefined
            ? String(payload.customerPhone).trim().slice(0, 64)
            : existing.customerPhone,
        customerAddress:
          payload.customerAddress !== undefined
            ? String(payload.customerAddress).trim().slice(0, 500)
            : existing.customerAddress,
        storeName: payload.storeName !== undefined ? String(payload.storeName) : existing.storeName,
        groupName: payload.groupName !== undefined ? String(payload.groupName) : existing.groupName,
        staffName: payload.staffName !== undefined ? String(payload.staffName) : existing.staffName,
        paymentStatus: nextStatus,
        dueDate: payload.dueDate !== undefined ? String(payload.dueDate) : existing.dueDate,
        note: payload.note !== undefined ? String(payload.note) : existing.note,
        items: finalItems,
        subtotalAmount,
        discountType,
        discountValue: cleanDiscountValue,
        discountAmount,
        totalAmount,
        totalCost,
      };
      mirroredOrder = { ...existing, ...fullUpdateFields };
      tx.update(orderRef, {
        ...fullUpdateFields,
        serverUpdatedAt: serverTimestamp(),
      });
    });
    if (mirroredOrder) {
      syncOrdersToMongoBackground([mirroredOrder]);
    }
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('ស្តុក') ||
        err.message.includes('ចំនួនទំនិញ') ||
        err.message.includes('ការបញ្ជាទិញ'))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, `workspaces/${uid}/orders/${orderId}`);
  }
}

export async function deleteOrderFs(uid: string, orderId: string): Promise<void> {
  const cleanId = String(orderId || '').trim();
  if (!cleanId) return;
  markOrdersDeletedLocally([cleanId]);
  if (await ensureSupabaseOrThrowIfConfigured()) {
    await deleteOrderSupabase(cleanId);
    await deleteOrdersFromMongoSync([cleanId]);
    return;
  }
  const orderRef = doc(db, 'workspaces', uid, 'orders', cleanId);
  const now = new Date();
  try {
    await runTransaction(db, async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists()) return;
      const ord = stripOrder(orderSnap.data());

      const prodSnaps = await Promise.all(
        ord.items.map((it) => tx.get(doc(db, 'workspaces', uid, 'products', it.productId)))
      );

      for (let i = 0; i < ord.items.length; i++) {
        const snap = prodSnaps[i];
        if (snap.exists()) {
          const prod = stripProduct(snap.data());
          tx.update(snap.ref, {
            stock: prod.stock + ord.items[i].quantity,
            updatedAt: now.toISOString(),
            serverUpdatedAt: serverTimestamp(),
          });
        }
      }

      tx.delete(orderRef);
    });
    await deleteOrdersFromMongoSync([cleanId]);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `workspaces/${uid}/orders/${cleanId}`);
  }
}

export async function deleteOrdersNoRestoreFs(
  uid: string,
  orderIds: string[],
  scope?: MongoOrderDeleteScope | null
): Promise<void> {
  const uniqueIds = Array.from(new Set(orderIds.map((id) => id.trim()).filter(Boolean)));
  const hasScope = Boolean(scope && (scope.operatorEmail || scope.staffName || scope.isMasterAdmin));
  if (uniqueIds.length === 0 && !hasScope) return;

  const ordersColPath = `workspaces/${uid}/orders`;
  const BATCH_LIMIT = 450;

  if (uniqueIds.length > 0) {
    markOrdersDeletedLocally(uniqueIds);
  }

  if (await ensureSupabaseOrThrowIfConfigured()) {
    const supaDeletedIds = await bulkDeleteOrdersSupabase(uniqueIds, scope || undefined);
    if (supaDeletedIds.length > 0) {
      markOrdersDeletedLocally(supaDeletedIds);
    }
    const allDeleted = Array.from(new Set([...uniqueIds, ...supaDeletedIds]));
    await deleteOrdersFromMongoSync(allDeleted, scope || undefined);
    return;
  }

  try {
    const deletedSet = new Set<string>(uniqueIds);

    for (let i = 0; i < uniqueIds.length; i += BATCH_LIMIT) {
      const chunk = uniqueIds.slice(i, i + BATCH_LIMIT);
      const batch = writeBatch(db);
      for (const orderId of chunk) {
        batch.delete(doc(db, 'workspaces', uid, 'orders', orderId));
      }
      await batch.commit();
    }

    // When deleting ALL reports in an unfiltered scope, also delete any unloaded older orders
    // in Firestore matching the same operator/sale scope so nothing stays orphaned.
    if (hasScope && scope) {
      const targetOp = (scope.operatorEmail || '').trim().toLowerCase();
      const targetSaleKey = scope.staffName ? normalizeSaleKey(scope.staffName) : '';
      const isMaster = Boolean(scope.isMasterAdmin);
      const extraIds: string[] = [];

      const remainingSnap = await getDocs(
        query(collection(db, 'workspaces', uid, 'orders'), where('ownerUid', '==', uid))
      );
      for (const d of remainingSnap.docs) {
        if (deletedSet.has(d.id)) continue;
        const ord = stripOrder(d.data());
        const ordOp = (ord.operatorEmail || ord.createdByEmail || '').trim().toLowerCase();
        const opMatches = !targetOp || ordOp === targetOp || (isMaster && !ordOp);
        const saleMatches = !targetSaleKey || normalizeSaleKey(ord.staffName) === targetSaleKey;
        if (opMatches && saleMatches) {
          extraIds.push(d.id);
          deletedSet.add(d.id);
        }
      }

      if (extraIds.length > 0) {
        markOrdersDeletedLocally(extraIds);
        for (let i = 0; i < extraIds.length; i += BATCH_LIMIT) {
          const chunk = extraIds.slice(i, i + BATCH_LIMIT);
          const batch = writeBatch(db);
          for (const orderId of chunk) {
            batch.delete(doc(db, 'workspaces', uid, 'orders', orderId));
          }
          await batch.commit();
        }
      }
    }

    await deleteOrdersFromMongoSync(Array.from(deletedSet), scope || undefined);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, ordersColPath);
  }
}

export async function addProblemCustomerFs(
  uid: string,
  payload: { name: string; phone: string; note: string; sourceOrderId?: string }
): Promise<void> {
  if (await ensureSupabaseOrThrowIfConfigured()) {
    await addProblemCustomerSupabase(payload);
    return;
  }
  const id = makeDocId('prob');
  const path = `workspaces/${uid}/problemCustomers/${id}`;
  try {
    await setDoc(doc(db, 'workspaces', uid, 'problemCustomers', id), {
      id,
      ownerUid: uid,
      name: payload.name.trim().slice(0, 200),
      phone: payload.phone.trim().slice(0, 64),
      normalizedPhone: normalizePhone(payload.phone).slice(0, 64),
      note: (payload.note || '').trim().slice(0, 1000),
      sourceOrderId: (payload.sourceOrderId || '').slice(0, 128),
      createdAt: new Date().toISOString(),
      serverCreatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function deleteProblemCustomerFs(uid: string, id: string): Promise<void> {
  if (await ensureSupabaseOrThrowIfConfigured()) {
    await deleteProblemCustomerSupabase(id);
    return;
  }
  const path = `workspaces/${uid}/problemCustomers/${id}`;
  try {
    await deleteDoc(doc(db, 'workspaces', uid, 'problemCustomers', id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function saveStaffFs(
  uid: string,
  payload: Partial<StaffMember>,
  operatorEmail = ''
): Promise<void> {
  const name = String(payload.name || '').trim().slice(0, 200);
  if (!name) throw new Error('សូមបញ្ចូលឈ្មោះបុគ្គលិក។');
  const cleanOp = operatorEmail.trim().toLowerCase().slice(0, 200);

  if (await ensureSupabaseOrThrowIfConfigured()) {
    await saveStaffSupabase(payload, cleanOp);
    return;
  }

  if (payload.id) {
    const path = `workspaces/${uid}/staff/${payload.id}`;
    try {
      await updateDoc(doc(db, 'workspaces', uid, 'staff', payload.id), {
        name,
        photoUrl: String(payload.photoUrl || '').slice(0, 2000),
        position: String(payload.position || 'បុគ្គលិកលក់').trim().slice(0, 120),
        phone: String(payload.phone || '').trim().slice(0, 64),
        address: String(payload.address || '').trim().slice(0, 400),
        serverUpdatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
    return;
  }

  const id = makeDocId('stf');
  const path = `workspaces/${uid}/staff/${id}`;
  try {
    await setDoc(doc(db, 'workspaces', uid, 'staff', id), {
      id,
      ownerUid: uid,
      name,
      photoUrl: String(payload.photoUrl || '').slice(0, 2000),
      position: String(payload.position || 'បុគ្គលិកលក់').trim().slice(0, 120),
      phone: String(payload.phone || '').trim().slice(0, 64),
      address: String(payload.address || '').trim().slice(0, 400),
      createdAt: new Date().toISOString(),
      ...(cleanOp ? { operatorEmail: cleanOp } : {}),
      serverUpdatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function deleteStaffFs(uid: string, staffId: string): Promise<void> {
  if (await ensureSupabaseOrThrowIfConfigured()) {
    await deleteStaffSupabase(staffId);
    return;
  }
  const path = `workspaces/${uid}/staff/${staffId}`;
  try {
    await deleteDoc(doc(db, 'workspaces', uid, 'staff', staffId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function savePriceRecordFs(
  uid: string,
  payload: { id?: string; productName: string; imageUrl: string; prices: PriceTier[] },
  operatorEmail = ''
): Promise<void> {
  const productName = payload.productName.trim().slice(0, 200);
  if (!productName) throw new Error('សូមបញ្ចូលឈ្មោះទំនិញ។');
  const cleanOp = operatorEmail.trim().toLowerCase().slice(0, 200);

  if (await ensureSupabaseOrThrowIfConfigured()) {
    await savePriceRecordSupabase(payload, cleanOp);
    return;
  }

  if (payload.id) {
    const path = `workspaces/${uid}/priceRecords/${payload.id}`;
    try {
      await updateDoc(doc(db, 'workspaces', uid, 'priceRecords', payload.id), {
        productName,
        imageUrl: (payload.imageUrl || '').slice(0, 2000),
        prices: payload.prices.slice(0, 30),
        updatedAt: new Date().toISOString(),
        serverUpdatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
    return;
  }

  const id = makeDocId('prc');
  const path = `workspaces/${uid}/priceRecords/${id}`;
  try {
    await setDoc(doc(db, 'workspaces', uid, 'priceRecords', id), {
      id,
      ownerUid: uid,
      productName,
      imageUrl: (payload.imageUrl || '').slice(0, 2000),
      prices: payload.prices.slice(0, 30),
      updatedAt: new Date().toISOString(),
      ...(cleanOp ? { operatorEmail: cleanOp } : {}),
      serverUpdatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function deletePriceRecordFs(uid: string, id: string): Promise<void> {
  if (await ensureSupabaseOrThrowIfConfigured()) {
    await deletePriceRecordSupabase(id);
    return;
  }
  const path = `workspaces/${uid}/priceRecords/${id}`;
  try {
    await deleteDoc(doc(db, 'workspaces', uid, 'priceRecords', id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function updateSettingsFs(
  uid: string,
  currentSettings: WorkspaceSettings,
  patch: Partial<WorkspaceSettings>
): Promise<void> {
  if (!auth.currentUser || auth.currentUser.uid !== uid) {
    throw new Error('សូមចូលគណនី Admin ជាមុនសិន មុនពេលរក្សាទុកការកំណត់។');
  }
  const path = `workspaces/${uid}`;
  const rawMerged = {
    ...currentSettings,
    ...patch,
  };
  const merged: WorkspaceSettings = {
    personalName: String(rawMerged.personalName || '').slice(0, 200),
    personalPhone: String(rawMerged.personalPhone || '').slice(0, 64),
    businessName: String(rawMerged.businessName || 'DR-POS').slice(0, 200),
    darkMode: Boolean(rawMerged.darkMode),
    language:
      rawMerged.language === 'en' || rawMerged.language === 'kr' ? rawMerged.language : 'kh',
    invoiceLanguage: normalizeInvoiceLanguageCode(rawMerged.invoiceLanguage, 'kr'),
    adminInvoiceLanguages: sanitizeAdminInvoiceLanguagesMap(rawMerged.adminInvoiceLanguages),
    currency:
      rawMerged.currency === 'kh' || rawMerged.currency === 'kr' ? rawMerged.currency : 'en',
    adminCurrencies: sanitizeAdminCurrenciesMap(rawMerged.adminCurrencies),
    soundEnabled: Boolean(rawMerged.soundEnabled),
    problemCustomersRealtimeSync: rawMerged.problemCustomersRealtimeSync !== false,
    warehouses: (Array.isArray(rawMerged.warehouses) ? rawMerged.warehouses : [])
      .map((x) => String(x || ''))
      .slice(0, 100),
    stores: (Array.isArray(rawMerged.stores) ? rawMerged.stores : [])
      .map((x) => String(x || ''))
      .slice(0, 100),
    groups: (Array.isArray(rawMerged.groups) ? rawMerged.groups : [])
      .map((x) => String(x || ''))
      .slice(0, 100),
    categories: (Array.isArray(rawMerged.categories) ? rawMerged.categories : [])
      .map((x) => String(x || ''))
      .slice(0, 100),
    accessRules: (Array.isArray(rawMerged.accessRules) ? rawMerged.accessRules : []).slice(0, 100),
    saleProfiles: (Array.isArray(rawMerged.saleProfiles) ? rawMerged.saleProfiles : []).slice(
      0,
      100
    ),
    adminProfiles: (Array.isArray(rawMerged.adminProfiles) ? rawMerged.adminProfiles : []).slice(
      0,
      100
    ),
    warehouseProfiles: (Array.isArray(rawMerged.warehouseProfiles)
      ? rawMerged.warehouseProfiles
      : []
    )
      .slice(0, 100)
      .map((wp) => ({
        id: String(wp.id || ''),
        uid: String(wp.uid || ''),
        name: String(wp.name || '').trim().slice(0, 200),
        email: String(wp.email || '').trim().toLowerCase().slice(0, 200),
        assignedAdminEmail: String(wp.assignedAdminEmail || '')
          .trim()
          .toLowerCase()
          .slice(0, 200),
        active: wp.active !== false,
        createdAt: String(wp.createdAt || ''),
      }))
      .filter((wp) => Boolean(wp.uid && wp.email)),
  };
  const ownerEmail = (auth.currentUser.email || '').trim().toLowerCase();
  let backendErrMsg = '';
  const backendSaved = await saveWorkspaceSettingsSupabase({
    ownerEmail,
    settings: merged,
  }).catch((err) => {
    backendErrMsg = err instanceof Error ? err.message : String(err || '');
    return false;
  });

  if (backendSaved) {
    if (!isFirestoreQuotaCooldownActive() && !isSupabaseConfiguredOnServer()) {
      void (async () => {
        try {
          await updateDoc(doc(db, 'workspaces', uid), {
            settings: packSettingsForFirestore(merged),
            serverUpdatedAt: serverTimestamp(),
          });
        } catch (err) {
          if (isQuotaFirestoreError(err)) {
            markFirestoreQuotaExhausted();
            return;
          }
          const errCode = String((err as { code?: string })?.code || '').toLowerCase();
          if (errCode === 'not-found') {
            try {
              await setDoc(doc(db, 'workspaces', uid), {
                ownerUid: uid,
                ownerEmail: ownerEmail || `${uid}@drpos.local`,
                settings: packSettingsForFirestore(merged),
                serverCreatedAt: serverTimestamp(),
                serverUpdatedAt: serverTimestamp(),
              });
            } catch (seedErr) {
              if (isQuotaFirestoreError(seedErr)) {
                markFirestoreQuotaExhausted();
              }
            }
          }
        }
      })();
    }
    return;
  }

  if (isFirestoreQuotaCooldownActive() || isSupabaseConfiguredOnServer()) {
    throw new Error(
      backendErrMsg.trim()
        ? backendErrMsg.trim()
        : 'មិនអាចរក្សាទុកការកំណត់ទៅម៉ាស៊ីនមេបានទេនៅពេលនេះ។ សូមព្យាយាមម្ដងទៀត។'
    );
  }

  try {
    await updateDoc(doc(db, 'workspaces', uid), {
      settings: packSettingsForFirestore(merged),
      serverUpdatedAt: serverTimestamp(),
    });
  } catch (err) {
    if (isQuotaFirestoreError(err)) {
      markFirestoreQuotaExhausted();
    }
    const errCode = String((err as { code?: string })?.code || '').toLowerCase();
    if (errCode === 'not-found') {
      try {
        await setDoc(doc(db, 'workspaces', uid), {
          ownerUid: uid,
          ownerEmail: ownerEmail || `${uid}@drpos.local`,
          settings: packSettingsForFirestore(merged),
          serverCreatedAt: serverTimestamp(),
          serverUpdatedAt: serverTimestamp(),
        });
        return;
      } catch (seedErr) {
        if (isQuotaFirestoreError(seedErr)) {
          markFirestoreQuotaExhausted();
        }
        handleFirestoreError(seedErr, OperationType.WRITE, path);
      }
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateSalePreferencesFs(
  uid: string,
  saleName: string,
  patch: Partial<SaleUserPreferences>
): Promise<SaleUserPreferences> {
  if (!auth.currentUser || auth.currentUser.uid !== uid) {
    throw new Error('សូមចូលគណនីជាមុនសិន មុនពេលរក្សាទុកការកំណត់ផ្ទាល់ខ្លួន។');
  }
  const targetSaleKey = normalizeSaleKey(saleName);
  if (!targetSaleKey) {
    return {};
  }

  const ownerEmail = (auth.currentUser.email || '').trim().toLowerCase();
  const supaRes = await saveSalePreferencesSupabase({
    ownerEmail,
    saleName,
    preferences: patch,
  }).catch(() => ({ ok: false as const }));
  if (supaRes.ok) {
    return supaRes.preferences || {};
  }

  if (isFirestoreQuotaCooldownActive() || isSupabaseConfiguredOnServer()) {
    const mongoWs = await loadWorkspaceSettingsFromMongo().catch(() => ({ usedMongo: false as const }));
    if (mongoWs.usedMongo && mongoWs.settings) {
      const profiles = Array.isArray(mongoWs.settings.saleProfiles) ? mongoWs.settings.saleProfiles : [];
      const matching = profiles.filter((sp) => normalizeSaleKey(sp?.name || '') === targetSaleKey);
      let prevPrefs: SaleUserPreferences = {};
      for (const mp of matching) {
        if (mp.preferences) prevPrefs = mp.preferences;
      }
      const nextPrefs: SaleUserPreferences = {
        ...(typeof patch.darkMode === 'boolean' ? { darkMode: patch.darkMode } : typeof prevPrefs.darkMode === 'boolean' ? { darkMode: prevPrefs.darkMode } : {}),
        ...(typeof patch.soundEnabled === 'boolean' ? { soundEnabled: patch.soundEnabled } : typeof prevPrefs.soundEnabled === 'boolean' ? { soundEnabled: prevPrefs.soundEnabled } : {}),
        ...(patch.language === 'kh' || patch.language === 'en' || patch.language === 'kr'
          ? { language: patch.language }
          : prevPrefs.language === 'kh' || prevPrefs.language === 'en' || prevPrefs.language === 'kr'
            ? { language: prevPrefs.language }
            : {}),
        updatedAt: new Date().toISOString().slice(0, 64),
      };
      if (matching.length > 0) {
        const nextProfiles = profiles.map((sp) =>
          normalizeSaleKey(sp?.name || '') === targetSaleKey ? { ...sp, preferences: nextPrefs } : sp
        );
        await saveWorkspaceSettingsToMongo(ownerEmail, {
          ...mongoWs.settings,
          saleProfiles: nextProfiles,
        }).catch(() => false);
      }
      return nextPrefs;
    }
    return {};
  }

  const path = `workspaces/${uid}`;
  const wsRef = doc(db, 'workspaces', uid);

  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(wsRef);
      if (!snap.exists()) {
        throw new Error('មិនមានទិន្នន័យ Workspace នៅក្នុងប្រព័ន្ធទេ។');
      }
      const data = snap.data() || {};
      const latestSettings = (data.settings || {}) as Partial<WorkspaceSettings>;
      const currentProfiles = Array.isArray(latestSettings.saleProfiles)
        ? (latestSettings.saleProfiles as SaleProfile[])
        : [];

      const matchingProfiles = currentProfiles.filter(
        (sp) => normalizeSaleKey(sp?.name || '') === targetSaleKey
      );
      if (matchingProfiles.length === 0) {
        const standalonePrefs: SaleUserPreferences = {
          ...(typeof patch.darkMode === 'boolean' ? { darkMode: patch.darkMode } : {}),
          ...(typeof patch.soundEnabled === 'boolean' ? { soundEnabled: patch.soundEnabled } : {}),
          ...(patch.language === 'kh' || patch.language === 'en' || patch.language === 'kr'
            ? { language: patch.language }
            : {}),
          updatedAt: new Date().toISOString().slice(0, 64),
        };
        return standalonePrefs;
      }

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
        ...(typeof patch.darkMode === 'boolean'
          ? { darkMode: patch.darkMode }
          : typeof latestPrevPrefs.darkMode === 'boolean'
            ? { darkMode: latestPrevPrefs.darkMode }
            : {}),
        ...(typeof patch.soundEnabled === 'boolean'
          ? { soundEnabled: patch.soundEnabled }
          : typeof latestPrevPrefs.soundEnabled === 'boolean'
            ? { soundEnabled: latestPrevPrefs.soundEnabled }
            : {}),
        ...(patch.language === 'kh' || patch.language === 'en' || patch.language === 'kr'
          ? { language: patch.language }
          : latestPrevPrefs.language === 'kh' ||
              latestPrevPrefs.language === 'en' ||
              latestPrevPrefs.language === 'kr'
            ? { language: latestPrevPrefs.language }
            : {}),
        updatedAt: new Date().toISOString().slice(0, 64),
      };

      const nextProfiles = currentProfiles.map((sp) =>
        normalizeSaleKey(sp?.name || '') === targetSaleKey
          ? { ...sp, preferences: nextPrefs }
          : sp
      );

      const unpackedLatest = unpackSettingsFromFirestore(
        latestSettings as Record<string, unknown>,
        String(data.ownerEmail || ''),
        String(latestSettings.personalName || '')
      );
      tx.update(wsRef, {
        settings: packSettingsForFirestore({
          ...unpackedLatest,
          saleProfiles: nextProfiles.slice(0, 100),
        }),
        serverUpdatedAt: serverTimestamp(),
      });

      return nextPrefs;
    });
  } catch (err) {
    if (isQuotaFirestoreError(err)) {
      markFirestoreQuotaExhausted();
      return {};
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
    return {};
  }
}

export async function updateWorkspaceLicenseFs(
  uid: string,
  license: WorkspaceLicense
): Promise<void> {
  if (!auth.currentUser || auth.currentUser.uid !== uid) return;
  const path = `workspaces/${uid}`;
  const cleanLicense: WorkspaceLicense = {
    trialStartedAt: String(license.trialStartedAt || new Date().toISOString()).slice(0, 64),
    expireAt: String(license.expireAt || new Date().toISOString()).slice(0, 64),
    planType: license.planType === 'paid' ? 'paid' : 'trial',
    telegramUrl: String(license.telegramUrl || 'https://t.me/houtdara').slice(0, 500),
    developerUpdatedAt: String(license.developerUpdatedAt || '').slice(0, 64),
  };
  const ownerEmail = (auth.currentUser.email || '').trim().toLowerCase();
  const backendSaved = await saveWorkspaceSettingsSupabase({
    ownerEmail,
    license: cleanLicense,
  }).catch(() => false);

  if (backendSaved || isFirestoreQuotaCooldownActive() || isSupabaseConfiguredOnServer()) {
    if (backendSaved && !isFirestoreQuotaCooldownActive() && !isSupabaseConfiguredOnServer()) {
      void (async () => {
        try {
          await updateDoc(doc(db, 'workspaces', uid), {
            license: cleanLicense,
            serverUpdatedAt: serverTimestamp(),
          });
        } catch (err) {
          if (isQuotaFirestoreError(err)) {
            markFirestoreQuotaExhausted();
          }
        }
      })();
    }
    return;
  }

  try {
    await updateDoc(doc(db, 'workspaces', uid), {
      license: cleanLicense,
      serverUpdatedAt: serverTimestamp(),
    });
  } catch (err) {
    if (!auth.currentUser || auth.currentUser.uid !== uid) return;
    if (isQuotaFirestoreError(err)) {
      markFirestoreQuotaExhausted();
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteAccountWorkspaceFs(
  uid: string,
  options?: { masterEmail?: string; subAdminEmails?: string[]; warehouseEmails?: string[] }
): Promise<void> {
  const emailSet = new Set<string>();
  const subEmailSet = new Set<string>();
  const whEmailSet = new Set<string>();
  const whUidSet = new Set<string>();

  let masterEmail = String(options?.masterEmail || auth.currentUser?.email || '')
    .trim()
    .toLowerCase();
  if (masterEmail && masterEmail.includes('@')) {
    emailSet.add(masterEmail);
  }
  for (const se of options?.subAdminEmails || []) {
    const clean = String(se || '').trim().toLowerCase();
    if (clean && clean.includes('@')) {
      subEmailSet.add(clean);
      emailSet.add(clean);
    }
  }
  for (const we of options?.warehouseEmails || []) {
    const clean = String(we || '').trim().toLowerCase();
    if (clean && clean.includes('@')) {
      whEmailSet.add(clean);
    }
  }

  // Read authoritative workspace root doc to make sure ALL sub-admin & warehouse Gmails are captured before deletion
  try {
    const wsRef = doc(db, 'workspaces', uid);
    const wsSnap = await getDocFromServer(wsRef).catch(() => getDoc(wsRef));
    if (wsSnap.exists()) {
      const wsData = wsSnap.data() as {
        ownerEmail?: string;
        settings?: {
          adminProfiles?: Array<{ email?: string }>;
          warehouseProfiles?: Array<{ uid?: string; email?: string }>;
        };
      };
      const docOwnerEmail = String(wsData?.ownerEmail || '').trim().toLowerCase();
      if (docOwnerEmail && docOwnerEmail.includes('@')) {
        if (!masterEmail) masterEmail = docOwnerEmail;
        emailSet.add(docOwnerEmail);
      }
      const docAdmins = Array.isArray(wsData?.settings?.adminProfiles)
        ? wsData.settings!.adminProfiles!
        : [];
      for (const adm of docAdmins) {
        const cleanAdm = String(adm?.email || '').trim().toLowerCase();
        if (cleanAdm && cleanAdm.includes('@')) {
          subEmailSet.add(cleanAdm);
          emailSet.add(cleanAdm);
        }
      }
      const unpackedWs = unpackSettingsFromFirestore(
        (wsData?.settings || {}) as Record<string, unknown>,
        docOwnerEmail,
        ''
      );
      const docWhs = unpackedWs.warehouseProfiles || [];
      for (const wh of docWhs) {
        const cleanWh = String(wh?.email || '').trim().toLowerCase();
        if (cleanWh && cleanWh.includes('@')) {
          whEmailSet.add(cleanWh);
        }
      }
    }
  } catch {
    // Proceed with caller-supplied email list if workspace doc is already unreadable
  }

  const allEmails = Array.from(emailSet);
  const allSubEmails = Array.from(subEmailSet);
  const allWhEmails = Array.from(whEmailSet);

  // 1. Purge MongoDB & Supabase workspace partitions BEFORE auth.currentUser is deleted (requires valid ID token)
  const [mongoDeleted] = await Promise.all([
    deleteWorkspaceFromMongoSync(allEmails),
    deleteWorkspaceFromSupabaseSync().catch(() => false),
  ]);
  if (!mongoDeleted && typeof navigator !== 'undefined' && navigator.onLine !== false) {
    const detail = getLastMongoErrorDetail();
    throw new Error(
      detail
        ? `មិនអាចលុបរបាយការណ៍ពី MongoDB បានទេនៅពេលនេះ។ សូមពិនិត្យការតភ្ជាប់អ៊ីនធឺណិត រួចព្យាយាមម្ដងទៀត! (${detail})`
        : 'មិនអាចលុបរបាយការណ៍ពី MongoDB បានទេនៅពេលនេះ។ សូមពិនិត្យការតភ្ជាប់អ៊ីនធឺណិត រួចព្យាយាមម្ដងទៀត!'
    );
  }

  // 2. Unregister Master Admin Gmail + ALL Sub-Admin & Warehouse Manager Gmails from Developer Vault (Server + Firestore)
  await unregisterWorkspaceAccountRegistry({
    uid,
    masterEmail,
    subAdminEmails: allSubEmails,
    warehouseEmails: allWhEmails,
  });

  if (isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive()) {
    return;
  }

  // 3. Delete all Firestore subcollections (only when Firestore mode is active and not cooled down)
  const subcollections = [
    'products',
    'orders',
    'staff',
    'priceRecords',
    'stockLogs',
    'problemCustomers',
    'salePresence',
    'activityLogs',
  ] as const;

  for (const sub of subcollections) {
    const subPath = `workspaces/${uid}/${sub}`;
    try {
      const snap = await getDocs(
        query(collection(db, 'workspaces', uid, sub), where('ownerUid', '==', uid))
      );
      if (!snap.empty) {
        const BATCH_LIMIT = 450;
        for (let i = 0; i < snap.docs.length; i += BATCH_LIMIT) {
          const batch = writeBatch(db);
          snap.docs.slice(i, i + BATCH_LIMIT).forEach((d) => batch.delete(d.ref));
          await batch.commit();
        }
      }
    } catch (err) {
      if (isQuotaFirestoreError(err)) {
        markFirestoreQuotaExhausted();
        return;
      }
      handleFirestoreError(err, OperationType.DELETE, subPath);
    }
  }

  // 4. Delete workspace root document last
  try {
    await deleteDoc(doc(db, 'workspaces', uid));
  } catch (err) {
    if (isQuotaFirestoreError(err)) {
      markFirestoreQuotaExhausted();
      return;
    }
    handleFirestoreError(err, OperationType.DELETE, `workspaces/${uid}`);
  }
}

const knownPresenceDocs = new Set<string>();
const presenceWriteQueues = new Map<string, Promise<void>>();

function enqueuePresenceWrite(queueKey: string, task: () => Promise<void>): Promise<void> {
  const prev = presenceWriteQueues.get(queueKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  presenceWriteQueues.set(queueKey, next);
  return next.finally(() => {
    if (presenceWriteQueues.get(queueKey) === next) {
      presenceWriteQueues.delete(queueKey);
    }
  });
}

function stripSalePresence(
  raw: Record<string, unknown>,
  observedAtMs?: number
): SalePresence {
  const srvTs = raw.serverUpdatedAt as { toMillis?: () => number } | undefined;
  const serverUpdatedMs =
    srvTs && typeof srvTs.toMillis === 'function' ? srvTs.toMillis() : undefined;
  return {
    id: String(raw.id || ''),
    ownerUid: String(raw.ownerUid || ''),
    saleName: String(raw.saleName || ''),
    saleKey: String(raw.saleKey || ''),
    ownerAdminEmail: String(raw.ownerAdminEmail || '').toLowerCase(),
    online: Boolean(raw.online),
    activePage: String(raw.activePage || 'dashboard'),
    deviceType: String(raw.deviceType || 'desktop'),
    loggedInAt: String(raw.loggedInAt || ''),
    lastSeenAt: String(raw.lastSeenAt || ''),
    ...(serverUpdatedMs ? { serverUpdatedMs } : {}),
    ...(observedAtMs ? { observedAtMs } : {}),
  };
}

export async function upsertSalePresenceFs(
  uid: string,
  payload: {
    presenceId: string;
    saleName: string;
    saleKey: string;
    ownerAdminEmail: string;
    online: boolean;
    activePage: string;
    deviceType: string;
    loggedInAt: string;
  }
): Promise<void> {
  if (!auth.currentUser || auth.currentUser.uid !== uid) return;
  const cleanId = payload.presenceId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const cleanName = payload.saleName.trim().slice(0, 200);
  const cleanKey = payload.saleKey.trim().toLowerCase().slice(0, 200);
  if (!cleanId || !cleanName || !cleanKey) return;

  const queueKey = `${uid}:${cleanId}`;
  return enqueuePresenceWrite(queueKey, async () => {
    if (!auth.currentUser || auth.currentUser.uid !== uid) return;
    if (await ensureSupabaseAvailable()) {
      const ok = await upsertSalePresenceSupabase({
        presenceId: cleanId,
        saleName: cleanName,
        saleKey: cleanKey,
        ownerAdminEmail: payload.ownerAdminEmail.trim().toLowerCase().slice(0, 200),
        online: Boolean(payload.online),
        activePage: String(payload.activePage || 'dashboard').slice(0, 64),
        deviceType: String(payload.deviceType || 'desktop').slice(0, 32),
        loggedInAt: String(payload.loggedInAt || new Date().toISOString()).slice(0, 64),
      });
      if (ok) return;
    }
    if (isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive()) return;

    const ref = doc(db, 'workspaces', uid, 'salePresence', cleanId);
    const nowIso = new Date().toISOString();
    const cleanLoggedInAt = String(payload.loggedInAt || nowIso).slice(0, 64);
    const updateBody = {
      saleName: cleanName,
      saleKey: cleanKey,
      ownerAdminEmail: payload.ownerAdminEmail.trim().toLowerCase().slice(0, 200),
      online: Boolean(payload.online),
      activePage: String(payload.activePage || 'dashboard').slice(0, 64),
      deviceType: String(payload.deviceType || 'desktop').slice(0, 32),
      lastSeenAt: nowIso,
      serverUpdatedAt: serverTimestamp(),
    };

    const createFullDoc = async () => {
      await setDoc(ref, {
        id: cleanId,
        ownerUid: uid,
        ...updateBody,
        loggedInAt: cleanLoggedInAt,
      });
      knownPresenceDocs.add(queueKey);
    };

    try {
      if (!knownPresenceDocs.has(queueKey)) {
        const snap = await getDocFromServer(ref).catch(() => getDoc(ref).catch(() => null));
        if (!snap || !snap.exists()) {
          await createFullDoc();
          return;
        }
        knownPresenceDocs.add(queueKey);
      }
      await updateDoc(ref, updateBody);
    } catch {
      knownPresenceDocs.delete(queueKey);
      try {
        const snap = await getDocFromServer(ref).catch(() => null);
        if (!snap || !snap.exists()) {
          await createFullDoc();
        } else {
          knownPresenceDocs.add(queueKey);
          await updateDoc(ref, updateBody);
        }
      } catch {
        // Ignore transient offline/unauthenticated teardown races
      }
    }
  });
}

export async function markSalePresenceOfflineFs(
  uid: string,
  presenceId: string
): Promise<void> {
  if (!auth.currentUser || auth.currentUser.uid !== uid) return;
  const cleanId = presenceId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  if (!cleanId) return;
  const queueKey = `${uid}:${cleanId}`;
  return enqueuePresenceWrite(queueKey, async () => {
    if (!auth.currentUser || auth.currentUser.uid !== uid) return;
    if (await ensureSupabaseAvailable()) {
      const ok = await markSalePresenceOfflineSupabase(cleanId);
      if (ok) return;
    }
    if (isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive()) return;
    try {
      await updateDoc(doc(db, 'workspaces', uid, 'salePresence', cleanId), {
        online: false,
        lastSeenAt: new Date().toISOString(),
        serverUpdatedAt: serverTimestamp(),
      });
    } catch {
      // Ignore if document wasn't created yet or user signed out mid-flight
    }
  });
}

export function subscribeToSalePresence(
  uid: string,
  onUpdate: (items: SalePresence[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = `workspaces/${uid}/salePresence`;
  const q = query(collection(db, 'workspaces', uid, 'salePresence'), where('ownerUid', '==', uid));
  const observedMap = new Map<string, { sig: string; observedAtMs: number }>();
  let hasInitialServerSnap = false;

  let unsub: Unsubscribe = () => {};
  let supaRealtimeUnsub: () => void = () => {};
  let supaPollTimer: number | null = null;
  let deltaInFlight = false;
  let deltaCursor = new Date().toISOString();
  const supaPresenceMap = new Map<string, SalePresence>();
  let disposed = false;

  const applySupabasePresenceList = (items: SalePresence[], isDelta: boolean) => {
    const nowMs = Date.now();
    if (!isDelta) {
      supaPresenceMap.clear();
      for (const p of items) {
        if (p?.id) supaPresenceMap.set(p.id, p);
      }
    } else {
      for (const p of items) {
        if (p?.id) supaPresenceMap.set(p.id, p);
      }
    }

    const activeIds = new Set<string>();
    const list: SalePresence[] = [];
    for (const item of supaPresenceMap.values()) {
      activeIds.add(item.id);
      const sig = `${Boolean(item.online)}|${item.lastSeenAt || ''}|${item.activePage || ''}|${item.serverUpdatedMs || ''}`;
      const prev = observedMap.get(item.id);
      let observedAtMs = prev?.observedAtMs;
      if (hasInitialServerSnap) {
        if (!prev || prev.sig !== sig) {
          observedAtMs = nowMs;
          observedMap.set(item.id, { sig, observedAtMs });
        }
      } else if (!prev) {
        observedMap.set(item.id, { sig, observedAtMs: 0 });
      }
      list.push({
        ...item,
        ...(observedAtMs ? { observedAtMs } : {}),
      });
    }

    for (const cachedId of observedMap.keys()) {
      if (!activeIds.has(cachedId)) observedMap.delete(cachedId);
    }
    hasInitialServerSnap = true;
    onUpdate(list);
  };

  const fetchSupaPresenceDelta = async () => {
    if (disposed || deltaInFlight) return;
    deltaInFlight = true;
    try {
      const delta = await fetchSupabaseChanges(deltaCursor, true);
      if (disposed || !delta || !delta.ok) return;
      deltaCursor = delta.serverNow || deltaCursor;
      if (delta.salePresence.length > 0) {
        applySupabasePresenceList(delta.salePresence, true);
      }
    } finally {
      deltaInFlight = false;
    }
  };

  const onVisible = () => {
    if (disposed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void fetchSupaPresenceDelta();
  };

  const attachFirestorePresence = () => {
    if (disposed) return;
    unsub = onSnapshot(
      q,
      (snap) => {
        const nowMs = Date.now();
        const activeIds = new Set<string>();
        const list = snap.docs.map((d) => {
          activeIds.add(d.id);
          const data = d.data() as Record<string, unknown>;
          const srvTs = data.serverUpdatedAt as { toMillis?: () => number } | undefined;
          const srvMs = srvTs && typeof srvTs.toMillis === 'function' ? srvTs.toMillis() : '';
          const sig = `${Boolean(data.online)}|${String(data.lastSeenAt || '')}|${String(
            data.activePage || ''
          )}|${srvMs}`;

          const prev = observedMap.get(d.id);
          let observedAtMs = prev?.observedAtMs;
          if (!snap.metadata.fromCache && hasInitialServerSnap) {
            if (!prev || prev.sig !== sig) {
              observedAtMs = nowMs;
              observedMap.set(d.id, { sig, observedAtMs });
            }
          } else if (!prev) {
            observedMap.set(d.id, { sig, observedAtMs: 0 });
          } else if (prev.sig !== sig && !snap.metadata.fromCache) {
            observedAtMs = nowMs;
            observedMap.set(d.id, { sig, observedAtMs });
          }

          return stripSalePresence(data, observedAtMs || undefined);
        });

        for (const cachedId of observedMap.keys()) {
          if (!activeIds.has(cachedId)) {
            observedMap.delete(cachedId);
          }
        }
        if (!snap.metadata.fromCache) {
          hasInitialServerSnap = true;
        }
        onUpdate(list);
      },
      (err) => {
        if (isNonRetryableFirestoreError(err)) {
          disposed = true;
          unsub();
        }
        if (onError) {
          try {
            handleFirestoreError(err, OperationType.LIST, path);
          } catch (wrapped) {
            onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
          }
        }
      }
    );
  };

  void (async () => {
    const supaReady = await ensureSupabaseAvailable();
    if (disposed) return;
    if (!supaReady) {
      if (!isSupabaseConfiguredOnServer()) {
        attachFirestorePresence();
      }
      return;
    }

    const boot = await bootstrapSupabaseWorkspace({
      ordersLimit: 20,
      stockLogsLimit: 15,
      includeMonitoring: true,
    });
    if (disposed) return;
    if (!boot || !boot.ok) {
      if (!isSupabaseConfiguredOnServer()) {
        attachFirestorePresence();
      }
      return;
    }

    deltaCursor = boot.serverNow;
    applySupabasePresenceList(boot.salePresence || [], false);

    const rawRealtimeUnsub = subscribeToSupabaseRealtimeBroadcast(boot.realtimeTopic, (ev) => {
      if (disposed) return;
      if (ev.kind === 'presence') {
        void fetchSupaPresenceDelta();
      }
    });

    const scheduleNextPresencePoll = () => {
      if (disposed || typeof window === 'undefined') return;
      if (supaPollTimer !== null) {
        window.clearTimeout(supaPollTimer);
        supaPollTimer = null;
      }
      const intervalMs = isSupabaseRealtimeSubscribed() ? 15_000 : 3_200;
      supaPollTimer = window.setTimeout(() => {
        supaPollTimer = null;
        if (disposed) return;
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
          void fetchSupaPresenceDelta();
        }
        scheduleNextPresencePoll();
      }, intervalMs);
    };

    const unsubRealtimeStatus = subscribeRealtimeStatusChange(() => {
      if (!disposed) scheduleNextPresencePoll();
    });

    supaRealtimeUnsub = () => {
      rawRealtimeUnsub();
      unsubRealtimeStatus();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', onVisible);
      window.addEventListener('focus', onVisible);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisible);
      }
      scheduleNextPresencePoll();
    }
  })();

  return () => {
    disposed = true;
    unsub();
    supaRealtimeUnsub();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onVisible);
      window.removeEventListener('focus', onVisible);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisible);
      }
      if (supaPollTimer !== null) {
        window.clearTimeout(supaPollTimer);
        supaPollTimer = null;
      }
    }
  };
}

function stripSaleActivityLog(raw: Record<string, unknown>): SaleActivityLog {
  const srvTs = raw.serverCreatedAt as { toMillis?: () => number } | undefined;
  const serverCreatedMs =
    srvTs && typeof srvTs.toMillis === 'function' ? srvTs.toMillis() : undefined;
  const validActions = new Set<SaleActivityActionType>([
    'order_created',
    'order_updated',
    'payment_updated',
    'order_deleted',
    'orders_bulk_deleted',
    'problem_customer_added',
  ]);
  const rawAction = String(raw.actionType || 'order_created') as SaleActivityActionType;
  return {
    id: String(raw.id || ''),
    ownerUid: String(raw.ownerUid || ''),
    saleName: String(raw.saleName || ''),
    saleKey: String(raw.saleKey || ''),
    ownerAdminEmail: String(raw.ownerAdminEmail || '').toLowerCase(),
    actionType: validActions.has(rawAction) ? rawAction : 'order_created',
    ...(raw.targetId ? { targetId: String(raw.targetId) } : {}),
    ...(raw.orderNumber ? { orderNumber: String(raw.orderNumber) } : {}),
    ...(raw.customerName ? { customerName: String(raw.customerName) } : {}),
    ...(typeof raw.amount === 'number' && Number.isFinite(raw.amount)
      ? { amount: Number(raw.amount) }
      : {}),
    summary: String(raw.summary || ''),
    createdAt: String(raw.createdAt || ''),
    ...(serverCreatedMs ? { serverCreatedMs } : {}),
  };
}

export async function logSaleActivityFs(
  uid: string,
  payload: {
    saleName: string;
    saleKey: string;
    ownerAdminEmail: string;
    actionType: SaleActivityActionType;
    targetId?: string;
    orderNumber?: string;
    customerName?: string;
    amount?: number;
    summary: string;
  }
): Promise<void> {
  if (!auth.currentUser || auth.currentUser.uid !== uid) return;
  const cleanSaleName = String(payload.saleName || '').trim().slice(0, 200);
  const cleanSaleKey = String(payload.saleKey || '').trim().toLowerCase().slice(0, 200);
  if (!cleanSaleName || !cleanSaleKey) return;

  if (await ensureSupabaseAvailable()) {
    const ok = await logSaleActivitySupabase({
      ...payload,
      saleName: cleanSaleName,
      saleKey: cleanSaleKey,
    });
    if (ok) return;
  }
  if (isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive()) return;

  const id = makeDocId('act');
  const path = `workspaces/${uid}/activityLogs/${id}`;
  const docBody: Record<string, unknown> = {
    id,
    ownerUid: uid,
    saleName: cleanSaleName,
    saleKey: cleanSaleKey,
    ownerAdminEmail: String(payload.ownerAdminEmail || '').trim().toLowerCase().slice(0, 200),
    actionType: payload.actionType,
    summary: String(payload.summary || '').trim().slice(0, 500),
    createdAt: new Date().toISOString().slice(0, 64),
    serverCreatedAt: serverTimestamp(),
  };

  if (payload.targetId) {
    docBody.targetId = String(payload.targetId).trim().slice(0, 128);
  }
  if (payload.orderNumber) {
    docBody.orderNumber = String(payload.orderNumber).trim().slice(0, 64);
  }
  if (payload.customerName) {
    docBody.customerName = String(payload.customerName).trim().slice(0, 200);
  }
  if (typeof payload.amount === 'number' && Number.isFinite(payload.amount) && payload.amount >= 0) {
    docBody.amount = roundUsdPrecision(payload.amount);
  }

  try {
    await setDoc(doc(db, 'workspaces', uid, 'activityLogs', id), docBody);
  } catch (err) {
    try {
      handleFirestoreError(err, OperationType.CREATE, path);
    } catch {
      // Non-fatal audit logging failure should not crash user's primary workflow
    }
  }
}

export function subscribeToSaleActivityLogs(
  uid: string,
  onUpdate: (items: SaleActivityLog[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = `workspaces/${uid}/activityLogs`;
  const logsCol = collection(db, 'workspaces', uid, 'activityLogs');
  let unsub: Unsubscribe = () => {};
  let supaRealtimeUnsub: () => void = () => {};
  let supaPollTimer: number | null = null;
  let deltaInFlight = false;
  let deltaCursor = new Date().toISOString();
  const supaActivityMap = new Map<string, SaleActivityLog>();
  let disposed = false;

  const emitSupabaseActivity = () => {
    const cutoffMs = getLogRetentionCutoffMs();
    const sorted = Array.from(supaActivityMap.values())
      .filter((item) => !isTimestampExpired(item.createdAt, item.serverCreatedMs, cutoffMs))
      .sort(
        (a, b) =>
          (b.serverCreatedMs || Date.parse(b.createdAt) || 0) -
          (a.serverCreatedMs || Date.parse(a.createdAt) || 0)
      )
      .slice(0, 120);
    onUpdate(sorted);
  };

  const fetchSupaActivityDelta = async () => {
    if (disposed || deltaInFlight) return;
    deltaInFlight = true;
    try {
      const delta = await fetchSupabaseChanges(deltaCursor, true);
      if (disposed || !delta || !delta.ok) return;
      deltaCursor = delta.serverNow || deltaCursor;
      if (delta.saleActivityLogs.length > 0) {
        for (const item of delta.saleActivityLogs) {
          if (item?.id) supaActivityMap.set(item.id, item);
        }
        emitSupabaseActivity();
      }
    } finally {
      deltaInFlight = false;
    }
  };

  const onVisible = () => {
    if (disposed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void fetchSupaActivityDelta();
  };

  const attach = (withOrderBy: boolean) => {
    unsub();
    const q = withOrderBy
      ? query(logsCol, where('ownerUid', '==', uid), orderBy('createdAt', 'desc'), limit(120))
      : query(logsCol, where('ownerUid', '==', uid), limit(120));

    unsub = onSnapshot(
      q,
      (snap) => {
        const cutoffMs = getLogRetentionCutoffMs();
        const items = snap.docs
          .map((d) => stripSaleActivityLog(d.data() as Record<string, unknown>))
          .filter((item) => !isTimestampExpired(item.createdAt, item.serverCreatedMs, cutoffMs))
          .sort((a, b) => (b.serverCreatedMs || Date.parse(b.createdAt) || 0) - (a.serverCreatedMs || Date.parse(a.createdAt) || 0));
        onUpdate(items);
      },
      (err) => {
        if (withOrderBy && isFailedPreconditionError(err) && !disposed) {
          attach(false);
          return;
        }
        if (isNonRetryableFirestoreError(err)) {
          disposed = true;
          unsub();
        }
        if (onError) {
          try {
            handleFirestoreError(err, OperationType.LIST, path);
          } catch (wrapped) {
            onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
          }
        }
      }
    );
  };

  void (async () => {
    const supaReady = await ensureSupabaseAvailable();
    if (disposed) return;
    if (!supaReady) {
      if (!isSupabaseConfiguredOnServer()) {
        attach(true);
      }
      return;
    }

    const boot = await bootstrapSupabaseWorkspace({
      ordersLimit: 20,
      stockLogsLimit: 15,
      includeMonitoring: true,
    });
    if (disposed) return;
    if (!boot || !boot.ok) {
      if (!isSupabaseConfiguredOnServer()) {
        attach(true);
      }
      return;
    }

    deltaCursor = boot.serverNow;
    supaActivityMap.clear();
    for (const item of boot.saleActivityLogs || []) {
      if (item?.id) supaActivityMap.set(item.id, item);
    }
    emitSupabaseActivity();

    const rawRealtimeUnsub = subscribeToSupabaseRealtimeBroadcast(boot.realtimeTopic, (ev) => {
      if (disposed) return;
      if (ev.kind === 'activity') {
        void fetchSupaActivityDelta();
      }
    });

    const scheduleNextActivityPoll = () => {
      if (disposed || typeof window === 'undefined') return;
      if (supaPollTimer !== null) {
        window.clearTimeout(supaPollTimer);
        supaPollTimer = null;
      }
      const intervalMs = isSupabaseRealtimeSubscribed() ? 15_000 : 3_500;
      supaPollTimer = window.setTimeout(() => {
        supaPollTimer = null;
        if (disposed) return;
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
          void fetchSupaActivityDelta();
        }
        scheduleNextActivityPoll();
      }, intervalMs);
    };

    const unsubRealtimeStatus = subscribeRealtimeStatusChange(() => {
      if (!disposed) scheduleNextActivityPoll();
    });

    supaRealtimeUnsub = () => {
      rawRealtimeUnsub();
      unsubRealtimeStatus();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', onVisible);
      window.addEventListener('focus', onVisible);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisible);
      }
      scheduleNextActivityPoll();
    }
  })();

  return () => {
    disposed = true;
    unsub();
    supaRealtimeUnsub();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onVisible);
      window.removeEventListener('focus', onVisible);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisible);
      }
      if (supaPollTimer !== null) {
        window.clearTimeout(supaPollTimer);
        supaPollTimer = null;
      }
    }
  };
}

async function purgeExpiredSubcollectionDocsFs(
  uid: string,
  subcollection: 'stockLogs' | 'activityLogs',
  cutoffMs: number,
  cutoffIso: string
): Promise<string[]> {
  if (!uid || !auth.currentUser || auth.currentUser.uid !== uid) return [];
  if (isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive()) return [];
  const colRef = collection(db, 'workspaces', uid, subcollection);
  const path = `workspaces/${uid}/${subcollection}`;
  const deletedIds: string[] = [];
  const BATCH_LIMIT = 200;
  const MAX_ROUNDS = 5;

  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (!auth.currentUser || auth.currentUser.uid !== uid) break;
      const snap = await getDocs(
        query(colRef, where('ownerUid', '==', uid), where('createdAt', '<', cutoffIso), limit(BATCH_LIMIT))
      );
      if (snap.empty) break;

      const batch = writeBatch(db);
      for (const d of snap.docs) {
        batch.delete(d.ref);
        deletedIds.push(d.id);
      }
      await batch.commit();

      if (snap.docs.length < BATCH_LIMIT) break;
    }
    return deletedIds;
  } catch (err) {
    if (isFailedPreconditionError(err)) {
      try {
        const snap = await getDocs(query(colRef, where('ownerUid', '==', uid), limit(150)));
        const expiredDocs = snap.docs.filter((d) => {
          const data = d.data() as Record<string, unknown>;
          const srvTs = data.serverCreatedAt as { toMillis?: () => number } | undefined;
          const srvMs = srvTs && typeof srvTs.toMillis === 'function' ? srvTs.toMillis() : undefined;
          return isTimestampExpired(String(data.createdAt || ''), srvMs, cutoffMs);
        });
        for (let i = 0; i < expiredDocs.length; i += BATCH_LIMIT) {
          if (!auth.currentUser || auth.currentUser.uid !== uid) break;
          const chunk = expiredDocs.slice(i, i + BATCH_LIMIT);
          const batch = writeBatch(db);
          for (const d of chunk) {
            batch.delete(d.ref);
            deletedIds.push(d.id);
          }
          await batch.commit();
        }
        return deletedIds;
      } catch (fallbackErr) {
        if (!isNonRetryableFirestoreError(fallbackErr)) {
          try {
            handleFirestoreError(fallbackErr, OperationType.DELETE, path);
          } catch {
            // Non-fatal cleanup error
          }
        }
        return deletedIds;
      }
    }
    if (!isNonRetryableFirestoreError(err)) {
      try {
        handleFirestoreError(err, OperationType.DELETE, path);
      } catch {
        // Non-fatal cleanup error
      }
    }
    return deletedIds;
  }
}

export async function purgeExpiredStockLogsFs(
  uid: string,
  days = LOG_RETENTION_DAYS
): Promise<{ deletedCount: number; deletedIds: string[] }> {
  if (!uid || !auth.currentUser || auth.currentUser.uid !== uid) {
    return { deletedCount: 0, deletedIds: [] };
  }
  const cutoffMs = getLogRetentionCutoffMs(days);
  const cutoffIso = new Date(cutoffMs).toISOString();

  await ensureSupabaseAvailable().catch(() => false);
  const supaPurge = await purgeExpiredLogsSupabase('stockLogs', days).catch(() => ({
    usedSupabase: false,
    deletedCount: 0,
    deletedIds: [] as string[],
  }));

  if (supaPurge.usedSupabase || isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive()) {
    if (supaPurge.deletedIds.length > 0) {
      await deleteStockLogsFromMongoSync(supaPurge.deletedIds).catch(() => false);
    }
    const mongoCutoff = await purgeExpiredStockLogsFromMongoSync(cutoffIso).catch(() => ({
      ok: false,
      deletedCount: 0,
    }));
    return {
      deletedCount: Math.max(supaPurge.deletedCount, mongoCutoff.deletedCount),
      deletedIds: supaPurge.deletedIds,
    };
  }

  const deletedIds = await purgeExpiredSubcollectionDocsFs(uid, 'stockLogs', cutoffMs, cutoffIso);
  if (deletedIds.length > 0) {
    await deleteStockLogsFromMongoSync(deletedIds).catch(() => false);
  }
  const mongoCutoff = await purgeExpiredStockLogsFromMongoSync(cutoffIso).catch(() => ({
    ok: false,
    deletedCount: 0,
  }));

  return {
    deletedCount: Math.max(deletedIds.length, mongoCutoff.deletedCount),
    deletedIds,
  };
}

export async function purgeExpiredActivityLogsFs(
  uid: string,
  days = LOG_RETENTION_DAYS
): Promise<{ deletedCount: number; deletedIds: string[] }> {
  if (!uid || !auth.currentUser || auth.currentUser.uid !== uid) {
    return { deletedCount: 0, deletedIds: [] };
  }
  await ensureSupabaseAvailable().catch(() => false);
  const supaPurge = await purgeExpiredLogsSupabase('activityLogs', days).catch(() => ({
    usedSupabase: false,
    deletedCount: 0,
    deletedIds: [] as string[],
  }));
  if (supaPurge.usedSupabase || isSupabaseConfiguredOnServer() || isFirestoreQuotaCooldownActive()) {
    return {
      deletedCount: supaPurge.deletedCount,
      deletedIds: supaPurge.deletedIds,
    };
  }

  const cutoffMs = getLogRetentionCutoffMs(days);
  const cutoffIso = new Date(cutoffMs).toISOString();

  const deletedIds = await purgeExpiredSubcollectionDocsFs(uid, 'activityLogs', cutoffMs, cutoffIso);
  return {
    deletedCount: deletedIds.length,
    deletedIds,
  };
}

export async function pushWarehouseMirrorToServer(workspace: WorkspaceData): Promise<void> {
  const masterUid = auth.currentUser?.uid;
  if (!masterUid || !workspace) return;
  try {
    const token = await auth.currentUser?.getIdToken().catch(() => '');
    if (!token) return;
    await fetch('/api/warehouse/sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        masterUid,
        masterEmail: workspace.email,
        settings: workspace.settings,
        products: workspace.products,
        orders: workspace.orders,
      }),
    });
  } catch {
    // Non-fatal background mirror sync
  }
}

export const NON_MANAGEMENT_FIRESTORE_COLLECTIONS = [
  'products',
  'orders',
  'staff',
  'priceRecords',
  'stockLogs',
  'problemCustomers',
  'salePresence',
  'activityLogs',
] as const;

export type FirestoreNonMgmtCollectionName =
  (typeof NON_MANAGEMENT_FIRESTORE_COLLECTIONS)[number];

export interface FirestorePurgeResult {
  ok: boolean;
  totalDeleted: number;
  deletedByCollection: Record<FirestoreNonMgmtCollectionName, number>;
  quotaExceeded: boolean;
  skippedReason?: string;
}

const NON_MGMT_PURGED_KEY_PREFIX = 'drpos_fs_nonmgmt_purged_v1_';

export async function purgeNonManagementFirestoreDataFs(
  uid: string,
  options?: { trigger?: 'auto' | 'manual' }
): Promise<FirestorePurgeResult> {
  const deletedByCollection: Record<FirestoreNonMgmtCollectionName, number> = {
    products: 0,
    orders: 0,
    staff: 0,
    priceRecords: 0,
    stockLogs: 0,
    problemCustomers: 0,
    salePresence: 0,
    activityLogs: 0,
  };

  if (!uid || !auth.currentUser || auth.currentUser.uid !== uid) {
    return {
      ok: false,
      totalDeleted: 0,
      deletedByCollection,
      quotaExceeded: false,
      skippedReason: 'not-master-owner',
    };
  }

  if (options?.trigger !== 'manual' && isFirestoreQuotaCooldownActive()) {
    return {
      ok: false,
      totalDeleted: 0,
      deletedByCollection,
      quotaExceeded: true,
      skippedReason: 'quota-cooldown',
    };
  }
  if (options?.trigger === 'manual' && isFirestoreQuotaCooldownActive()) {
    clearFirestoreQuotaExhausted();
  }

  // Confirm Supabase operational database is healthy and ready before purging Firestore operational subcollections
  const supaReady = await ensureSupabaseAvailable(true).catch(() => false);
  if (!supaReady) {
    return {
      ok: false,
      totalDeleted: 0,
      deletedByCollection,
      quotaExceeded: false,
      skippedReason: 'supabase-unavailable',
    };
  }

  const boot = await bootstrapSupabaseWorkspace({
    ordersLimit: 20,
    stockLogsLimit: 15,
    includeMonitoring: false,
  }).catch(() => null);
  if (!boot || !boot.ok) {
    return {
      ok: false,
      totalDeleted: 0,
      deletedByCollection,
      quotaExceeded: false,
      skippedReason: 'supabase-unavailable',
    };
  }

  // If Supabase workspace has zero records yet, backfill from Firestore first so no data is ever lost
  const supaIsEmpty =
    boot.products.length === 0 &&
    boot.orders.length === 0 &&
    boot.staff.length === 0 &&
    boot.priceRecords.length === 0 &&
    boot.stockLogs.length === 0 &&
    boot.problemCustomers.length === 0;

  const backfillKey = `drpos_supa_backfilled_v1_${uid}`;
  const alreadyBackfilled =
    typeof window !== 'undefined' && window.localStorage.getItem(backfillKey) === '1';

  if (supaIsEmpty && (!alreadyBackfilled || options?.trigger === 'manual')) {
    try {
      const [pSnap, oSnap, sSnap, prSnap, stkSnap, pcSnap] = await Promise.all([
        getDocs(query(collection(db, 'workspaces', uid, 'products'), where('ownerUid', '==', uid))),
        getDocs(query(collection(db, 'workspaces', uid, 'orders'), where('ownerUid', '==', uid), limit(2000))),
        getDocs(query(collection(db, 'workspaces', uid, 'staff'), where('ownerUid', '==', uid))),
        getDocs(query(collection(db, 'workspaces', uid, 'priceRecords'), where('ownerUid', '==', uid))),
        getDocs(query(collection(db, 'workspaces', uid, 'stockLogs'), where('ownerUid', '==', uid), limit(1000))),
        getDocs(query(collection(db, 'workspaces', uid, 'problemCustomers'), where('ownerUid', '==', uid))),
      ]);

      const fsProducts = pSnap.docs.map((d) => stripProduct(d.data()));
      const fsOrders = oSnap.docs.map((d) => stripOrder(d.data()));
      const fsStaff = sSnap.docs.map((d) => stripStaff(d.data()));
      const fsPrices = prSnap.docs.map((d) => stripPriceRecord(d.data()));
      const fsLogs = stkSnap.docs.map((d) => stripStockLog(d.data()));
      const fsProblems = pcSnap.docs.map((d) => stripProblemCustomer(d.data()));

      if (
        fsProducts.length > 0 ||
        fsOrders.length > 0 ||
        fsStaff.length > 0 ||
        fsPrices.length > 0 ||
        fsLogs.length > 0 ||
        fsProblems.length > 0
      ) {
        if (typeof window !== 'undefined' && options?.trigger === 'manual') {
          window.localStorage.removeItem(backfillKey);
        }
        const ok = await backfillWorkspaceToSupabaseOnce(uid, {
          products: fsProducts,
          orders: fsOrders,
          staff: fsStaff,
          priceRecords: fsPrices,
          stockLogs: fsLogs,
          problemCustomers: fsProblems,
        });
        if (!ok) {
          return {
            ok: false,
            totalDeleted: 0,
            deletedByCollection,
            quotaExceeded: false,
            skippedReason: 'backfill-failed',
          };
        }
      } else if (typeof window !== 'undefined') {
        window.localStorage.setItem(backfillKey, '1');
      }
    } catch (err) {
      if (isQuotaFirestoreError(err)) {
        markFirestoreQuotaExhausted();
        return {
          ok: false,
          totalDeleted: 0,
          deletedByCollection,
          quotaExceeded: true,
          skippedReason: 'quota-exceeded',
        };
      }
      return {
        ok: false,
        totalDeleted: 0,
        deletedByCollection,
        quotaExceeded: false,
        skippedReason: err instanceof Error ? err.message : 'backfill-read-error',
      };
    }
  }

  let totalDeleted = 0;
  let allEmptyVerified = true;
  const BATCH_LIMIT = 200;

  for (const sub of NON_MANAGEMENT_FIRESTORE_COLLECTIONS) {
    const colRef = collection(db, 'workspaces', uid, sub);
    for (let round = 0; round < 25; round++) {
      if (!auth.currentUser || auth.currentUser.uid !== uid) {
        return {
          ok: false,
          totalDeleted,
          deletedByCollection,
          quotaExceeded: false,
          skippedReason: 'auth-changed',
        };
      }
      try {
        const snap = await getDocs(query(colRef, where('ownerUid', '==', uid), limit(BATCH_LIMIT)));
        if (snap.empty) break;

        const batch = writeBatch(db);
        for (const d of snap.docs) {
          batch.delete(d.ref);
        }
        await batch.commit();

        deletedByCollection[sub] += snap.docs.length;
        totalDeleted += snap.docs.length;

        if (snap.docs.length < BATCH_LIMIT) {
          break;
        }
        if (round === 24) {
          allEmptyVerified = false;
        }
      } catch (err) {
        if (isQuotaFirestoreError(err)) {
          markFirestoreQuotaExhausted();
          return {
            ok: false,
            totalDeleted,
            deletedByCollection,
            quotaExceeded: true,
            skippedReason: 'quota-exceeded',
          };
        }
        allEmptyVerified = false;
        break;
      }
    }
  }

  if (allEmptyVerified && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(`${NON_MGMT_PURGED_KEY_PREFIX}${uid}`, '1');
      window.localStorage.setItem(backfillKey, '1');
    } catch {
      // Ignore storage errors
    }
  }

  return {
    ok: allEmptyVerified,
    totalDeleted,
    deletedByCollection,
    quotaExceeded: false,
  };
}

