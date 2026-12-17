import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import type { IncomingMessage, ServerResponse } from 'http';
import { verifyFirebaseIdToken } from '../lib/mongoPartition.js';
import {
  readJsonBody,
  runAuthGateCheck,
  runDeveloperMigrateFirestore,
  runDeveloperOverview,
  runRegisterMaster,
  runSyncWorkspace,
  runUnregisterWorkspaceAccount,
  runUpdateDeveloperTelegram,
  runUpdateMasterAdminExpire,
  runVerifyDeveloper,
  sendJson,
} from '../lib/developerRegistry.js';
import {
  runDeveloperIssueMasterOtp,
  runGetDeveloperEmailConfig,
  runRequestMasterOtp,
  runSaveDeveloperEmailConfig,
  runVerifyMasterOtp,
} from '../lib/masterOtp.js';
import {
  runDeveloperUpdateMasterPassword,
  runPendingMasterPasswordSync,
  runResolveDeveloperPasswordLogin,
  runSyncMasterPassword,
} from '../lib/masterCredentials.js';
import { runWarehouseFeed, runWarehouseSync } from '../lib/warehouseFeed.js';
import {
  runGetPushStatus,
  runGetVapidPublicKey,
  runNotifyOrderPush,
  runPushSubscribe,
  runPushTest,
  runPushUnsubscribe,
} from '../lib/pushNotifications.js';
import {
  runSupabaseAddProblemCustomer,
  runSupabaseAddStock,
  runSupabaseBackfill,
  runSupabaseBootstrap,
  runSupabaseBulkDeleteOrders,
  runSupabaseChanges,
  runSupabaseCreateOrder,
  runSupabaseDeleteOrder,
  runSupabaseDeletePriceRecord,
  runSupabaseDeleteProblemCustomer,
  runSupabaseDeleteProduct,
  runSupabaseDeleteStaff,
  runSupabaseDeleteWorkspace,
  runSupabaseLogActivity,
  runSupabasePurgeExpiredLogs,
  runSupabaseQueryGlobalProblemCustomers,
  runSupabaseQueryOrders,
  runSupabaseQueryStockLogs,
  runSupabaseReorderProducts,
  runSupabaseSavePriceRecord,
  runSupabaseSaveProduct,
  runSupabaseSaveSalePreferences,
  runSupabaseSaveStaff,
  runSupabaseSaveWorkspaceSettings,
  runSupabaseStatus,
  runSupabaseUpdateOrder,
  runSupabaseUpdateProductImage,
  runSupabaseUpsertPresence,
} from '../lib/supabasePartition.js';

const MAX_PROBE_BYTES = 512 * 1024;
const MIN_PROBE_BYTES = 32 * 1024;
const DEFAULT_PROBE_BYTES = 256 * 1024;
const PROBE_BUFFER = crypto.randomBytes(MAX_PROBE_BYTES);
const MAX_PROXY_IMAGE_BYTES = 4 * 1024 * 1024;

function isPrivateOrBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (!clean) return true;
  if (clean === '::1' || clean === '::') return true;
  if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true;
  if (clean.startsWith('::ffff:')) {
    return isPrivateOrBlockedIp(clean.slice(7));
  }
  const parts = clean.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return net.isIP(clean) === 0 ? false : true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function assertSafeExternalImageUrl(rawUrl: string): Promise<URL | null> {
  if (!rawUrl || rawUrl.length > 2000) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    return null;
  }
  if (net.isIP(host) !== 0) {
    return isPrivateOrBlockedIp(host) ? null : parsed;
  }
  try {
    const lookedUp = await dns.lookup(host, { all: true });
    if (!Array.isArray(lookedUp) || lookedUp.length === 0) return null;
    if (lookedUp.some((entry) => isPrivateOrBlockedIp(entry.address))) return null;
  } catch {
    return null;
  }
  return parsed;
}

