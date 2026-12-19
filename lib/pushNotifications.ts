import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import * as webPush from 'web-push';
import type { PushSubscription } from 'web-push';
import type { CurrencyCode, LanguageCode, UserRole } from '../src/types.js';
import {
  PUSH_SUBS_PREFIX,
  PUSH_VAPID_CHALLENGE_KEY,
  mutateVaultState,
  normalizeEmail,
  readVaultState,
  type ApiResult,
} from './developerRegistry.js';
import { getCrossDeploymentVaultKey } from './masterOtp.js';
import { getMongoDb, verifyFirebaseIdToken } from './mongoPartition.js';

const PUSH_ENC_PREFIX = 'psh1:';
const VAPID_SALT = 'drpos_push_vapid_v1';
const SUBS_SALT = 'drpos_push_subs_v1';
const MAX_SUBS_PER_WORKSPACE = 100;
const LOCAL_VAPID_FILE = path.resolve(process.cwd(), 'data', 'push_vapid.json');
const TMP_VAPID_FILE = path.join('/tmp', 'drpos_push_vapid.json');
const LOCAL_SUBS_FILE = path.resolve(process.cwd(), 'data', 'push_subscriptions.json');
const TMP_SUBS_FILE = path.join('/tmp', 'drpos_push_subscriptions.json');

interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
  updatedAt: string;
}

export interface StoredPushDevice {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  masterUid: string;
  subscriberUid: string;
  subscriberEmail: string;
  deviceId: string;
  role: UserRole;
  operatorEmail: string;
  saleName: string;
  saleKey: string;
  warehouseName: string;
  language: LanguageCode;
  soundEnabled: boolean;
  userAgent: string;
  updatedAt: string;
}

interface GlobalPushCache {
  vapidConfig: VapidConfig | null;
  vapidInitPromise: Promise<VapidConfig> | null;
  subscriptionsByMaster: Map<string, StoredPushDevice[]>;
  prunedEndpoints: Map<string, string>;
  prunedLoaded: boolean;
}

const g = globalThis as typeof globalThis & {
  __drposPushCache?: GlobalPushCache;
};

if (!g.__drposPushCache) {
  g.__drposPushCache = {
    vapidConfig: null,
    vapidInitPromise: null,
    subscriptionsByMaster: new Map(),
    prunedEndpoints: new Map(),
    prunedLoaded: false,
  };
}
if (!g.__drposPushCache.prunedEndpoints) {
  g.__drposPushCache.prunedEndpoints = new Map();
  g.__drposPushCache.prunedLoaded = false;
}

function normalizeSaleKeyServer(raw: unknown): string {
  return String(raw || '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function normalizeLang(raw: unknown): LanguageCode {
  if (raw === 'en' || raw === 'kr' || raw === 'kh') return raw;
  return 'kh';
}

function normalizeCurrency(raw: unknown): CurrencyCode {
  if (raw === 'en' || raw === 'kr' || raw === 'kh') return raw;
  return 'en';
}

function encryptPayload(rawObj: unknown): string {
  const json = JSON.stringify(rawObj);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getCrossDeploymentVaultKey(), iv);
  const enc = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PUSH_ENC_PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
}

function decryptPayload<T>(encoded: string): T | null {
  if (!encoded || !encoded.startsWith(PUSH_ENC_PREFIX)) return null;
  const parts = encoded.slice(PUSH_ENC_PREFIX.length).split('.');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const ciphertext = Buffer.from(parts[2], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getCrossDeploymentVaultKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as T;
  } catch {
    return null;
  }
}

function getPushSubsVaultKey(masterUid: string): string {
  const hash = crypto.createHash('sha256').update(masterUid).digest('hex').slice(0, 16);
  return `${PUSH_SUBS_PREFIX}${hash}`;
}

function writeLocalJson(filePaths: string[], value: unknown): void {
  const json = JSON.stringify(value);
  for (const fp of filePaths) {
    try {
      const dir = path.dirname(fp);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(fp, json, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Ignore read-only paths on serverless
    }
  }
}

function readLocalJson<T>(filePaths: string[]): T | null {
  for (const fp of filePaths) {
    try {
      if (!fs.existsSync(fp)) continue;
      return JSON.parse(fs.readFileSync(fp, 'utf8')) as T;
    } catch {
      // Ignore corrupt local file
    }
  }
  return null;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const octets = host.split('.').map(Number);
    const [a, b] = octets;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVer === 6) {
    if (host === '::1' || host === '::') return true;
    if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
    return false;
  }
  return false;
}

