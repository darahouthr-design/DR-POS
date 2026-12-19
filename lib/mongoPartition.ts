import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { MongoClient, type Collection, type Db, type Document } from 'mongodb';
import type {
  AdminProfile,
  CurrencyCode,
  LanguageCode,
  Order,
  PageId,
  SaleProfile,
  StockLogEntry,
  UserAccessRule,
  WarehouseManagerProfile,
  WorkspaceLicense,
  WorkspaceSettings,
} from '../src/types.js';
import { normalizeEmail, readVaultState } from './developerRegistry.js';

export interface FirebaseVerifiedUser {
  uid: string;
  email: string;
}

interface MongoPartitionCacheGlobal {
  clientPromise?: Promise<MongoClient | null> | null;
  clientUri?: string;
  resolvedUri?: string;
  indexesReady?: boolean;
  connectBackoffUntil?: number;
  backoffUri?: string;
  lastConnectError?: string;
  authFailed?: boolean;
  tokenCache?: Map<string, { uid: string; email: string; expiresAt: number }>;
  scopeCache?: Map<string, { scope: MongoCallerScope; expiresAt: number }>;
  deletedOrderTombstones?: Map<string, number>;
  deletedStockLogTombstones?: Map<string, number>;
}

const g = globalThis as typeof globalThis & {
  __drposMongo?: MongoPartitionCacheGlobal;
};

if (!g.__drposMongo) {
  g.__drposMongo = {
    tokenCache: new Map(),
    scopeCache: new Map(),
    deletedOrderTombstones: new Map(),
    deletedStockLogTombstones: new Map(),
  };
}
if (!g.__drposMongo.tokenCache) {
  g.__drposMongo.tokenCache = new Map();
}
if (!g.__drposMongo.scopeCache) {
  g.__drposMongo.scopeCache = new Map();
}
if (!g.__drposMongo.deletedOrderTombstones) {
  g.__drposMongo.deletedOrderTombstones = new Map();
}
if (!g.__drposMongo.deletedStockLogTombstones) {
  g.__drposMongo.deletedStockLogTombstones = new Map();
}

const TOKEN_CACHE_TTL_MS = 60 * 1000;
const SCOPE_CACHE_TTL_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const DELETE_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface FirebaseClientCfg {
  apiKey: string;
  projectId: string;
}

const FALLBACK_CFG: FirebaseClientCfg = {
  projectId: 'device-streaming-82b54df4',
  apiKey: 'AIzaSyDON4t9Evxw0gkJFATHs9-tAaziRwAvqWo',
};

let cachedFbCfg: FirebaseClientCfg | null = null;

function getFirebaseClientCfg(): FirebaseClientCfg {
  if (cachedFbCfg) return cachedFbCfg;

  const envKey = String(process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || '').trim();
  const envProj = String(
    process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || ''
  ).trim();
  if (envKey && envProj) {
    cachedFbCfg = { apiKey: envKey, projectId: envProj };
    return cachedFbCfg;
  }

  const runtimeDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const candidatePaths = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(runtimeDir, '..', 'firebase-applet-config.json'),
  ];
  for (const p of candidatePaths) {
    try {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<FirebaseClientCfg>;
        if (parsed.apiKey && parsed.projectId) {
          cachedFbCfg = { apiKey: parsed.apiKey, projectId: parsed.projectId };
          return cachedFbCfg;
        }
      }
    } catch {
      // Try next fallback path
    }
  }

  cachedFbCfg = FALLBACK_CFG;
  return cachedFbCfg;
}