function resolveApiRoute(req: IncomingMessage): { route: string; url: URL } {
  const parsed = new URL(req.url || '/api', 'http://localhost');
  const fromQuery = String(parsed.searchParams.get('__route') || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (fromQuery) {
    return { route: fromQuery, url: parsed };
  }
  const fromPath = parsed.pathname
    .replace(/^\/api\/?/, '')
    .replace(/^\/+|\/+$/g, '');
  return { route: fromPath, url: parsed };
}

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse
) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  const { route, url } = resolveApiRoute(req);
  const method = String(req.method || 'GET').toUpperCase();
  const headers = req.headers as Record<string, string | string[] | undefined>;

  try {
    // --- Accurate Live Internet Speed Probe ---
    if (route === 'speed-probe') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      if (method === 'HEAD') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (method !== 'GET') {
        res.statusCode = 405;
        res.end('Method Not Allowed');
        return;
      }
      const requestedRaw = Number(url.searchParams.get('bytes'));
      const byteCount =
        Number.isFinite(requestedRaw) && requestedRaw > 0
          ? Math.max(MIN_PROBE_BYTES, Math.min(MAX_PROBE_BYTES, Math.floor(requestedRaw)))
          : DEFAULT_PROBE_BYTES;
      const chunk = PROBE_BUFFER.subarray(0, byteCount);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(chunk.byteLength));
      res.setHeader('Content-Encoding', 'identity');
      res.setHeader('X-Probe-Bytes', String(chunk.byteLength));
      res.end(chunk);
      return;
    }

    if (route === 'image-proxy') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      const user = await verifyFirebaseIdToken(headers);
      if (!user) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      const rawTarget = String(url.searchParams.get('url') || '').trim();
      let safeUrl = await assertSafeExternalImageUrl(rawTarget);
      if (!safeUrl) {
        sendJson(res, 400, { error: 'Invalid or blocked image URL' });
        return;
      }
      let upstream: Response | null = null;
      for (let hop = 0; hop < 3; hop++) {
        const resp = await fetch(safeUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
          headers: {
            Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.8',
            'User-Agent':
              'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
          },
        });
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get('location');
          if (!loc) break;
          const nextResolved = new URL(loc, safeUrl).toString();
          safeUrl = await assertSafeExternalImageUrl(nextResolved);
          if (!safeUrl) {
            sendJson(res, 400, { error: 'Blocked redirect target' });
            return;
          }
          continue;
        }
        upstream = resp;
        break;
      }
      if (!upstream || !upstream.ok) {
        sendJson(res, 502, { error: 'Failed to load image' });
        return;
      }
      const contentType = String(upstream.headers.get('content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!contentType.startsWith('image/') || contentType.includes('svg')) {
        sendJson(res, 415, { error: 'Unsupported media type' });
        return;
      }
      const contentLen = Number(upstream.headers.get('content-length') || 0);
      if (Number.isFinite(contentLen) && contentLen > MAX_PROXY_IMAGE_BYTES) {
        sendJson(res, 413, { error: 'Image too large' });
        return;
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_PROXY_IMAGE_BYTES) {
        sendJson(res, 413, { error: 'Image size out of range' });
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(buf.byteLength));
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(buf);
      return;
    }

    // --- GET Routes ---
    if (route === 'developer/overview') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      const result = await runDeveloperOverview(headers);
      sendJson(res, result.status, result.body);
      return;
    }

    if (route === 'developer/email-config' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const result = await runGetDeveloperEmailConfig(headers);
      sendJson(res, result.status, result.body);
      return;
    }

    if (route === 'auth/pending-password-sync') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      const result = await runPendingMasterPasswordSync(headers);
      sendJson(res, result.status, result.body);
      return;
    }

    if (route === 'warehouse/feed') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      const result = await runWarehouseFeed(headers, {
        sinceVersion: url.searchParams.get('sinceVersion') || undefined,
        force: url.searchParams.get('force') || undefined,
      });
      sendJson(res, result.status, result.body);
      return;
    }

    if (route === 'push/vapid-public-key') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      const result = await runGetVapidPublicKey(headers);
      sendJson(res, result.status, result.body);
      return;
    }

    if (route === 'push/status') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      const result = await runGetPushStatus(
        headers,
        url.searchParams.get('deviceId') || undefined
      );
      sendJson(res, result.status, result.body);
      return;
    }

    if (route === 'supabase') {
      res.setHeader('Cache-Control', 'no-store');
      const body = method === 'POST' ? await readJsonBody(req) : {};
      const qAction = String(url.searchParams.get('action') || '').trim().toLowerCase();
      const bAction = String((body as Record<string, unknown>)?.action || '').trim().toLowerCase();
      const action = qAction || bAction || (method === 'GET' ? 'status' : '');

      if (action === 'status') {
        const result = await runSupabaseStatus(headers);
        sendJson(res, result.status, result.body);
        return;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'POST required for this action' });
        return;
      }

      const dispatchMap: Record<
        string,
        (
          h: Record<string, string | string[] | undefined>,
          p: Record<string, unknown>
        ) => Promise<{ status: number; body: Record<string, unknown> }>
      > = {
        bootstrap: runSupabaseBootstrap,
        changes: runSupabaseChanges,
        'create-order': runSupabaseCreateOrder,
        'update-order': runSupabaseUpdateOrder,
        'delete-order': runSupabaseDeleteOrder,
        'bulk-delete-orders': runSupabaseBulkDeleteOrders,
        'save-product': runSupabaseSaveProduct,
        'update-product-image': runSupabaseUpdateProductImage,
        'delete-product': runSupabaseDeleteProduct,
        'reorder-products': runSupabaseReorderProducts,
        'add-stock': runSupabaseAddStock,
        'query-orders': runSupabaseQueryOrders,
        'query-stock-logs': runSupabaseQueryStockLogs,
        'save-staff': runSupabaseSaveStaff,
        'delete-staff': runSupabaseDeleteStaff,
        'save-price': runSupabaseSavePriceRecord,
        'delete-price': runSupabaseDeletePriceRecord,
        'add-problem-customer': runSupabaseAddProblemCustomer,
        'delete-problem-customer': runSupabaseDeleteProblemCustomer,
        'query-global-problem-customers': runSupabaseQueryGlobalProblemCustomers,
        'upsert-presence': runSupabaseUpsertPresence,
        'log-activity': runSupabaseLogActivity,
        'purge-expired-logs': runSupabasePurgeExpiredLogs,
        'save-settings': runSupabaseSaveWorkspaceSettings,
        'save-sale-preferences': runSupabaseSaveSalePreferences,
        backfill: runSupabaseBackfill,
        'delete-workspace': (h) => runSupabaseDeleteWorkspace(h),
      };

      const fn = dispatchMap[action];
      if (!fn) {
        sendJson(res, 400, { error: `Unknown Supabase partition action: ${action}` });
        return;
      }
      const result = await fn(headers, body);
      sendJson(res, result.status, result.body);
      return;
    }

    // --- POST Routes ---
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    const body = await readJsonBody(req);

    switch (route) {
      case 'auth/gate-check': {
        const result = await runAuthGateCheck(body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'auth/request-master-otp': {
        const result = await runRequestMasterOtp(body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'auth/verify-master-otp': {
        const result = await runVerifyMasterOtp(body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'auth/sync-master-password': {
        const result = await runSyncMasterPassword(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'auth/resolve-dev-password': {
        const result = await runResolveDeveloperPasswordLogin(body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/verify': {
        const result = await runVerifyDeveloper(body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/register-master': {
        const result = await runRegisterMaster(body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/sync-workspace': {
        const result = await runSyncWorkspace(body, undefined, headers);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/delete-account': {
        const result = await runUnregisterWorkspaceAccount(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/master-otp': {
        const result = await runDeveloperIssueMasterOtp(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/email-config': {
        res.setHeader('Cache-Control', 'no-store');
        const result = await runSaveDeveloperEmailConfig(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/telegram': {
        const result = await runUpdateDeveloperTelegram(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/master-admins/expire': {
        const result = await runUpdateMasterAdminExpire(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/master-admins/password': {
        const result = await runDeveloperUpdateMasterPassword(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'developer/migrate-firestore': {
        const result = await runDeveloperMigrateFirestore(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'warehouse/sync': {
        res.setHeader('Cache-Control', 'no-store');
        const result = await runWarehouseSync(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'push/subscribe': {
        res.setHeader('Cache-Control', 'no-store');
        const result = await runPushSubscribe(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'push/unsubscribe': {
        res.setHeader('Cache-Control', 'no-store');
        const result = await runPushUnsubscribe(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'push/notify-order': {
        res.setHeader('Cache-Control', 'no-store');
        const result = await runNotifyOrderPush(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      case 'push/test': {
        res.setHeader('Cache-Control', 'no-store');
        const result = await runPushTest(headers, body);
        sendJson(res, result.status, result.body);
        return;
      }
      default: {
        sendJson(res, 404, { error: `API route not found: /api/${route}` });
        return;
      }
    }
  } catch (err) {
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Internal API router error',
    });
  }
}