function validatePushSubscriptionInput(raw: unknown): {
  endpoint: string;
  keys: { p256dh: string; auth: string };
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const endpointRaw = typeof obj.endpoint === 'string' ? obj.endpoint.trim() : '';
  if (!endpointRaw || endpointRaw.length > 1500) return null;

  let parsed: URL;
  try {
    parsed = new URL(endpointRaw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || isPrivateOrLocalHostname(parsed.hostname)) {
    return null;
  }

  const keysObj =
    obj.keys && typeof obj.keys === 'object' ? (obj.keys as Record<string, unknown>) : null;
  const p256dh = typeof keysObj?.p256dh === 'string' ? keysObj.p256dh.trim() : '';
  const auth = typeof keysObj?.auth === 'string' ? keysObj.auth.trim() : '';
  if (!p256dh || !auth || p256dh.length > 300 || auth.length > 120) {
    return null;
  }
  if (!/^[A-Za-z0-9\-_=+/]+$/.test(p256dh) || !/^[A-Za-z0-9\-_=+/]+$/.test(auth)) {
    return null;
  }

  return {
    endpoint: parsed.toString(),
    keys: { p256dh, auth },
  };
}

function sanitizeStoredDevice(raw: unknown): StoredPushDevice | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const sub = validatePushSubscriptionInput(obj);
  if (!sub) return null;
  const masterUid = String(obj.masterUid || '').trim().slice(0, 128);
  const subscriberUid = String(obj.subscriberUid || masterUid).trim().slice(0, 128);
  if (!masterUid || !subscriberUid) return null;

  const rawRole = obj.role;
  const role: UserRole =
    rawRole === 'sale' || rawRole === 'warehouse' ? rawRole : 'admin';

  return {
    endpoint: sub.endpoint,
    keys: sub.keys,
    masterUid,
    subscriberUid,
    subscriberEmail: normalizeEmail(obj.subscriberEmail || '').slice(0, 200),
    deviceId: String(obj.deviceId || '').trim().slice(0, 120),
    role,
    operatorEmail: normalizeEmail(obj.operatorEmail || '').slice(0, 200),
    saleName: String(obj.saleName || '').trim().slice(0, 120),
    saleKey: normalizeSaleKeyServer(obj.saleKey || obj.saleName || '').slice(0, 120),
    warehouseName: String(obj.warehouseName || '').trim().slice(0, 120),
    language: normalizeLang(obj.language),
    soundEnabled: obj.soundEnabled !== false,
    userAgent: String(obj.userAgent || '').trim().slice(0, 220),
    updatedAt: String(obj.updatedAt || new Date().toISOString()).slice(0, 64),
  };
}

async function resolveOrCreateVapidConfig(): Promise<VapidConfig> {
  const envPub = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const envSub =
    String(process.env.VAPID_SUBJECT || '').trim() || 'mailto:notifications@drpos.app';

  if (envPub && envPriv) {
    const cfg: VapidConfig = {
      publicKey: envPub,
      privateKey: envPriv,
      subject: envSub,
      updatedAt: new Date().toISOString(),
    };
    g.__drposPushCache!.vapidConfig = cfg;
    return cfg;
  }

  if (g.__drposPushCache!.vapidConfig) {
    return g.__drposPushCache!.vapidConfig;
  }
  if (g.__drposPushCache!.vapidInitPromise) {
    return g.__drposPushCache!.vapidInitPromise;
  }

  const initPromise = (async (): Promise<VapidConfig> => {
    // 1. Check Developer Vault in Firestore
    try {
      const vault = await readVaultState();
      const rec = vault.otpChallenges?.[PUSH_VAPID_CHALLENGE_KEY];
      if (rec?.otpDigest) {
        const decrypted = decryptPayload<VapidConfig>(rec.otpDigest);
        if (decrypted?.publicKey && decrypted?.privateKey) {
          const cfg: VapidConfig = {
            publicKey: decrypted.publicKey,
            privateKey: decrypted.privateKey,
            subject: decrypted.subject || envSub,
            updatedAt: decrypted.updatedAt || '',
          };
          g.__drposPushCache!.vapidConfig = cfg;
          writeLocalJson([LOCAL_VAPID_FILE, TMP_VAPID_FILE], {
            cipher: rec.otpDigest,
            updatedAt: cfg.updatedAt,
          });
          return cfg;
        }
      }
    } catch {
      // Fall through to MongoDB / local disk
    }

    // 2. Check MongoDB when available
    try {
      const db = await getMongoDb();
      if (db) {
        const doc = await db.collection('drpos_system_config').findOne({ _id: 'web_push_vapid' as never });
        if (doc && typeof doc.cipher === 'string') {
          const decrypted = decryptPayload<VapidConfig>(doc.cipher);
          if (decrypted?.publicKey && decrypted?.privateKey) {
            g.__drposPushCache!.vapidConfig = decrypted;
            return decrypted;
          }
        }
      }
    } catch {
      // Ignore Mongo lookup error
    }

    // 3. Check local disk cache
    const localRaw = readLocalJson<{ cipher?: string } & Partial<VapidConfig>>([
      LOCAL_VAPID_FILE,
      TMP_VAPID_FILE,
    ]);
    if (localRaw?.cipher) {
      const decrypted = decryptPayload<VapidConfig>(localRaw.cipher);
      if (decrypted?.publicKey && decrypted?.privateKey) {
        g.__drposPushCache!.vapidConfig = decrypted;
        return decrypted;
      }
    }

    // 4. Generate a fresh P-256 VAPID keypair and persist cleanly
    const pair = webPush.generateVAPIDKeys();
    const created: VapidConfig = {
      publicKey: pair.publicKey,
      privateKey: pair.privateKey,
      subject: envSub,
      updatedAt: new Date().toISOString(),
    };
    const encrypted = encryptPayload(created);
    g.__drposPushCache!.vapidConfig = created;
    writeLocalJson([LOCAL_VAPID_FILE, TMP_VAPID_FILE], {
      cipher: encrypted,
      updatedAt: created.updatedAt,
    });

    await Promise.allSettled([
      mutateVaultState((state) => {
        if (!state.otpChallenges) state.otpChallenges = {};
        const existingRec = state.otpChallenges[PUSH_VAPID_CHALLENGE_KEY];
        if (existingRec?.otpDigest) {
          const existingDecrypted = decryptPayload<VapidConfig>(existingRec.otpDigest);
          if (existingDecrypted?.publicKey && existingDecrypted?.privateKey) {
            g.__drposPushCache!.vapidConfig = existingDecrypted;
            return { changed: false, result: existingDecrypted };
          }
        }
        state.otpChallenges[PUSH_VAPID_CHALLENGE_KEY] = {
          emailHash: PUSH_VAPID_CHALLENGE_KEY,
          maskedEmail: 'webpush',
          jti: 'vapid-v1',
          salt: VAPID_SALT,
          otpDigest: encrypted,
          createdAt: created.updatedAt,
          expiresAt: '2099-12-31T23:59:59.000Z',
          usedAt: '',
          attempts: 0,
          source: 'email',
        };
        return { changed: true, result: created };
      }),
      (async () => {
        const db = await getMongoDb();
        if (db) {
          await db.collection('drpos_system_config').updateOne(
            { _id: 'web_push_vapid' as never },
            { $set: { cipher: encrypted, updatedAt: created.updatedAt } },
            { upsert: true }
          );
        }
      })(),
    ]);

    return g.__drposPushCache!.vapidConfig || created;
  })();

  g.__drposPushCache!.vapidInitPromise = initPromise;
  try {
    return await initPromise;
  } finally {
    g.__drposPushCache!.vapidInitPromise = null;
  }
}