function stripWrappingQuotes(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function buildEncodedCredentialFallbackUri(uri: string): string | null {
  const schemeMatch = uri.match(/^(mongodb(?:\+srv)?:\/\/)/i);
  if (!schemeMatch) return null;
  const scheme = schemeMatch[1];
  const rest = uri.slice(scheme.length);
  const slashIdx = rest.indexOf('/');
  const queryIdx = rest.indexOf('?');
  let authorityEnd = rest.length;
  if (slashIdx >= 0) authorityEnd = Math.min(authorityEnd, slashIdx);
  if (queryIdx >= 0) authorityEnd = Math.min(authorityEnd, queryIdx);
  const authority = rest.slice(0, authorityEnd);
  const tail = rest.slice(authorityEnd);
  const atIdx = authority.lastIndexOf('@');
  if (atIdx <= 0) return null;
  const userInfo = authority.slice(0, atIdx);
  const hostPart = authority.slice(atIdx + 1);
  if (!hostPart) return null;
  const colonIdx = userInfo.indexOf(':');
  if (colonIdx <= 0) return null;
  const rawUser = userInfo.slice(0, colonIdx);
  const rawPass = userInfo.slice(colonIdx + 1);
  const decodeSafe = (val: string): string => {
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  };
  const encodedUser = encodeURIComponent(decodeSafe(rawUser));
  const encodedPass = encodeURIComponent(decodeSafe(rawPass));
  const candidate = `${scheme}${encodedUser}:${encodedPass}@${hostPart}${tail}`;
  return candidate !== uri ? candidate : null;
}

export function getMongoUri(): string {
  return stripWrappingQuotes(
    String(
      process.env.MONGODB_URI ||
        process.env.MONGODB_URL ||
        process.env.MONGO_URL ||
        process.env.DATABASE_URL_MONGODB ||
        ''
    )
  );
}

export function getMongoDbName(): string {
  return stripWrappingQuotes(String(process.env.MONGODB_DB_NAME || 'drpos_enterprise')) || 'drpos_enterprise';
}

export function isMongoConfigured(): boolean {
  const uri = getMongoUri();
  return uri.startsWith('mongodb://') || uri.startsWith('mongodb+srv://');
}

function pruneMapIfNeeded<V>(map: Map<string, V>) {
  if (map.size <= MAX_CACHE_ENTRIES) return;
  const toDelete = map.size - Math.floor(MAX_CACHE_ENTRIES * 0.75);
  let count = 0;
  for (const k of map.keys()) {
    map.delete(k);
    count++;
    if (count >= toDelete) break;
  }
}

export async function verifyFirebaseIdToken(
  headers: Record<string, string | string[] | undefined>
): Promise<FirebaseVerifiedUser | null> {
  const rawAuth = headers.authorization ?? headers.Authorization;
  const authStr = Array.isArray(rawAuth) ? String(rawAuth[0] || '') : String(rawAuth || '');
  const idToken = authStr.startsWith('Bearer ') ? authStr.slice(7).trim() : '';
  if (!idToken || idToken.length < 20) return null;

  const cache = g.__drposMongo!.tokenCache!;
  const tokenKey = crypto.createHash('sha256').update(idToken).digest('hex');
  const cached = cache.get(tokenKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { uid: cached.uid, email: cached.email };
  }

  const cfg = getFirebaseClientCfg();
  const lookupUrl = `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 9000) : null;
    try {
      const res = await fetch(lookupUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (timer) clearTimeout(timer);

      if (res.ok) {
        const data = (await res.json()) as {
          users?: Array<{ localId?: string; email?: string }>;
        };
        const user = data.users?.[0];
        if (!user?.localId) return null;

        const verified: FirebaseVerifiedUser = {
          uid: String(user.localId),
          email: String(user.email || '').trim().toLowerCase(),
        };
        cache.set(tokenKey, {
          uid: verified.uid,
          email: verified.email,
          expiresAt: Date.now() + TOKEN_CACHE_TTL_MS,
        });
        pruneMapIfNeeded(cache);
        return verified;
      }

      // Do not retry on explicit 4xx invalid/expired token responses
      if (res.status >= 400 && res.status < 500) {
        return null;
      }
    } catch {
      if (timer) clearTimeout(timer);
    }

    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return null;
}

function isMongoAuthFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err || '').toLowerCase();
  const codeName =
    err && typeof err === 'object' && 'codeName' in err
      ? String((err as { codeName?: unknown }).codeName || '').toLowerCase()
      : '';
  return (
    msg.includes('bad auth') ||
    msg.includes('authentication failed') ||
    codeName === 'atlaserror' ||
    codeName === 'authenticationfailed'
  );
}

export function getLastMongoConnectError(): string {
  return String(g.__drposMongo?.lastConnectError || '');
}

async function connectSingleMongoUri(targetUri: string): Promise<MongoClient> {
  const client = new MongoClient(targetUri, {
    maxPoolSize: 3,
    minPoolSize: 0,
    maxIdleTimeMS: 30000,
    serverSelectionTimeoutMS: 9000,
    connectTimeoutMS: 9000,
    socketTimeoutMS: 18000,
  });
  client.on('error', (err) => {
    if (g.__drposMongo) {
      g.__drposMongo.lastConnectError = err instanceof Error ? err.message : String(err);
    }
  });
  try {
    return await client.connect();
  } catch (err) {
    client.close().catch(() => {});
    throw err;
  }
}

export async function getMongoDb(forceRetry = false): Promise<Db | null> {
  if (!isMongoConfigured()) return null;
  const uri = getMongoUri();
  const state = g.__drposMongo!;

  if (
    !forceRetry &&
    state.backoffUri === uri &&
    state.connectBackoffUntil &&
    state.connectBackoffUntil > Date.now()
  ) {
    return null;
  }

  if (!state.clientPromise || state.clientUri !== uri) {
    state.indexesReady = false;
    state.clientUri = uri;
    const activeUri = state.resolvedUri && state.clientUri === uri ? state.resolvedUri : uri;
    state.clientPromise = (async () => {
      try {
        const connected = await connectSingleMongoUri(activeUri);
        state.resolvedUri = activeUri;
        state.lastConnectError = '';
        state.authFailed = false;
        state.connectBackoffUntil = 0;
        state.backoffUri = '';
        return connected;
      } catch (err) {
        const encodedFallback = buildEncodedCredentialFallbackUri(uri);
        if (encodedFallback && encodedFallback !== activeUri) {
          try {
            const connectedFallback = await connectSingleMongoUri(encodedFallback);
            state.resolvedUri = encodedFallback;
            state.lastConnectError = '';
            state.authFailed = false;
            state.connectBackoffUntil = 0;
            state.backoffUri = '';
            return connectedFallback;
          } catch (fallbackErr) {
            err = fallbackErr;
          }
        }
        const msg = err instanceof Error ? err.message : 'MongoDB connection failed';
        const authFailed = isMongoAuthFailure(err);
        state.clientPromise = null;
        state.resolvedUri = undefined;
        state.lastConnectError = msg;
        state.authFailed = authFailed;
        state.backoffUri = uri;
        state.connectBackoffUntil = Date.now() + (authFailed ? 5 * 60 * 1000 : 15 * 1000);
        return null;
      }
    })();
  }

  let connectedClient: MongoClient | null = null;
  try {
    connectedClient = await state.clientPromise;
  } catch (err) {
    state.clientPromise = null;
    state.lastConnectError = err instanceof Error ? err.message : 'MongoDB connection failed';
    return null;
  }
  if (!connectedClient) return null;

  const db = connectedClient.db(getMongoDbName());

  if (!state.indexesReady) {
    state.indexesReady = true;
    ensureIndexes(db).catch(() => {
      state.indexesReady = false;
    });
  }

  return db;
}

async function ensureIndexes(db: Db): Promise<void> {
  const ordersCol = db.collection('drpos_orders');
  const stockLogsCol = db.collection('drpos_stock_logs');
  const tombstonesCol = db.collection('drpos_tombstones');
  const settingsCol = db.collection('drpos_workspace_settings');

  await Promise.all([
    ordersCol.createIndex({ ownerUid: 1, id: 1 }, { unique: true, background: true }),
    ordersCol.createIndex({ ownerUid: 1, createdAt: -1 }, { background: true }),
    ordersCol.createIndex({ ownerUid: 1, syncedAt: -1 }, { background: true }),
    ordersCol.createIndex(
      { ownerUid: 1, operatorEmail: 1, date: -1, createdAt: -1 },
      { background: true }
    ),
    ordersCol.createIndex(
      { ownerUid: 1, staffNameLower: 1, createdAt: -1 },
      { background: true }
    ),
    stockLogsCol.createIndex({ ownerUid: 1, id: 1 }, { unique: true, background: true }),
    stockLogsCol.createIndex({ ownerUid: 1, createdAt: -1 }, { background: true }),
    stockLogsCol.createIndex({ ownerUid: 1, syncedAt: -1 }, { background: true }),
    tombstonesCol.createIndex({ ownerUid: 1, kind: 1, docId: 1 }, { unique: true, background: true }),
    tombstonesCol.createIndex({ ownerUid: 1, kind: 1, deletedAt: -1 }, { background: true }),
    tombstonesCol.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, background: true }),
    settingsCol.createIndex({ ownerUid: 1 }, { unique: true, background: true }),
  ]);
}

function recordTombstones(map: Map<string, number>, uid: string, ids: string[]) {
  if (!ids.length) return;
  const expiresAt = Date.now() + DELETE_TOMBSTONE_TTL_MS;
  for (const id of ids) {
    map.set(`${uid}:${id}`, expiresAt);
  }
  pruneMapIfNeeded(map);
}

function isTombstoned(map: Map<string, number>, uid: string, id: string): boolean {
  const key = `${uid}:${id}`;
  const expiresAt = map.get(key);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    map.delete(key);
    return false;
  }
  return true;
}

function listActiveTombstonesForUid(map: Map<string, number>, uid: string): string[] {
  const prefix = `${uid}:`;
  const now = Date.now();
  const ids: string[] = [];
  for (const [key, expiresAt] of map.entries()) {
    if (!key.startsWith(prefix)) continue;
    if (expiresAt <= now) {
      map.delete(key);
      continue;
    }
    ids.push(key.slice(prefix.length));
  }
  return ids;
}

type TombstoneKind = 'order' | 'stock_log' | 'workspace';

async function recordPersistentTombstones(
  db: Db,
  uid: string,
  kind: TombstoneKind,
  ids: string[],
  nowIso: string
): Promise<void> {
  if (!ids.length) return;
  const tombstonesCol = db.collection('drpos_tombstones');
  const expiresAt = new Date(Date.now() + DELETE_TOMBSTONE_TTL_MS);
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const ops = chunk.map((docId) => ({
      updateOne: {
        filter: { ownerUid: uid, kind, docId },
        update: {
          $set: {
            ownerUid: uid,
            kind,
            docId,
            deletedAt: nowIso,
            expiresAt,
          },
        },
        upsert: true,
      },
    }));
    await tombstonesCol.bulkWrite(ops, { ordered: false }).catch(() => {});
  }
}

async function listPersistentTombstones(
  db: Db,
  uid: string,
  kind: TombstoneKind,
  sinceIso = ''
): Promise<string[]> {
  const filter: Record<string, unknown> = {
    ownerUid: uid,
    kind,
  };
  if (sinceIso) {
    filter.deletedAt = { $gt: sinceIso };
  }
  const docs = await db
    .collection('drpos_tombstones')
    .find(filter, { projection: { docId: 1 } })
    .sort({ deletedAt: -1 })
    .limit(2000)
    .toArray()
    .catch(() => []);
  return docs.map((d) => String(d.docId || '').trim()).filter(Boolean);
}

async function getPersistentTombstonedSubset(
  db: Db,
  uid: string,
  kind: TombstoneKind,
  candidateIds: string[]
): Promise<Set<string>> {
  if (!candidateIds.length) return new Set();
  const docs = await db
    .collection('drpos_tombstones')
    .find(
      {
        ownerUid: uid,
        kind,
        docId: { $in: candidateIds },
      },
      { projection: { docId: 1 } }
    )
    .toArray()
    .catch(() => []);
  return new Set(docs.map((d) => String(d.docId || '').trim()).filter(Boolean));
}

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeOrderForMongo(
  ownerUid: string,
  raw: Partial<Order>,
  syncedAtIso: string
): Document | null {
  const id = String(raw?.id || '').trim();
  if (!id) return null;
  const createdBy = String(raw.createdByEmail || '').trim().toLowerCase();
  const opEmail = String(raw.operatorEmail || createdBy).trim().toLowerCase();
  const staffName = String(raw.staffName || '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    ownerUid,
    id,
    orderNumber: String(raw.orderNumber || '').trim(),
    date: String(raw.date || '').trim(),
    time: String(raw.time || '').trim(),
    createdAt: String(raw.createdAt || syncedAtIso),
    customerName: String(raw.customerName || '').trim(),
    customerPhone: String(raw.customerPhone || '').trim(),
    customerAddress: String(raw.customerAddress || '').trim(),
    storeName: String(raw.storeName || '').trim(),
    groupName: String(raw.groupName || '').trim(),
    staffName,
    staffNameLower: staffName.toLowerCase(),
    warehouse: String(raw.warehouse || '').trim(),
    paymentStatus: raw.paymentStatus === 'unpaid' ? 'unpaid' : 'paid',
    dueDate: String(raw.dueDate || '').trim(),
    note: String(raw.note || '').trim(),
    items: Array.isArray(raw.items) ? raw.items : [],
    subtotalAmount: raw.subtotalAmount !== undefined ? Number(raw.subtotalAmount || 0) : undefined,
    discountType: raw.discountType === 'percent' ? 'percent' : 'amount',
    discountValue: Number(raw.discountValue || 0),
    discountAmount: Number(raw.discountAmount || 0),
    totalAmount: Number(raw.totalAmount || 0),
    totalCost: Number(raw.totalCost || 0),
    createdByEmail: createdBy,
    operatorEmail: opEmail,
    syncedAt: syncedAtIso,
  };
}

function sanitizeStockLogForMongo(
  ownerUid: string,
  raw: Partial<StockLogEntry>,
  syncedAtIso: string,
  fallbackEmail = ''
): Document | null {
  const id = String(raw?.id || '').trim();
  if (!id) return null;
  const opEmail = String(raw.operatorEmail || fallbackEmail).trim().toLowerCase();
  return {
    ownerUid,
    id,
    productId: String(raw.productId || '').trim(),
    productName: String(raw.productName || '').trim(),
    addedQuantity: Number(raw.addedQuantity || 0),
    previousStock: Number(raw.previousStock || 0),
    newStock: Number(raw.newStock || 0),
    warehouse: String(raw.warehouse || '').trim(),
    date: String(raw.date || '').trim(),
    createdAt: String(raw.createdAt || syncedAtIso),
    operatorEmail: opEmail,
    syncedAt: syncedAtIso,
  };
}

function stripMongoDoc<T>(doc: Document): T {
  const { _id, ownerUid, syncedAt, staffNameLower, ...rest } = doc as Record<string, unknown>;
  void _id;
  void ownerUid;
  void syncedAt;
  void staffNameLower;
  return rest as T;
}

interface MongoCallerScope {
  isWarehouse: boolean;
  forbidden: boolean;
  targetUid: string;
  forcedOperatorEmail: string;
  masterEmail: string;
}

async function resolveMongoCallerScope(
  user: FirebaseVerifiedUser
): Promise<MongoCallerScope> {
  const scopeCache = g.__drposMongo!.scopeCache!;
  const cached = scopeCache.get(user.uid);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.scope;
  }

  let resolved: MongoCallerScope = {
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
    // Fallback to direct user scope when vault is unreachable
  }

  scopeCache.set(user.uid, {
    scope: resolved,
    expiresAt: Date.now() + SCOPE_CACHE_TTL_MS,
  });
  pruneMapIfNeeded(scopeCache);
  return resolved;
}

function buildOperatorMongoFilter(opEmail: string, masterEmail: string): Record<string, unknown> {
  if (!opEmail) return {};
  if (opEmail === masterEmail) {
    return {
      $or: [
        { operatorEmail: opEmail },
        {
          operatorEmail: { $in: ['', null] },
          createdByEmail: { $in: [opEmail, '', null] },
        },
        {
          operatorEmail: { $exists: false },
          createdByEmail: { $in: [opEmail, '', null] },
        },
      ],
    };
  }
  return {
    $or: [
      { operatorEmail: opEmail },
      {
        operatorEmail: { $in: ['', null] },
        createdByEmail: opEmail,
      },
      {
        operatorEmail: { $exists: false },
        createdByEmail: opEmail,
      },
    ],
  };
}

function stripPricesFromOrder(order: Order): Order {
  return {
    ...order,
    items: (order.items || []).map((item) => {
      const { catalogUnitPrice: _omit, ...restItem } = item;
      void _omit;
      return {
        ...restItem,
        unitPrice: 0,
        costPrice: 0,
      };
    }),
    subtotalAmount: 0,
    discountValue: 0,
    discountAmount: 0,
    totalAmount: 0,
    totalCost: 0,
  };
}

export interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

export async function runMongoStatus(): Promise<ApiResult> {
  if (!isMongoConfigured()) {
    return {
      status: 200,
      body: {
        configured: false,
        connected: false,
        mode: 'firebase-only',
      },
    };
  }

  const started = Date.now();
  try {
    const db = await getMongoDb();
    if (!db) {
      return {
        status: 200,
        body: {
          configured: true,
          connected: false,
          mode: 'firebase-fallback',
          authFailed: Boolean(g.__drposMongo?.authFailed),
          error: getLastMongoConnectError() || 'MongoDB connection unavailable',
        },
      };
    }
    await db.command({ ping: 1 });
    return {
      status: 200,
      body: {
        configured: true,
        connected: true,
        mode: 'hybrid-firebase-mongodb',
        latencyMs: Date.now() - started,
      },
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        configured: true,
        connected: false,
        mode: 'firebase-fallback',
        error: err instanceof Error ? err.message : 'MongoDB ping failed',
      },
    };
  }
}

export async function runMongoSync(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isMongoConfigured()) {
    return { status: 200, body: { configured: false, ok: false, skipped: true } };
  }

  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  }

  const scope = await resolveMongoCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }

  let db: Db | null = null;
  try {
    db = await getMongoDb();
  } catch (err) {
    return {
      status: 503,
      body: {
        configured: true,
        connected: false,
        ok: false,
        error: err instanceof Error ? err.message : 'MongoDB connection failed',
      },
    };
  }
  if (!db) {
    return {
      status: 503,
      body: {
        configured: true,
        connected: false,
        ok: false,
        error: getLastMongoConnectError() || 'MongoDB connection unavailable',
      },
    };
  }

  const ordersCol: Collection<Document> = db.collection('drpos_orders');
  const stockLogsCol: Collection<Document> = db.collection('drpos_stock_logs');
  const tombstonesCol: Collection<Document> = db.collection('drpos_tombstones');
  const orderTombstones = g.__drposMongo!.deletedOrderTombstones!;
  const stockLogTombstones = g.__drposMongo!.deletedStockLogTombstones!;

  const nowIso = new Date().toISOString();
  const deleteWorkspaceAll = payload.deleteWorkspaceAll === true;
  const accountEmails = Array.from(
    new Set(
      (Array.isArray(payload.accountEmails) ? (payload.accountEmails as unknown[]) : [])
        .map((v) => String(v || '').trim().toLowerCase())
        .filter((e) => e.includes('@'))
    )
  );
  if (user.email && !accountEmails.includes(user.email)) {
    accountEmails.push(user.email);
  }

  const upsertOrders = Array.isArray(payload.upsertOrders)
    ? (payload.upsertOrders as Partial<Order>[])
    : [];
  const deleteOrderIds = Array.from(
    new Set(
      (Array.isArray(payload.deleteOrderIds) ? (payload.deleteOrderIds as unknown[]) : [])
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim().slice(0, 160))
        .filter(Boolean)
    )
  ).slice(0, 2000);
  const upsertStockLogs = Array.isArray(payload.upsertStockLogs)
    ? (payload.upsertStockLogs as Partial<StockLogEntry>[])
    : [];
  const deleteStockLogIds = Array.from(
    new Set(
      (Array.isArray(payload.deleteStockLogIds) ? (payload.deleteStockLogIds as unknown[]) : [])
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim().slice(0, 160))
        .filter(Boolean)
    )
  ).slice(0, 2000);
  const rawCutoffIso = typeof payload.deleteStockLogsBeforeIso === 'string'
    ? payload.deleteStockLogsBeforeIso.trim()
    : '';
  const parsedCutoffMs = rawCutoffIso ? Date.parse(rawCutoffIso) : NaN;
  const deleteStockLogsBeforeIso =
    rawCutoffIso && Number.isFinite(parsedCutoffMs) && parsedCutoffMs <= Date.now() + 60_000
      ? new Date(parsedCutoffMs).toISOString()
      : '';

  const rawDeleteOrderScope =
    payload.deleteOrderScope &&
    typeof payload.deleteOrderScope === 'object' &&
    !Array.isArray(payload.deleteOrderScope)
      ? (payload.deleteOrderScope as Record<string, unknown>)
      : null;
  const scopeOperatorEmail =
    rawDeleteOrderScope && typeof rawDeleteOrderScope.operatorEmail === 'string'
      ? rawDeleteOrderScope.operatorEmail.trim().toLowerCase().slice(0, 200)
      : '';
  const scopeStaffName =
    rawDeleteOrderScope && typeof rawDeleteOrderScope.staffName === 'string'
      ? rawDeleteOrderScope.staffName.trim().toLowerCase().slice(0, 160)
      : '';
  const scopeIsMaster =
    Boolean(rawDeleteOrderScope && rawDeleteOrderScope.isMasterAdmin === true) &&
    Boolean(user.email) &&
    (!scopeOperatorEmail || scopeOperatorEmail === user.email);
  const hasValidDeleteOrderScope = Boolean(scopeOperatorEmail || scopeStaffName || scopeIsMaster);

  let syncedOrders = 0;
  let deletedOrders = 0;
  let syncedStockLogs = 0;
  let deletedStockLogs = 0;
  let workspacePurged = false;

  if (deleteWorkspaceAll) {
    const emailFilter =
      accountEmails.length > 0
        ? {
            ownerUid: user.uid,
            $or: [
              { createdByEmail: { $in: accountEmails } },
              { operatorEmail: { $in: accountEmails } },
            ],
          }
        : null;

    const settingsCol = db.collection('drpos_workspace_settings');
    const [ordRes, stkRes] = await Promise.all([
      ordersCol.deleteMany({ ownerUid: user.uid }),
      stockLogsCol.deleteMany({ ownerUid: user.uid }),
      settingsCol.deleteMany({ ownerUid: user.uid }).catch(() => ({ deletedCount: 0 })),
    ]);
    deletedOrders += ordRes.deletedCount || 0;
    deletedStockLogs += stkRes.deletedCount || 0;

    if (emailFilter) {
      const [ordExtra, stkExtra] = await Promise.all([
        ordersCol.deleteMany(emailFilter),
        stockLogsCol.deleteMany({ ownerUid: user.uid, operatorEmail: { $in: accountEmails } }),
      ]);
      deletedOrders += ordExtra.deletedCount || 0;
      deletedStockLogs += stkExtra.deletedCount || 0;
    }

    await tombstonesCol.deleteMany({ ownerUid: user.uid, kind: { $in: ['order', 'stock_log'] } });
    await recordPersistentTombstones(db, user.uid, 'workspace', [user.uid], nowIso);
    workspacePurged = true;
  }

  // Always apply deletions BEFORE upserts and record persistent + in-memory tombstones
  // so concurrent backfill or multi-Lambda Vercel invocations cannot resurrect deleted reports
  if (deleteOrderIds.length > 0) {
    recordTombstones(orderTombstones, user.uid, deleteOrderIds);
    await recordPersistentTombstones(db, user.uid, 'order', deleteOrderIds, nowIso);
    for (let i = 0; i < deleteOrderIds.length; i += 1000) {
      const chunk = deleteOrderIds.slice(i, i + 1000);
      const res = await ordersCol.deleteMany({
        ownerUid: user.uid,
        id: { $in: chunk },
      });
      deletedOrders += res.deletedCount || 0;
    }
  }

  // Scoped bulk delete ("Delete All Reports" without active filters) removes any unloaded
  // or orphaned MongoDB orders belonging strictly to this ownerUid + operator/sale scope.
  if (hasValidDeleteOrderScope && !deleteWorkspaceAll) {
    const scopeFilter: Record<string, unknown> = { ownerUid: user.uid };
    if (scopeOperatorEmail) {
      if (scopeIsMaster) {
        scopeFilter.$or = [
          { operatorEmail: scopeOperatorEmail },
          {
            operatorEmail: { $in: ['', null] },
            createdByEmail: { $in: [scopeOperatorEmail, '', null] },
          },
          {
            operatorEmail: { $exists: false },
            createdByEmail: { $in: [scopeOperatorEmail, '', null] },
          },
        ];
      } else {
        scopeFilter.$or = [
          { operatorEmail: scopeOperatorEmail },
          {
            operatorEmail: { $in: ['', null] },
            createdByEmail: scopeOperatorEmail,
          },
          {
            operatorEmail: { $exists: false },
            createdByEmail: scopeOperatorEmail,
          },
        ];
      }
    }
    if (scopeStaffName) {
      scopeFilter.staffNameLower = scopeStaffName;
    }

    const scopedDocs = await ordersCol
      .find(scopeFilter, { projection: { id: 1 } })
      .limit(5000)
      .toArray()
      .catch(() => []);
    const scopedIds = scopedDocs.map((d) => String(d.id || '').trim()).filter(Boolean);
    if (scopedIds.length > 0) {
      recordTombstones(orderTombstones, user.uid, scopedIds);
      await recordPersistentTombstones(db, user.uid, 'order', scopedIds, nowIso);
    }
    const scopeRes = await ordersCol.deleteMany(scopeFilter);
    deletedOrders += scopeRes.deletedCount || 0;
  }

  // Note: MongoDB serves as the permanent multi-year cold/historical archive while Firestore
  // streams a bounded live window (e.g., 40 orders). Therefore, we NEVER purge MongoDB records
  // just because they are absent from Firestore's recent window; explicit deleteOrderIds,
  // deleteOrderScope, deleteStockLogIds, deleteStockLogsBeforeIso, and deleteWorkspaceAll
  // handle deletions authoritatively with persistent tombstones.

  if (deleteStockLogIds.length > 0) {
    recordTombstones(stockLogTombstones, user.uid, deleteStockLogIds);
    await recordPersistentTombstones(db, user.uid, 'stock_log', deleteStockLogIds, nowIso);
    for (let i = 0; i < deleteStockLogIds.length; i += 1000) {
      const chunk = deleteStockLogIds.slice(i, i + 1000);
      const res = await stockLogsCol.deleteMany({
        ownerUid: user.uid,
        id: { $in: chunk },
      });
      deletedStockLogs += res.deletedCount || 0;
    }
  }

  if (deleteStockLogsBeforeIso && !deleteWorkspaceAll) {
    const expiredDocs = await stockLogsCol
      .find(
        {
          ownerUid: user.uid,
          createdAt: { $lt: deleteStockLogsBeforeIso },
        },
        { projection: { id: 1 } }
      )
      .limit(2000)
      .toArray()
      .catch(() => []);
    const expiredIds = expiredDocs.map((d) => String(d.id || '').trim()).filter(Boolean);
    if (expiredIds.length > 0) {
      recordTombstones(stockLogTombstones, user.uid, expiredIds);
      await recordPersistentTombstones(db, user.uid, 'stock_log', expiredIds, nowIso);
    }
    const cutoffRes = await stockLogsCol.deleteMany({
      ownerUid: user.uid,
      createdAt: { $lt: deleteStockLogsBeforeIso },
    });
    deletedStockLogs += cutoffRes.deletedCount || 0;
  }

  if (upsertOrders.length > 0 && !deleteWorkspaceAll) {
    const sanitized = upsertOrders
      .slice(0, 500)
      .map((o) => sanitizeOrderForMongo(user.uid, o, nowIso))
      .filter((d): d is Document => Boolean(d))
      .filter((d) => !isTombstoned(orderTombstones, user.uid, String(d.id)));

    if (sanitized.length > 0) {
      const candidateIds = sanitized.map((d) => String(d.id));
      const persistentTombstoned = await getPersistentTombstonedSubset(
        db,
        user.uid,
        'order',
        candidateIds
      );
      const ops = sanitized
        .filter((d) => !persistentTombstoned.has(String(d.id)))
        .map((doc) => ({
          updateOne: {
            filter: { ownerUid: user.uid, id: doc.id },
            update: { $set: doc },
            upsert: true,
          },
        }));
      if (ops.length > 0) {
        await ordersCol.bulkWrite(ops, { ordered: false });
        syncedOrders = ops.length;
      }
    }
  }

  if (upsertStockLogs.length > 0 && !deleteWorkspaceAll) {
    const sanitized = upsertStockLogs
      .slice(0, 500)
      .map((l) => sanitizeStockLogForMongo(user.uid, l, nowIso, user.email))
      .filter((d): d is Document => Boolean(d))
      .filter((d) => !isTombstoned(stockLogTombstones, user.uid, String(d.id)))
      .filter(
        (d) =>
          !deleteStockLogsBeforeIso ||
          !d.createdAt ||
          String(d.createdAt) >= deleteStockLogsBeforeIso
      );

    if (sanitized.length > 0) {
      const candidateIds = sanitized.map((d) => String(d.id));
      const persistentTombstoned = await getPersistentTombstonedSubset(
        db,
        user.uid,
        'stock_log',
        candidateIds
      );
      const ops = sanitized
        .filter((d) => !persistentTombstoned.has(String(d.id)))
        .map((doc) => ({
          updateOne: {
            filter: { ownerUid: user.uid, id: doc.id },
            update: { $set: doc },
            upsert: true,
          },
        }));
      if (ops.length > 0) {
        await stockLogsCol.bulkWrite(ops, { ordered: false });
        syncedStockLogs = ops.length;
      }
    }
  }

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      serverNow: nowIso,
      syncedOrders,
      deletedOrders,
      syncedStockLogs,
      deletedStockLogs,
      workspacePurged,
    },
  };
}

export async function runMongoChanges(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isMongoConfigured()) {
    return { status: 200, body: { configured: false, ok: false } };
  }

  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  }

  const scope = await resolveMongoCallerScope(user);
  if (scope.forbidden || !scope.targetUid) {
    return { status: 403, body: { error: 'Warehouse manager access is disabled' } };
  }

  const db = await getMongoDb();
  if (!db) {
    return {
      status: 503,
      body: {
        configured: true,
        connected: false,
        ok: false,
        error: getLastMongoConnectError() || 'MongoDB connection unavailable',
      },
    };
  }

  const targetUid = scope.targetUid;
  const serverNow = new Date().toISOString();
  const since = String(payload.since || '').trim();

  const [deletedOrderIds, deletedStockLogIds, wsTombstones] = await Promise.all([
    listPersistentTombstones(db, targetUid, 'order', since),
    scope.isWarehouse ? Promise.resolve([]) : listPersistentTombstones(db, targetUid, 'stock_log', since),
    since ? listPersistentTombstones(db, targetUid, 'workspace', since) : Promise.resolve([]),
  ]);

  if (!since) {
    return {
      status: 200,
      body: {
        configured: true,
        ok: true,
        serverNow,
        deletedOrderIds,
        deletedStockLogIds,
        recentOrders: [],
        recentStockLogs: [],
        workspaceDeleted: false,
      },
    };
  }

  const orderFilter: Record<string, unknown> = {
    ownerUid: targetUid,
    syncedAt: { $gt: since },
    ...(scope.isWarehouse
      ? buildOperatorMongoFilter(scope.forcedOperatorEmail, scope.masterEmail)
      : {}),
  };

  const [orderDocs, stockLogDocs] = await Promise.all([
    db
      .collection('drpos_orders')
      .find(orderFilter)
      .sort({ createdAt: -1 })
      .limit(60)
      .toArray()
      .catch(() => []),
    scope.isWarehouse
      ? Promise.resolve([])
      : db
          .collection('drpos_stock_logs')
          .find({ ownerUid: targetUid, syncedAt: { $gt: since } })
          .sort({ createdAt: -1 })
          .limit(40)
          .toArray()
          .catch(() => []),
  ]);

  const delOrderSet = new Set(deletedOrderIds);
  const delStockSet = new Set(deletedStockLogIds);

  const recentOrders = orderDocs
    .map((d) => stripMongoDoc<Order>(d))
    .filter((o) => o?.id && !delOrderSet.has(o.id))
    .map((o) => (scope.isWarehouse ? stripPricesFromOrder(o) : o));
  const recentStockLogs = scope.isWarehouse
    ? []
    : stockLogDocs
        .map((d) => stripMongoDoc<StockLogEntry>(d))
        .filter((l) => l?.id && !delStockSet.has(l.id));

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      serverNow,
      deletedOrderIds,
      deletedStockLogIds,
      recentOrders,
      recentStockLogs,
      workspaceDeleted: wsTombstones.includes(targetUid),
    },
  };
}

export async function runMongoQueryOrders(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isMongoConfigured()) {
    return { status: 200, body: { configured: false, ok: false, orders: [], hasMore: false } };
  }

  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  }

  const scope = await resolveMongoCallerScope(user);
  if (scope.forbidden || !scope.targetUid) {
    return { status: 403, body: { error: 'Warehouse manager access is disabled' } };
  }

  const db = await getMongoDb();
  if (!db) {
    return {
      status: 503,
      body: {
        configured: true,
        connected: false,
        ok: false,
        orders: [],
        hasMore: false,
        error: getLastMongoConnectError() || 'MongoDB connection unavailable',
      },
    };
  }

  const targetUid = scope.targetUid;
  const operatorEmail = scope.isWarehouse
    ? scope.forcedOperatorEmail
    : String(payload.operatorEmail || '').trim().toLowerCase();
  const staffName = String(payload.staffName || '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const paymentStatus =
    payload.paymentStatus === 'paid' || payload.paymentStatus === 'unpaid'
      ? payload.paymentStatus
      : '';
  const searchText = String(payload.search || '').trim();
  const datePrefix = String(payload.datePrefix || '').trim().slice(0, 16);
  const dateFrom = String(payload.dateFrom || '').trim().slice(0, 16);
  const dateTo = String(payload.dateTo || '').trim().slice(0, 16);
  const unpaidOnly = payload.unpaidOnly === true;
  const cursorCreatedAt = String(payload.cursorCreatedAt || '').trim();
  const excludeIds = Array.isArray(payload.excludeIds)
    ? (payload.excludeIds as unknown[]).map((x) => String(x || '')).filter(Boolean).slice(0, 300)
    : [];
  const hasBoundedQuery = Boolean(datePrefix || dateFrom || dateTo || unpaidOnly || staffName);
  const maxLimit = hasBoundedQuery ? 1000 : 200;
  const limitNum = Math.min(maxLimit, Math.max(10, Math.floor(Number(payload.limit) || 60)));

  const localTombstones = listActiveTombstonesForUid(
    g.__drposMongo!.deletedOrderTombstones!,
    targetUid
  );
  const persistentTombstones = await listPersistentTombstones(db, targetUid, 'order');
  const combinedExcludeIds = Array.from(
    new Set([...excludeIds, ...localTombstones, ...persistentTombstones])
  );

  const andClauses: Record<string, unknown>[] = [{ ownerUid: targetUid }];
  if (operatorEmail) {
    andClauses.push(buildOperatorMongoFilter(operatorEmail, scope.masterEmail));
  }
  if (staffName) {
    const staffTokens = staffName.split(' ').filter(Boolean).map(escapeRegex);
    const staffRegex =
      staffTokens.length > 0 ? new RegExp(`^\\s*${staffTokens.join('\\s+')}\\s*$`, 'i') : null;
    if (staffTokens.length > 1 && staffRegex) {
      andClauses.push({
        $or: [{ staffNameLower: staffName }, { staffName: staffRegex }],
      });
    } else {
      andClauses.push({ staffNameLower: staffName });
    }
  }
  if (paymentStatus) {
    andClauses.push({ paymentStatus });
  } else if (unpaidOnly) {
    andClauses.push({
      $or: [
        { paymentStatus: 'unpaid' },
        { dueDate: { $nin: ['', null], $exists: true } },
      ],
    });
  }
  if (datePrefix) {
    andClauses.push({ date: { $regex: `^${escapeRegex(datePrefix)}` } });
  }
  if (dateFrom && dateTo) {
    andClauses.push({ date: { $gte: dateFrom, $lte: dateTo } });
  } else if (dateFrom) {
    andClauses.push({ date: { $gte: dateFrom } });
  } else if (dateTo) {
    andClauses.push({ date: { $lte: dateTo } });
  }
  if (cursorCreatedAt) {
    andClauses.push({ createdAt: { $lt: cursorCreatedAt } });
  }
  if (combinedExcludeIds.length > 0) {
    andClauses.push({ id: { $nin: combinedExcludeIds } });
  }
  if (searchText) {
    const rx = new RegExp(escapeRegex(searchText.slice(0, 80)), 'i');
    andClauses.push({
      $or: [{ orderNumber: rx }, { customerName: rx }, { customerPhone: rx }],
    });
  }

  const filter: Record<string, unknown> =
    andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

  const started = Date.now();
  const docs = await db
    .collection('drpos_orders')
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(limitNum + 1)
    .toArray();

  const hasMore = docs.length > limitNum;
  const pageDocs = hasMore ? docs.slice(0, limitNum) : docs;
  const rawOrders = pageDocs.map((d) => stripMongoDoc<Order>(d));
  const orders = scope.isWarehouse ? rawOrders.map(stripPricesFromOrder) : rawOrders;
  const nextCursor = orders.length > 0 ? orders[orders.length - 1].createdAt : '';

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      orders,
      hasMore,
      nextCursor,
      queryMs: Date.now() - started,
    },
  };
}

export async function runMongoQueryStockLogs(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isMongoConfigured()) {
    return { status: 200, body: { configured: false, ok: false, stockLogs: [], hasMore: false } };
  }

  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  }

  const scope = await resolveMongoCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }

  const db = await getMongoDb();
  if (!db) {
    return {
      status: 503,
      body: {
        configured: true,
        connected: false,
        ok: false,
        stockLogs: [],
        hasMore: false,
        error: getLastMongoConnectError() || 'MongoDB connection unavailable',
      },
    };
  }

  const operatorEmail = String(payload.operatorEmail || '').trim().toLowerCase();
  const cursorCreatedAt = String(payload.cursorCreatedAt || '').trim();
  const excludeIds = Array.isArray(payload.excludeIds)
    ? (payload.excludeIds as unknown[]).map((x) => String(x || '')).filter(Boolean).slice(0, 300)
    : [];
  const limitNum = Math.min(200, Math.max(10, Math.floor(Number(payload.limit) || 40)));

  const localTombstones = listActiveTombstonesForUid(
    g.__drposMongo!.deletedStockLogTombstones!,
    user.uid
  );
  const persistentTombstones = await listPersistentTombstones(db, user.uid, 'stock_log');
  const combinedExcludeIds = Array.from(
    new Set([...excludeIds, ...localTombstones, ...persistentTombstones])
  );

  const filter: Record<string, unknown> = { ownerUid: user.uid };
  if (operatorEmail) {
    filter.operatorEmail = operatorEmail;
  }
  if (cursorCreatedAt) {
    filter.createdAt = { $lt: cursorCreatedAt };
  }
  if (combinedExcludeIds.length > 0) {
    filter.id = { $nin: combinedExcludeIds };
  }

  const started = Date.now();
  const docs = await db
    .collection('drpos_stock_logs')
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(limitNum + 1)
    .toArray();

  const hasMore = docs.length > limitNum;
  const pageDocs = hasMore ? docs.slice(0, limitNum) : docs;
  const stockLogs = pageDocs.map((d) => stripMongoDoc<StockLogEntry>(d));
  const nextCursor = stockLogs.length > 0 ? stockLogs[stockLogs.length - 1].createdAt : '';

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      stockLogs,
      hasMore,
      nextCursor,
      queryMs: Date.now() - started,
    },
  };
}

export async function runMongoAnalytics(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isMongoConfigured()) {
    return { status: 200, body: { configured: false, ok: false } };
  }

  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  }

  const scope = await resolveMongoCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }

  const db = await getMongoDb();
  if (!db) {
    return {
      status: 503,
      body: {
        configured: true,
        connected: false,
        ok: false,
        error: getLastMongoConnectError() || 'MongoDB connection unavailable',
      },
    };
  }

  const operatorEmail = String(payload.operatorEmail || '').trim().toLowerCase();
  const staffName = String(payload.staffName || '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const rawToday = String(payload.todayDate || '').trim().slice(0, 10);
  const todayDate = /^\d{4}-\d{2}-\d{2}$/.test(rawToday)
    ? rawToday
    : new Date().toISOString().slice(0, 10);
  const rawYear = String(payload.year || '').trim().slice(0, 4);
  const targetYear = /^\d{4}$/.test(rawYear) ? rawYear : todayDate.slice(0, 4);
  const rawYearMonth = String(payload.yearMonth || '').trim().slice(0, 7);
  const targetYearMonth = /^\d{4}-\d{2}$/.test(rawYearMonth)
    ? rawYearMonth
    : todayDate.slice(0, 7);
  const rawChartSince = String(payload.chartSinceDate || '').trim().slice(0, 10);
  const chartSinceDate = /^\d{4}-\d{2}-\d{2}$/.test(rawChartSince)
    ? rawChartSince
    : new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const periodPrefix = String(payload.periodPrefix || '').trim().slice(0, 10);

  const localTombstones = listActiveTombstonesForUid(
    g.__drposMongo!.deletedOrderTombstones!,
    user.uid
  );
  const persistentTombstones = await listPersistentTombstones(db, user.uid, 'order');
  const combinedExcludeIds = Array.from(new Set([...localTombstones, ...persistentTombstones]));

  const baseClauses: Record<string, unknown>[] = [{ ownerUid: user.uid }];
  if (operatorEmail) {
    baseClauses.push(buildOperatorMongoFilter(operatorEmail, scope.masterEmail));
  }
  if (staffName) {
    const staffTokens = staffName.split(' ').filter(Boolean).map(escapeRegex);
    const staffRegex =
      staffTokens.length > 0 ? new RegExp(`^\\s*${staffTokens.join('\\s+')}\\s*$`, 'i') : null;
    if (staffTokens.length > 1 && staffRegex) {
      baseClauses.push({
        $or: [{ staffNameLower: staffName }, { staffName: staffRegex }],
      });
    } else {
      baseClauses.push({ staffNameLower: staffName });
    }
  }
  if (combinedExcludeIds.length > 0) {
    baseClauses.push({ id: { $nin: combinedExcludeIds } });
  }
  const baseMatch: Record<string, unknown> =
    baseClauses.length === 1 ? baseClauses[0] : { $and: baseClauses };

  const summaryFilterClauses: Record<string, unknown>[] = periodPrefix
    ? [{ date: { $regex: `^${escapeRegex(periodPrefix)}` } }]
    : [];

  const summaryStagePrefix =
    summaryFilterClauses.length > 0 ? [{ $match: summaryFilterClauses[0] }] : [];

  const yearPrefixRx = new RegExp(`^${escapeRegex(targetYear)}-`);
  const monthPrefixRx = new RegExp(`^${escapeRegex(targetYearMonth)}`);

  const started = Date.now();
  const agg = await db
    .collection('drpos_orders')
    .aggregate([
      { $match: baseMatch },
      {
        $addFields: {
          orderUnits: {
            $sum: {
              $map: {
                input: { $ifNull: ['$items', []] },
                as: 'it',
                in: { $ifNull: ['$$it.quantity', 0] },
              },
            },
          },
          orderYear: { $substrCP: [{ $ifNull: ['$date', ''] }, 0, 4] },
          orderMonthNum: { $substrCP: [{ $ifNull: ['$date', ''] }, 5, 2] },
        },
      },
      {
        $facet: {
          availableYears: [
            { $match: { orderYear: { $regex: '^\\d{4}$' } } },
            { $group: { _id: '$orderYear' } },
            { $sort: { _id: -1 } },
          ],
          totals: [
            ...summaryStagePrefix,
            {
              $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                totalRevenue: { $sum: { $ifNull: ['$totalAmount', 0] } },
                totalCost: { $sum: { $ifNull: ['$totalCost', 0] } },
                paidCount: {
                  $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, 1, 0] },
                },
                unpaidCount: {
                  $sum: { $cond: [{ $eq: ['$paymentStatus', 'unpaid'] }, 1, 0] },
                },
                paidAmount: {
                  $sum: {
                    $cond: [
                      { $eq: ['$paymentStatus', 'paid'] },
                      { $ifNull: ['$totalAmount', 0] },
                      0,
                    ],
                  },
                },
                unpaidAmount: {
                  $sum: {
                    $cond: [
                      { $eq: ['$paymentStatus', 'unpaid'] },
                      { $ifNull: ['$totalAmount', 0] },
                      0,
                    ],
                  },
                },
              },
            },
          ],
          todaySummary: [
            { $match: { date: todayDate } },
            {
              $group: {
                _id: null,
                count: { $sum: 1 },
                revenue: { $sum: { $ifNull: ['$totalAmount', 0] } },
                cost: { $sum: { $ifNull: ['$totalCost', 0] } },
                itemsSold: { $sum: '$orderUnits' },
              },
            },
          ],
          monthlySummary: [
            { $match: { date: monthPrefixRx } },
            {
              $group: {
                _id: null,
                count: { $sum: 1 },
                revenue: { $sum: { $ifNull: ['$totalAmount', 0] } },
                cost: { $sum: { $ifNull: ['$totalCost', 0] } },
                itemsSold: { $sum: '$orderUnits' },
              },
            },
          ],
          yearlySummary: [
            { $match: { date: yearPrefixRx } },
            {
              $group: {
                _id: null,
                count: { $sum: 1 },
                revenue: { $sum: { $ifNull: ['$totalAmount', 0] } },
                cost: { $sum: { $ifNull: ['$totalCost', 0] } },
                itemsSold: { $sum: '$orderUnits' },
              },
            },
          ],
          dailySeries: [
            { $match: { date: { $gte: chartSinceDate } } },
            {
              $group: {
                _id: '$date',
                total: { $sum: { $ifNull: ['$totalAmount', 0] } },
                count: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
          ],
          staffMonthlySeries: [
            { $match: { date: yearPrefixRx } },
            {
              $group: {
                _id: {
                  staffKey: {
                    $cond: [
                      { $gt: [{ $strLenCP: { $ifNull: ['$staffNameLower', ''] } }, 0] },
                      '$staffNameLower',
                      'unknown',
                    ],
                  },
                  monthNum: '$orderMonthNum',
                },
                staffName: { $first: '$staffName' },
                units: { $sum: '$orderUnits' },
                orders: { $sum: 1 },
                revenue: { $sum: { $ifNull: ['$totalAmount', 0] } },
              },
            },
          ],
          topStaff: [
            ...summaryStagePrefix,
            {
              $group: {
                _id: {
                  $cond: [
                    { $gt: [{ $strLenCP: { $ifNull: ['$staffNameLower', ''] } }, 0] },
                    '$staffNameLower',
                    'unknown',
                  ],
                },
                name: { $first: '$staffName' },
                orders: { $sum: 1 },
                revenue: { $sum: { $ifNull: ['$totalAmount', 0] } },
                cost: { $sum: { $ifNull: ['$totalCost', 0] } },
              },
            },
            { $sort: { revenue: -1 } },
            { $limit: 20 },
          ],
          topProducts: [
            ...summaryStagePrefix,
            { $unwind: '$items' },
            {
              $group: {
                _id: '$items.productName',
                quantity: { $sum: { $ifNull: ['$items.quantity', 0] } },
                revenue: {
                  $sum: {
                    $multiply: [
                      { $ifNull: ['$items.quantity', 0] },
                      { $ifNull: ['$items.unitPrice', 0] },
                    ],
                  },
                },
              },
            },
            { $sort: { quantity: -1 } },
            { $limit: 20 },
          ],
        },
      },
    ])
    .toArray();

  const facetRes = agg[0] || {};
  const rawTotals = facetRes.totals?.[0] || {
    totalOrders: 0,
    totalRevenue: 0,
    totalCost: 0,
    paidCount: 0,
    unpaidCount: 0,
    paidAmount: 0,
    unpaidAmount: 0,
  };
  const mapPeriodBucket = (row: Record<string, unknown> | undefined) => {
    const rev = Number(row?.revenue || 0);
    const cost = Number(row?.cost || 0);
    return {
      count: Number(row?.count || 0),
      revenue: rev,
      profit: rev - cost,
      itemsSold: Number(row?.itemsSold || 0),
    };
  };

  const availableYears = (facetRes.availableYears || [])
    .map((y: { _id?: string }) => String(y?._id || '').trim())
    .filter((y: string) => /^\d{4}$/.test(y));

  const dailySeries = (facetRes.dailySeries || []).map(
    (d: { _id?: string; total?: number; count?: number }) => ({
      date: String(d._id || ''),
      total: Number(d.total || 0),
      count: Number(d.count || 0),
    })
  );

  const staffMonthlySeries = (facetRes.staffMonthlySeries || []).map(
    (s: {
      _id?: { staffKey?: string; monthNum?: string };
      staffName?: string;
      units?: number;
      orders?: number;
      revenue?: number;
    }) => ({
      staffKey: String(s._id?.staffKey || 'unknown'),
      staffName: String(s.staffName || '-'),
      monthIdx: Math.max(0, Math.min(11, Number(s._id?.monthNum || '1') - 1)),
      units: Number(s.units || 0),
      orders: Number(s.orders || 0),
      revenue: Number(s.revenue || 0),
    })
  );

  const topStaff = (facetRes.topStaff || []).map(
    (s: { _id?: string; name?: string; orders?: number; revenue?: number; cost?: number }) => {
      const rev = Number(s.revenue || 0);
      const cost = Number(s.cost || 0);
      return {
        name: String(s.name || s._id || '-'),
        orders: Number(s.orders || 0),
        revenue: rev,
        profit: rev - cost,
      };
    }
  );

  const topProducts = (facetRes.topProducts || []).map(
    (p: { _id?: string; quantity?: number; revenue?: number }) => ({
      name: String(p._id || ''),
      quantity: Number(p.quantity || 0),
      revenue: Number(p.revenue || 0),
    })
  );

  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      availableYears,
      summary: {
        totalOrders: Number(rawTotals.totalOrders || 0),
        totalRevenue: Number(rawTotals.totalRevenue || 0),
        totalCost: Number(rawTotals.totalCost || 0),
        netProfit: Number(rawTotals.totalRevenue || 0) - Number(rawTotals.totalCost || 0),
        paidCount: Number(rawTotals.paidCount || 0),
        unpaidCount: Number(rawTotals.unpaidCount || 0),
        paidAmount: Number(rawTotals.paidAmount || 0),
        unpaidAmount: Number(rawTotals.unpaidAmount || 0),
      },
      todaySummary: mapPeriodBucket(facetRes.todaySummary?.[0]),
      monthlySummary: mapPeriodBucket(facetRes.monthlySummary?.[0]),
      yearlySummary: mapPeriodBucket(facetRes.yearlySummary?.[0]),
      dailySeries,
      staffMonthlySeries,
      topStaff,
      topProducts,
      queryMs: Date.now() - started,
    },
  };
}

function normalizeCurrencyCode(raw: unknown, fallback: CurrencyCode = 'en'): CurrencyCode {
  return raw === 'en' || raw === 'kh' || raw === 'kr' ? raw : fallback;
}

function normalizeLanguageCode(raw: unknown, fallback: LanguageCode = 'kh'): LanguageCode {
  return raw === 'en' || raw === 'kh' || raw === 'kr' ? raw : fallback;
}

export function sanitizeWorkspaceLicenseForPartition(
  raw: unknown
): WorkspaceLicense | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const expireAt = String(obj.expireAt || '').trim().slice(0, 64);
  const trialStartedAt = String(obj.trialStartedAt || '').trim().slice(0, 64);
  if (!expireAt && !trialStartedAt) return undefined;
  return {
    trialStartedAt: trialStartedAt || expireAt,
    expireAt: expireAt || trialStartedAt,
    planType: obj.planType === 'paid' ? 'paid' : 'trial',
    telegramUrl: String(obj.telegramUrl || 'https://t.me/houtdara').trim().slice(0, 500),
    developerUpdatedAt: String(obj.developerUpdatedAt || '').trim().slice(0, 64),
  };
}

export function sanitizeWorkspaceSettingsForPartition(
  raw: unknown,
  ownerEmail = '',
  fallbackDisplayName = ''
): WorkspaceSettings {
  const cleanEmail = normalizeEmail(ownerEmail);
  const src =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const adminCurrencies: Record<string, CurrencyCode> = {};
  if (src.adminCurrencies && typeof src.adminCurrencies === 'object' && !Array.isArray(src.adminCurrencies)) {
    for (const [k, v] of Object.entries(src.adminCurrencies as Record<string, unknown>)) {
      const em = normalizeEmail(k);
      if (em && (v === 'en' || v === 'kh' || v === 'kr')) {
        adminCurrencies[em] = v;
      }
    }
  }

  const adminInvoiceLanguages: Record<string, LanguageCode> = {};
  if (
    src.adminInvoiceLanguages &&
    typeof src.adminInvoiceLanguages === 'object' &&
    !Array.isArray(src.adminInvoiceLanguages)
  ) {
    for (const [k, v] of Object.entries(src.adminInvoiceLanguages as Record<string, unknown>)) {
      const em = normalizeEmail(k);
      if (em && (v === 'en' || v === 'kh' || v === 'kr')) {
        adminInvoiceLanguages[em] = v;
      }
    }
  }

  const cleanAccessRules: UserAccessRule[] = [];
  const whMap = new Map<string, WarehouseManagerProfile>();

  if (Array.isArray(src.warehouseProfiles)) {
    for (const item of src.warehouseProfiles as Array<Partial<WarehouseManagerProfile>>) {
      if (!item || typeof item !== 'object') continue;
      const wpUid = String(item.uid || '').trim().slice(0, 128);
      const wpEmail = normalizeEmail(item.email);
      if (!wpUid || !wpEmail) continue;
      whMap.set(wpUid, {
        id: String(item.id || `wh-${wpUid}`).slice(0, 128),
        uid: wpUid,
        name: String(item.name || wpEmail.split('@')[0] || 'Warehouse').trim().slice(0, 200),
        email: wpEmail,
        assignedAdminEmail: normalizeEmail(item.assignedAdminEmail || cleanEmail) || cleanEmail,
        active: item.active !== false,
        createdAt: String(item.createdAt || '').slice(0, 64),
        ...(item.updatedAt ? { updatedAt: String(item.updatedAt).slice(0, 64) } : {}),
      });
    }
  }

  let extractedInvoiceLang = src.invoiceLanguage;
  if (Array.isArray(src.accessRules)) {
    for (const rawRule of src.accessRules) {
      if (!rawRule || typeof rawRule !== 'object') continue;
      const obj = rawRule as Record<string, unknown>;
      if (obj.__whProfile === true) {
        const wpUid = String(obj.uid || '').trim().slice(0, 128);
        const wpEmail = normalizeEmail(obj.email);
        if (!wpUid || !wpEmail) continue;
        whMap.set(wpUid, {
          id: String(obj.id || `wh-${wpUid}`).slice(0, 128),
          uid: wpUid,
          name: String(obj.name || wpEmail.split('@')[0] || 'Warehouse').trim().slice(0, 200),
          email: wpEmail,
          assignedAdminEmail: normalizeEmail(obj.assignedAdminEmail || cleanEmail) || cleanEmail,
          active: obj.active !== false,
          createdAt: String(obj.createdAt || '').slice(0, 64),
          ...(obj.updatedAt ? { updatedAt: String(obj.updatedAt).slice(0, 64) } : {}),
        });
        continue;
      }
      if (obj.__invoicePrefs === true) {
        if (obj.invoiceLanguage !== undefined) extractedInvoiceLang = obj.invoiceLanguage;
        continue;
      }
      if (obj.__adminCurrencies === true) {
        if (obj.currencies && typeof obj.currencies === 'object') {
          for (const [k, v] of Object.entries(obj.currencies as Record<string, unknown>)) {
            const em = normalizeEmail(k);
            if (em && (v === 'en' || v === 'kh' || v === 'kr') && !adminCurrencies[em]) {
              adminCurrencies[em] = v;
            }
          }
        }
        continue;
      }
      if (obj.__adminInvoiceLanguages === true) {
        if (obj.languages && typeof obj.languages === 'object') {
          for (const [k, v] of Object.entries(obj.languages as Record<string, unknown>)) {
            const em = normalizeEmail(k);
            if (em && (v === 'en' || v === 'kh' || v === 'kr') && !adminInvoiceLanguages[em]) {
              adminInvoiceLanguages[em] = v;
            }
          }
        }
        continue;
      }
      if (obj.__problemSyncPrefs === true) {
        continue;
      }
      const ruleEmail = String(obj.email || '').trim().toLowerCase().slice(0, 200);
      if (!ruleEmail) continue;
      const blockedPages = Array.isArray(obj.blockedPages)
        ? Array.from(
            new Set(
              obj.blockedPages
                .map((p) => String(p || '').trim())
                .filter(Boolean)
            )
          ).slice(0, 30) as PageId[]
        : [];
      cleanAccessRules.push({
        email: ruleEmail,
        hideOtherUsersSales: Boolean(obj.hideOtherUsersSales),
        hideWarehouseReports: Boolean(obj.hideWarehouseReports),
        blockedPages,
      });
      if (cleanAccessRules.length >= 100) break;
    }
  }

  const adminSeen = new Set<string>();
  const adminProfiles: AdminProfile[] = [];
  if (Array.isArray(src.adminProfiles)) {
    for (const rawAdm of src.adminProfiles as Array<Partial<AdminProfile>>) {
      if (!rawAdm || typeof rawAdm !== 'object') continue;
      const em = normalizeEmail(rawAdm.email);
      if (!em || !em.includes('@') || adminSeen.has(em)) continue;
      adminSeen.add(em);
      const validCur =
        rawAdm.currency === 'en' || rawAdm.currency === 'kh' || rawAdm.currency === 'kr'
          ? rawAdm.currency
          : undefined;
      if (validCur && !adminCurrencies[em]) {
        adminCurrencies[em] = validCur;
      }
      const validInvLang =
        rawAdm.invoiceLanguage === 'en' ||
        rawAdm.invoiceLanguage === 'kh' ||
        rawAdm.invoiceLanguage === 'kr'
          ? rawAdm.invoiceLanguage
          : undefined;
      if (validInvLang && !adminInvoiceLanguages[em]) {
        adminInvoiceLanguages[em] = validInvLang;
      }
      const isMasterProfile = Boolean(rawAdm.isMaster || em === cleanEmail);
      adminProfiles.push({
        id: String(rawAdm.id || (isMasterProfile ? 'adm-master' : `adm-${em}`)).slice(0, 128),
        name: String(rawAdm.name || em.split('@')[0] || 'Admin').trim().slice(0, 200),
        email: em,
        ...(isMasterProfile ? { isMaster: true } : {}),
        ...(!isMasterProfile && rawAdm.hiddenFromSale === true ? { hiddenFromSale: true } : {}),
        ...(validCur ? { currency: validCur } : {}),
        ...(validInvLang ? { invoiceLanguage: validInvLang } : {}),
        createdAt: String(rawAdm.createdAt || '').slice(0, 64),
      });
      if (adminProfiles.length >= 100) break;
    }
  }

  const saleProfiles: SaleProfile[] = [];
  if (Array.isArray(src.saleProfiles)) {
    for (const rawSale of src.saleProfiles as Array<Partial<SaleProfile>>) {
      if (!rawSale || typeof rawSale !== 'object') continue;
      const sName = String(rawSale.name || '').trim().slice(0, 200);
      if (!sName) continue;
      const sOwner = normalizeEmail(rawSale.ownerAdminEmail || '');
      saleProfiles.push({
        id: String(rawSale.id || sName).slice(0, 128),
        name: sName,
        active: rawSale.active !== false,
        ...(rawSale.phone ? { phone: String(rawSale.phone).trim().slice(0, 64) } : {}),
        ...(rawSale.avatarUrl ? { avatarUrl: String(rawSale.avatarUrl).trim().slice(0, 2000) } : {}),
        ...(sOwner ? { ownerAdminEmail: sOwner } : {}),
        createdAt: String(rawSale.createdAt || '').slice(0, 64),
        ...(rawSale.preferences && typeof rawSale.preferences === 'object'
          ? { preferences: rawSale.preferences }
          : {}),
      });
      if (saleProfiles.length >= 100) break;
    }
  }

  const cleanStringList = (arr: unknown, fallback: string[]): string[] => {
    if (!Array.isArray(arr)) return fallback;
    return Array.from(
      new Set(arr.map((x) => String(x || '').trim().slice(0, 120)).filter(Boolean))
    ).slice(0, 100);
  };

  let extractedProblemSyncEnabled =
    typeof src.problemCustomersRealtimeSync === 'boolean'
      ? src.problemCustomersRealtimeSync
      : undefined;
  if (extractedProblemSyncEnabled === undefined && Array.isArray(src.accessRules)) {
    for (const rawRule of src.accessRules) {
      if (!rawRule || typeof rawRule !== 'object') continue;
      const obj = rawRule as Record<string, unknown>;
      if (obj.__problemSyncPrefs === true && typeof obj.enabled === 'boolean') {
        extractedProblemSyncEnabled = obj.enabled;
        break;
      }
    }
  }

  return {
    personalName: String(src.personalName || fallbackDisplayName || '').slice(0, 200),
    personalPhone: String(src.personalPhone || '').slice(0, 64),
    businessName: String(src.businessName || 'DR-POS').slice(0, 200),
    darkMode: Boolean(src.darkMode),
    language: normalizeLanguageCode(src.language, 'kh'),
    invoiceLanguage: normalizeLanguageCode(extractedInvoiceLang, 'kr'),
    adminInvoiceLanguages,
    currency: normalizeCurrencyCode(src.currency, 'en'),
    adminCurrencies,
    soundEnabled: src.soundEnabled !== false,
    problemCustomersRealtimeSync: extractedProblemSyncEnabled !== false,
    warehouses: cleanStringList(src.warehouses, ['ឃ្លាំងគោល', 'ឃ្លាំង A', 'ឃ្លាំង B']),
    stores: cleanStringList(src.stores, ['ហាងកណ្តាល', 'សាខាទី ២']),
    groups: cleanStringList(src.groups, ['VIP', 'ទូទៅ', 'បោះដុំ']),
    categories: cleanStringList(src.categories, ['ភេសជ្ជៈ', 'អាហារ', 'គ្រឿងប្រើប្រាស់', 'ផ្សេងៗ']),
    accessRules: cleanAccessRules,
    saleProfiles,
    adminProfiles,
    warehouseProfiles: Array.from(whMap.values()).slice(0, 100),
  };
}

export async function saveWorkspaceSettingsToMongoDirect(
  ownerUid: string,
  ownerEmail: string,
  settings?: WorkspaceSettings | null,
  license?: WorkspaceLicense | null
): Promise<boolean> {
  if (!isMongoConfigured() || !ownerUid) return false;
  try {
    const db = await getMongoDb();
    if (!db) return false;
    const nowIso = new Date().toISOString();
    const cleanEmail = normalizeEmail(ownerEmail);
    const updateSet: Record<string, unknown> = {
      ownerUid,
      updatedAt: nowIso,
    };
    if (cleanEmail) {
      updateSet.ownerEmail = cleanEmail;
    }
    if (settings) {
      updateSet.settings = sanitizeWorkspaceSettingsForPartition(settings, cleanEmail);
    }
    if (license) {
      const cleanLicense = sanitizeWorkspaceLicenseForPartition(license);
      if (cleanLicense) {
        updateSet.license = cleanLicense;
      }
    }
    await db.collection('drpos_workspace_settings').updateOne(
      { ownerUid },
      { $set: updateSet },
      { upsert: true }
    );
    return true;
  } catch {
    return false;
  }
}

export async function loadWorkspaceSettingsFromMongoDirect(ownerUid: string): Promise<{
  settings?: WorkspaceSettings;
  license?: WorkspaceLicense;
  ownerEmail?: string;
  updatedAt?: string;
} | null> {
  if (!isMongoConfigured() || !ownerUid) return null;
  try {
    const db = await getMongoDb();
    if (!db) return null;
    const doc = await db.collection('drpos_workspace_settings').findOne({ ownerUid });
    if (!doc) return null;
    const ownerEmail = normalizeEmail((doc as { ownerEmail?: string }).ownerEmail || '');
    const rawSettings = (doc as { settings?: unknown }).settings;
    const rawLicense = (doc as { license?: unknown }).license;
    return {
      ...(rawSettings && typeof rawSettings === 'object'
        ? { settings: sanitizeWorkspaceSettingsForPartition(rawSettings, ownerEmail) }
        : {}),
      ...(rawLicense && typeof rawLicense === 'object'
        ? { license: sanitizeWorkspaceLicenseForPartition(rawLicense) }
        : {}),
      ...(ownerEmail ? { ownerEmail } : {}),
      ...(doc.updatedAt ? { updatedAt: String(doc.updatedAt) } : {}),
    };
  } catch {
    return null;
  }
}

export async function runMongoGetWorkspaceSettings(
  headers: Record<string, string | string[] | undefined>
): Promise<ApiResult> {
  if (!isMongoConfigured()) {
    return { status: 200, body: { configured: false, ok: false } };
  }
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  }
  const scope = await resolveMongoCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }
  const loaded = await loadWorkspaceSettingsFromMongoDirect(user.uid);
  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      ...(loaded?.settings ? { settings: loaded.settings } : {}),
      ...(loaded?.license ? { license: loaded.license } : {}),
      ...(loaded?.updatedAt ? { updatedAt: loaded.updatedAt } : {}),
    },
  };
}

export async function runMongoSaveWorkspaceSettings(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): Promise<ApiResult> {
  if (!isMongoConfigured()) {
    return { status: 200, body: { configured: false, ok: false } };
  }
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized Firebase session' } };
  }
  const scope = await resolveMongoCallerScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden for warehouse manager role' } };
  }

  const ownerEmail = normalizeEmail(payload.ownerEmail || user.email);
  const cleanSettings =
    payload.settings && typeof payload.settings === 'object'
      ? sanitizeWorkspaceSettingsForPartition(payload.settings, ownerEmail)
      : null;
  const cleanLicense = payload.license
    ? sanitizeWorkspaceLicenseForPartition(payload.license)
    : undefined;

  if (!cleanSettings && !cleanLicense) {
    return { status: 400, body: { error: 'Missing settings or license payload' } };
  }

  const ok = await saveWorkspaceSettingsToMongoDirect(
    user.uid,
    ownerEmail,
    cleanSettings,
    cleanLicense
  );
  if (!ok) {
    return { status: 503, body: { configured: true, ok: false, error: 'MongoDB save failed' } };
  }
  return {
    status: 200,
    body: {
      configured: true,
      ok: true,
      ...(cleanSettings ? { settings: cleanSettings } : {}),
      ...(cleanLicense ? { license: cleanLicense } : {}),
    },
  };
}