async function resolveCallerWorkspaceScope(user: { uid: string; email: string }): Promise<{
  masterUid: string;
  masterEmail: string;
  isWarehouse: boolean;
  forbidden: boolean;
  assignedAdminEmail: string;
  warehouseName: string;
}> {
  let masterUid = user.uid;
  let masterEmail = normalizeEmail(user.email);
  let isWarehouse = false;
  let forbidden = false;
  let assignedAdminEmail = '';
  let warehouseName = '';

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
      isWarehouse = true;
      forbidden = whRec.active === false || !whRec.masterUid;
      masterUid = String(whRec.masterUid || '').trim() || user.uid;
      masterEmail = normalizeEmail(whRec.masterEmail || user.email);
      assignedAdminEmail = normalizeEmail(whRec.assignedAdminEmail || whRec.masterEmail || '');
      warehouseName = String(whRec.name || '').trim();
    }
  } catch {
    // Fallback to direct user scope
  }

  return {
    masterUid,
    masterEmail,
    isWarehouse,
    forbidden,
    assignedAdminEmail,
    warehouseName,
  };
}

const PRUNED_STORAGE_KEY = '__prunedEndpoints';
const PRUNED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function loadPrunedEndpointsMap(): Map<string, string> {
  const cache = g.__drposPushCache!;
  if (!cache.prunedLoaded) {
    cache.prunedLoaded = true;
    const localMap = readLocalJson<Record<string, unknown>>([LOCAL_SUBS_FILE, TMP_SUBS_FILE]);
    const rawPruned = localMap?.[PRUNED_STORAGE_KEY];
    if (rawPruned && typeof rawPruned === 'object' && !Array.isArray(rawPruned)) {
      const cutoffMs = Date.now() - PRUNED_TTL_MS;
      for (const [ep, ts] of Object.entries(rawPruned as Record<string, unknown>)) {
        if (typeof ep !== 'string' || typeof ts !== 'string') continue;
        const ms = Date.parse(ts);
        if (Number.isFinite(ms) && ms >= cutoffMs) {
          cache.prunedEndpoints.set(ep, ts);
        }
      }
    }
  }
  return cache.prunedEndpoints;
}

function serializePrunedEndpoints(map: Map<string, string>): Record<string, string> {
  const cutoffMs = Date.now() - PRUNED_TTL_MS;
  const entries: Array<[string, string]> = [];
  for (const [ep, ts] of map.entries()) {
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms) || ms < cutoffMs) {
      map.delete(ep);
      continue;
    }
    entries.push([ep, ts]);
  }
  entries.sort((a, b) => b[1].localeCompare(a[1]));
  return Object.fromEntries(entries.slice(0, 500));
}

function recordPrunedEndpoints(endpoints: string[]): void {
  if (!endpoints.length) return;
  const map = loadPrunedEndpointsMap();
  const nowIso = new Date().toISOString();
  for (const ep of endpoints) {
    if (ep) map.set(ep, nowIso);
  }
}

function clearPrunedEndpoint(endpoint: string): void {
  if (!endpoint) return;
  const map = loadPrunedEndpointsMap();
  map.delete(endpoint);
}

function isEndpointPruned(device: StoredPushDevice): boolean {
  const prunedAt = loadPrunedEndpointsMap().get(device.endpoint);
  if (!prunedAt) return false;
  return prunedAt >= (device.updatedAt || '');
}

function mergeDeviceLists(a: StoredPushDevice[], b: StoredPushDevice[]): StoredPushDevice[] {
  const byEndpoint = new Map<string, StoredPushDevice>();
  for (const item of [...a, ...b]) {
    if (!item?.endpoint) continue;
    if (isEndpointPruned(item)) continue;
    const prev = byEndpoint.get(item.endpoint);
    if (!prev || (item.updatedAt || '') >= (prev.updatedAt || '')) {
      byEndpoint.set(item.endpoint, item);
    }
  }
  return Array.from(byEndpoint.values())
    .sort((x, y) => (y.updatedAt || '').localeCompare(x.updatedAt || ''))
    .slice(0, MAX_SUBS_PER_WORKSPACE);
}

async function readWorkspacePushDevices(masterUid: string): Promise<StoredPushDevice[]> {
  let merged: StoredPushDevice[] = [];
  let loadedFromPersistent = false;

  const [mongoRes, vaultRes] = await Promise.allSettled([
    (async (): Promise<StoredPushDevice[]> => {
      const db = await getMongoDb();
      if (!db) return [];
      const docs = await db
        .collection('drpos_push_subscriptions')
        .find({ masterUid })
        .sort({ updatedAt: -1 })
        .limit(MAX_SUBS_PER_WORKSPACE)
        .toArray();
      return docs.map(sanitizeStoredDevice).filter(Boolean) as StoredPushDevice[];
    })(),
    (async (): Promise<StoredPushDevice[]> => {
      const vault = await readVaultState();
      const key = getPushSubsVaultKey(masterUid);
      const rec = vault.otpChallenges?.[key];
      if (!rec?.otpDigest) return [];
      const dec = decryptPayload<StoredPushDevice[]>(rec.otpDigest);
      if (!Array.isArray(dec)) return [];
      return dec.map(sanitizeStoredDevice).filter(Boolean) as StoredPushDevice[];
    })(),
  ]);

  const localMap = readLocalJson<Record<string, unknown>>([LOCAL_SUBS_FILE, TMP_SUBS_FILE]);
  const rawLocalCipher = localMap?.[masterUid];
  if (typeof rawLocalCipher === 'string') {
    const dec = decryptPayload<StoredPushDevice[]>(rawLocalCipher);
    if (Array.isArray(dec)) {
      loadedFromPersistent = true;
      merged = mergeDeviceLists(
        merged,
        dec.map(sanitizeStoredDevice).filter(Boolean) as StoredPushDevice[]
      );
    }
  }

  if (vaultRes.status === 'fulfilled') {
    loadedFromPersistent = true;
    if (vaultRes.value.length > 0) {
      merged = mergeDeviceLists(merged, vaultRes.value);
    }
  }
  if (mongoRes.status === 'fulfilled') {
    loadedFromPersistent = true;
    if (mongoRes.value.length > 0) {
      merged = mergeDeviceLists(merged, mongoRes.value);
    }
  }

  if (!loadedFromPersistent) {
    merged = mergeDeviceLists([], g.__drposPushCache!.subscriptionsByMaster.get(masterUid) || []);
  } else {
    g.__drposPushCache!.subscriptionsByMaster.set(masterUid, merged);
  }
  return merged;
}

async function writeWorkspacePushDevices(
  masterUid: string,
  devices: StoredPushDevice[]
): Promise<void> {
  const clean = mergeDeviceLists([], devices);
  g.__drposPushCache!.subscriptionsByMaster.set(masterUid, clean);

  const encryptedArray = encryptPayload(clean);

  const localMap =
    readLocalJson<Record<string, unknown>>([LOCAL_SUBS_FILE, TMP_SUBS_FILE]) || {};
  localMap[masterUid] = encryptedArray;
  localMap[PRUNED_STORAGE_KEY] = serializePrunedEndpoints(loadPrunedEndpointsMap());
  writeLocalJson([LOCAL_SUBS_FILE, TMP_SUBS_FILE], localMap);

  const vaultKey = getPushSubsVaultKey(masterUid);
  const nowIso = new Date().toISOString();

  await Promise.allSettled([
    mutateVaultState((state) => {
      if (!state.otpChallenges) state.otpChallenges = {};
      state.otpChallenges[vaultKey] = {
        emailHash: vaultKey,
        maskedEmail: `push:${masterUid.slice(0, 12)}`,
        jti: `push-${Date.now()}`,
        salt: SUBS_SALT,
        otpDigest: encryptedArray,
        createdAt: nowIso,
        expiresAt: '2099-12-31T23:59:59.000Z',
        usedAt: '',
        attempts: 0,
        source: 'email',
      };
      return { changed: true, result: clean.length };
    }),
    (async () => {
      const db = await getMongoDb();
      if (!db) return;
      const col = db.collection('drpos_push_subscriptions');
      const endpoints = clean.map((d) => d.endpoint);
      if (clean.length > 0) {
        await col.bulkWrite(
          clean.map((d) => ({
            updateOne: {
              filter: { masterUid, endpoint: d.endpoint },
              update: { $set: d },
              upsert: true,
            },
          })),
          { ordered: false }
        );
      }
      await col.deleteMany({
        masterUid,
        ...(endpoints.length > 0 ? { endpoint: { $nin: endpoints } } : {}),
      });
    })(),
  ]);
}

function formatMoneySimple(usdAmount: number, currency: CurrencyCode): string {
  const safe = Number.isFinite(usdAmount) ? usdAmount : 0;
  if (currency === 'kh') {
    const khr = Math.round(safe * 4100);
    return `${new Intl.NumberFormat('en-US').format(khr)} ៛`;
  }
  if (currency === 'kr') {
    const krw = Math.round(safe * 1380);
    return `₩${new Intl.NumberFormat('ko-KR').format(krw)}`;
  }
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safe);
}

function buildOrderNotificationContent(
  device: StoredPushDevice,
  order: {
    id: string;
    orderNumber: string;
    customerName: string;
    storeName: string;
    groupName: string;
    staffName: string;
    totalAmount: number;
    currency: CurrencyCode;
    itemCount: number;
  }
): { title: string; body: string } {
  const lang = device.language || 'kh';
  const hidePrice = device.role === 'warehouse';
  const ordLabel = order.orderNumber ? `#${order.orderNumber}` : '';
  const itemsText =
    lang === 'en'
      ? `${order.itemCount} items`
      : lang === 'kr'
      ? `${order.itemCount}개`
      : `${order.itemCount} មុខ`;
  const pricePart = hidePrice ? '' : ` · ${formatMoneySimple(order.totalAmount, order.currency)}`;

  if (lang === 'en') {
    const title = `New Order ${ordLabel}`.trim();
    const parts = [
      order.customerName ? `Customer: ${order.customerName}` : '',
      order.staffName ? `Sale: ${order.staffName}` : '',
      order.storeName || order.groupName ? `${[order.storeName, order.groupName].filter(Boolean).join(' / ')}` : '',
      `${itemsText}${pricePart}`,
    ].filter(Boolean);
    return { title, body: parts.join(' · ') };
  }

  if (lang === 'kr') {
    const title = `새 주문 알림 ${ordLabel}`.trim();
    const parts = [
      order.customerName ? `고객: ${order.customerName}` : '',
      order.staffName ? `담당: ${order.staffName}` : '',
      order.storeName || order.groupName ? `${[order.storeName, order.groupName].filter(Boolean).join(' / ')}` : '',
      `${itemsText}${pricePart}`,
    ].filter(Boolean);
    return { title, body: parts.join(' · ') };
  }

  const title = `មានការបញ្ជាទិញថ្មី ${ordLabel}`.trim();
  const parts = [
    order.customerName ? `អតិថិជន៖ ${order.customerName}` : '',
    order.staffName ? `Sale៖ ${order.staffName}` : '',
    order.storeName || order.groupName ? `${[order.storeName, order.groupName].filter(Boolean).join(' / ')}` : '',
    `${itemsText}${pricePart}`,
  ].filter(Boolean);
  return { title, body: parts.join(' · ') };
}

function buildTestNotificationContent(lang: LanguageCode): { title: string; body: string } {
  if (lang === 'en') {
    return {
      title: 'DR-POS Alerts Active',
      body: 'New order notifications are active even when the browser or app is closed.',
    };
  }
  if (lang === 'kr') {
    return {
      title: 'DR-POS 알림 활성화됨',
      body: '브라우저가 닫혀 있어도 새 주문 알림을 받을 수 있습니다.',
    };
  }
  return {
    title: 'ប្រព័ន្ធសារដំណឹង DR-POS ដំណើរការល្អ',
    body: 'អ្នកនឹងទទួលបានសារដំណឹងពេលមានការបញ្ជាទិញថ្មី ទោះបីមិនបានបើក Browser ក៏ដោយ។',
  };
}

function isPermanentPushFailure(statusCode: number, bodyText: string): boolean {
  if (statusCode === 404 || statusCode === 410 || statusCode === 403) {
    return true;
  }
  if (
    (statusCode === 400 || statusCode === 401) &&
    /BadDeviceToken|Unregistered|DeviceTokenNotForTopic|MissingProviderToken|ExpiredToken|InvalidRegistration|NotRegistered|MismatchSenderId|VapidPkHashMismatch|BadJwtToken|InvalidJwt/i.test(
      bodyText
    )
  ) {
    return true;
  }
  return false;
}

async function sendWebPushBatch(
  vapid: VapidConfig,
  targets: Array<{ device: StoredPushDevice; payload: Record<string, unknown> }>
): Promise<{ sent: number; failed: number; expiredEndpoints: string[]; lastFailureReason: string }> {
  if (targets.length === 0) {
    return { sent: 0, failed: 0, expiredEndpoints: [], lastFailureReason: '' };
  }

  const expiredEndpoints: string[] = [];
  let sent = 0;
  let failed = 0;
  let lastFailureReason = '';

  await Promise.all(
    targets.map(async ({ device, payload }) => {
      const sub: PushSubscription = {
        endpoint: device.endpoint,
        keys: {
          p256dh: device.keys.p256dh,
          auth: device.keys.auth,
        },
      };
      try {
        await webPush.sendNotification(sub, JSON.stringify(payload), {
          TTL: 60 * 60 * 6,
          urgency: 'high',
          vapidDetails: {
            subject: vapid.subject,
            publicKey: vapid.publicKey,
            privateKey: vapid.privateKey,
          },
        });
        sent += 1;
      } catch (err) {
        const statusCode =
          err && typeof err === 'object' && 'statusCode' in err
            ? Number((err as { statusCode?: number }).statusCode)
            : 0;
        const bodyText =
          err && typeof err === 'object' && 'body' in err
            ? String((err as { body?: unknown }).body || '').replace(/\s+/g, ' ').slice(0, 160)
            : err instanceof Error
            ? err.message.replace(/\s+/g, ' ').slice(0, 160)
            : '';
        let host = 'unknown';
        try {
          host = new URL(device.endpoint).host;
        } catch {
          // Ignore URL parse
        }
        if (isPermanentPushFailure(statusCode, bodyText)) {
          expiredEndpoints.push(device.endpoint);
          lastFailureReason = lastFailureReason || `HTTP ${statusCode} (${host})`;
        } else {
          failed += 1;
          lastFailureReason =
            lastFailureReason ||
            (statusCode ? `HTTP ${statusCode} (${host})` : bodyText || `Push relay error (${host})`);
          console.info(
            `[DR-POS Push] delivery skipped (${host}, role=${device.role}, status=${statusCode}): ${bodyText}`
          );
        }
      }
    })
  );

  return { sent, failed, expiredEndpoints, lastFailureReason };
}

export async function runGetVapidPublicKey(
  headers: Record<string, string | string[] | undefined>
): Promise<ApiResult> {
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
  const scope = await resolveCallerWorkspaceScope(user);
  if (scope.forbidden) {
    return { status: 403, body: { error: 'គណនីឃ្លាំងត្រូវបានបិទសិទ្ធិប្រើប្រាស់។' } };
  }
  const vapid = await resolveOrCreateVapidConfig();
  return {
    status: 200,
    body: {
      ok: true,
      publicKey: vapid.publicKey,
    },
  };
}

export async function runGetPushStatus(
  headers: Record<string, string | string[] | undefined>,
  queryDeviceId?: string
): Promise<ApiResult> {
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
  const scope = await resolveCallerWorkspaceScope(user);
  if (scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden' } };
  }
  const devices = await readWorkspacePushDevices(scope.masterUid);
  const cleanDeviceId = String(queryDeviceId || '').trim().slice(0, 120);
  const deviceRecord = cleanDeviceId
    ? devices.find((d) => d.deviceId === cleanDeviceId)
    : undefined;

  return {
    status: 200,
    body: {
      ok: true,
      workspaceDeviceCount: devices.length,
      deviceRegistered: Boolean(deviceRecord),
      soundEnabled: deviceRecord ? deviceRecord.soundEnabled : undefined,
      role: deviceRecord?.role,
    },
  };
}

export async function runPushSubscribe(
  headers: Record<string, string | string[] | undefined>,
  rawBody: unknown
): Promise<ApiResult> {
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
  const scope = await resolveCallerWorkspaceScope(user);
  if (scope.forbidden) {
    return { status: 403, body: { error: 'គណនីឃ្លាំងត្រូវបានបិទសិទ្ធិប្រើប្រាស់។' } };
  }

  const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const sub = validatePushSubscriptionInput(body.subscription);
  if (!sub) {
    return { status: 400, body: { error: 'Invalid Web Push subscription payload' } };
  }

  const requestedRole = body.role === 'sale' || body.role === 'warehouse' ? body.role : 'admin';
  const effectiveRole: UserRole = scope.isWarehouse ? 'warehouse' : requestedRole;
  const effectiveOperatorEmail = scope.isWarehouse
    ? scope.assignedAdminEmail || scope.masterEmail
    : normalizeEmail(body.operatorEmail || scope.masterEmail || user.email).slice(0, 200);
  const cleanSaleName =
    effectiveRole === 'sale' ? String(body.saleName || '').trim().slice(0, 120) : '';
  const deviceId = String(body.deviceId || '').trim().slice(0, 120);
  const uaHeader = headers['user-agent'];
  const userAgent = String(
    body.userAgent || (Array.isArray(uaHeader) ? uaHeader[0] : uaHeader) || ''
  )
    .trim()
    .slice(0, 220);

  const nextDevice: StoredPushDevice = {
    endpoint: sub.endpoint,
    keys: sub.keys,
    masterUid: scope.masterUid,
    subscriberUid: user.uid,
    subscriberEmail: normalizeEmail(user.email),
    deviceId,
    role: effectiveRole,
    operatorEmail: effectiveOperatorEmail,
    saleName: cleanSaleName,
    saleKey: normalizeSaleKeyServer(cleanSaleName),
    warehouseName: scope.isWarehouse ? scope.warehouseName : '',
    language: normalizeLang(body.language),
    soundEnabled: body.soundEnabled !== false,
    userAgent,
    updatedAt: new Date().toISOString(),
  };

  clearPrunedEndpoint(nextDevice.endpoint);
  const current = await readWorkspacePushDevices(scope.masterUid);
  const filtered = current.filter(
    (d) => d.endpoint !== nextDevice.endpoint && !(deviceId && d.deviceId === deviceId)
  );
  filtered.unshift(nextDevice);
  await writeWorkspacePushDevices(scope.masterUid, filtered.slice(0, MAX_SUBS_PER_WORKSPACE));

  return {
    status: 200,
    body: {
      ok: true,
      registered: true,
      workspaceDeviceCount: Math.min(filtered.length, MAX_SUBS_PER_WORKSPACE),
    },
  };
}

export async function runPushUnsubscribe(
  headers: Record<string, string | string[] | undefined>,
  rawBody: unknown
): Promise<ApiResult> {
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
  const scope = await resolveCallerWorkspaceScope(user);
  if (scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden' } };
  }

  const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
  if (!endpoint && !deviceId) {
    return { status: 200, body: { ok: true, removed: 0 } };
  }

  const current = await readWorkspacePushDevices(scope.masterUid);
  const removedEndpoints = current
    .filter(
      (d) =>
        (endpoint ? d.endpoint === endpoint : false) ||
        (deviceId ? d.deviceId === deviceId : false)
    )
    .map((d) => d.endpoint);
  const next = current.filter(
    (d) =>
      (endpoint ? d.endpoint !== endpoint : true) &&
      (deviceId ? d.deviceId !== deviceId : true)
  );
  const removed = current.length - next.length;
  if (removed > 0) {
    recordPrunedEndpoints(removedEndpoints);
    await writeWorkspacePushDevices(scope.masterUid, next);
  }

  return {
    status: 200,
    body: { ok: true, removed },
  };
}

export async function runNotifyOrderPush(
  headers: Record<string, string | string[] | undefined>,
  rawBody: unknown
): Promise<ApiResult> {
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
  const scope = await resolveCallerWorkspaceScope(user);
  if (scope.isWarehouse || scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden' } };
  }

  const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const rawOrder =
    body.order && typeof body.order === 'object' ? (body.order as Record<string, unknown>) : null;
  if (!rawOrder) {
    return { status: 400, body: { error: 'Missing order summary' } };
  }

  const orderId = String(rawOrder.id || '').trim().slice(0, 128);
  const orderNumber = String(rawOrder.orderNumber || '').trim().slice(0, 64);
  if (!orderId && !orderNumber) {
    return { status: 400, body: { error: 'Invalid order identifier' } };
  }

  const orderOperator = normalizeEmail(
    rawOrder.operatorEmail || rawOrder.createdByEmail || scope.masterEmail
  );
  const orderStaffName = String(rawOrder.staffName || '').trim().slice(0, 120);
  const orderStaffKey = normalizeSaleKeyServer(orderStaffName);
  const senderDeviceId = String(body.senderDeviceId || '').trim().slice(0, 120);

  const summary = {
    id: orderId || `ord-${Date.now()}`,
    orderNumber,
    customerName: String(rawOrder.customerName || '').trim().slice(0, 140),
    storeName: String(rawOrder.storeName || '').trim().slice(0, 80),
    groupName: String(rawOrder.groupName || '').trim().slice(0, 80),
    staffName: orderStaffName,
    totalAmount: Math.max(0, Number(rawOrder.totalAmount) || 0),
    currency: normalizeCurrency(rawOrder.currency),
    itemCount: Math.max(1, Math.floor(Number(rawOrder.itemCount) || 1)),
  };

  const devices = await readWorkspacePushDevices(scope.masterUid);
  const recipients = devices.filter((dev) => {
    if (!dev.soundEnabled) return false;
    if (senderDeviceId && dev.deviceId && dev.deviceId === senderDeviceId) return false;
    const subOp = dev.operatorEmail || scope.masterEmail;
    if (orderOperator && subOp && orderOperator !== subOp) {
      return false;
    }
    if (dev.role === 'sale') {
      return Boolean(orderStaffKey && dev.saleKey && dev.saleKey === orderStaffKey);
    }
    return true;
  });

  if (recipients.length === 0) {
    return { status: 200, body: { ok: true, sent: 0, recipients: 0 } };
  }

  const vapid = await resolveOrCreateVapidConfig();
  const targets = recipients.map((dev) => {
    const { title, body: msgBody } = buildOrderNotificationContent(dev, summary);
    const targetUrl = `/?openOrders=1&playOrderVoice=1&orderNumber=${encodeURIComponent(
      summary.orderNumber
    )}&orderId=${encodeURIComponent(summary.id)}`;
    return {
      device: dev,
      payload: {
        type: 'NEW_ORDER',
        orderId: summary.id,
        orderNumber: summary.orderNumber,
        staffName: summary.staffName,
        operatorEmail: orderOperator,
        title,
        body: msgBody,
        lang: dev.language,
        tag: `drpos-order-${summary.id}`,
        url: targetUrl,
        createdAt: new Date().toISOString(),
      },
    };
  });

  const result = await sendWebPushBatch(vapid, targets);

  if (result.expiredEndpoints.length > 0) {
    recordPrunedEndpoints(result.expiredEndpoints);
    const expiredSet = new Set(result.expiredEndpoints);
    const cleaned = devices.filter((d) => !expiredSet.has(d.endpoint));
    await writeWorkspacePushDevices(scope.masterUid, cleaned);
  }

  return {
    status: 200,
    body: {
      ok: true,
      recipients: recipients.length,
      sent: result.sent,
      failed: result.failed,
      pruned: result.expiredEndpoints.length,
    },
  };
}

export async function runPushTest(
  headers: Record<string, string | string[] | undefined>,
  rawBody: unknown
): Promise<ApiResult> {
  const user = await verifyFirebaseIdToken(headers);
  if (!user) {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
  const scope = await resolveCallerWorkspaceScope(user);
  if (scope.forbidden) {
    return { status: 403, body: { error: 'Forbidden' } };
  }

  const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const deviceId = String(body.deviceId || '').trim().slice(0, 120);
  const lang = normalizeLang(body.language);
  const devices = await readWorkspacePushDevices(scope.masterUid);

  let targets = deviceId
    ? devices.filter((d) => d.deviceId === deviceId)
    : devices.filter((d) => d.subscriberUid === user.uid);

  if (targets.length === 0 && devices.length > 0 && deviceId) {
    targets = devices.filter((d) => d.subscriberUid === user.uid);
  }

  if (targets.length === 0) {
    return {
      status: 404,
      body: {
        ok: false,
        error: 'ឧបករណ៍នេះមិនទាន់បានបើកសារដំណឹងក្រៅកម្មវិធី (Push) នៅឡើយទេ។',
      },
    };
  }

  const vapid = await resolveOrCreateVapidConfig();
  const content = buildTestNotificationContent(lang);
  const result = await sendWebPushBatch(
    vapid,
    targets.map((dev) => ({
      device: dev,
      payload: {
        type: 'NEW_ORDER_TEST',
        orderId: `test-${Date.now()}`,
        orderNumber: 'TEST',
        title: content.title,
        body: content.body,
        lang: dev.language || lang,
        tag: 'drpos-order-test',
        url: '/?openOrders=1&playOrderVoice=1',
        createdAt: new Date().toISOString(),
      },
    }))
  );

  if (result.expiredEndpoints.length > 0) {
    recordPrunedEndpoints(result.expiredEndpoints);
    const expiredSet = new Set(result.expiredEndpoints);
    const cleaned = devices.filter((d) => !expiredSet.has(d.endpoint));
    await writeWorkspacePushDevices(scope.masterUid, cleaned);
  }

  return {
    status: 200,
    body: {
      ok: result.sent > 0,
      sent: result.sent,
      failed: result.failed,
      pruned: result.expiredEndpoints.length,
      ...(result.sent === 0
        ? {
            error:
              result.expiredEndpoints.length > 0
                ? 'ការជាវសារដំណឹងចាស់របស់ឧបករណ៍នេះបានផុតកំណត់ សូមចុចបើកសារដំណឹងម្ដងទៀត។'
                : result.lastFailureReason ||
                  'មិនអាចផ្ញើសារដំណឹងសាកល្បងទៅកាន់ឧបករណ៍នេះបានទេ។',
          }
        : {}),
    },
  };
}
