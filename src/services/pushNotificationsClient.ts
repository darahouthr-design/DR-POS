import type { CurrencyCode, LanguageCode, UserRole } from '../types';

const PUSH_DEVICE_ID_KEY = 'drpos_push_device_id_v1';
const PUSH_BANNER_DISMISSED_KEY = 'drpos_push_banner_dismissed_v1';

export type PushUiState =
  | 'unsupported'
  | 'ios-install-required'
  | 'permission-default'
  | 'permission-denied'
  | 'muted'
  | 'subscribing'
  | 'active'
  | 'error';

export interface PushCapabilities {
  supported: boolean;
  isIOS: boolean;
  isStandalone: boolean;
  requiresIOSInstall: boolean;
  permission: NotificationPermission | 'unsupported';
}

export interface OrderPushPayloadInput {
  id: string;
  orderNumber: string;
  customerName: string;
  storeName: string;
  groupName: string;
  staffName: string;
  totalAmount: number;
  currency: CurrencyCode;
  itemCount: number;
  operatorEmail: string;
  createdByEmail: string;
}

export function getOrCreatePushDeviceId(): string {
  if (typeof window === 'undefined') return 'server';
  try {
    const existing = window.localStorage.getItem(PUSH_DEVICE_ID_KEY);
    if (existing && existing.length >= 8) return existing;
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `dev-${crypto.randomUUID()}`
        : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    window.localStorage.setItem(PUSH_DEVICE_ID_KEY, generated);
    return generated;
  } catch {
    return `dev-${Date.now().toString(36)}`;
  }
}

export function isPushBannerDismissed(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.sessionStorage.getItem(PUSH_BANNER_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function dismissPushBannerSession(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(PUSH_BANNER_DISMISSED_KEY, '1');
  } catch {
    // Ignore storage error
  }
}

export function detectIOSDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const platform = (navigator as { platform?: string }).platform || '';
  const maxTouchPoints = navigator.maxTouchPoints || 0;
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (platform === 'MacIntel' && maxTouchPoints > 1)
  );
}

export function isStandalonePWA(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const navStandalone = Boolean(
      (window.navigator as { standalone?: boolean }).standalone
    );
    const mediaStandalone =
      typeof window.matchMedia === 'function' &&
      (window.matchMedia('(display-mode: standalone)').matches ||
        window.matchMedia('(display-mode: fullscreen)').matches);
    return navStandalone || mediaStandalone;
  } catch {
    return false;
  }
}

export function getPushCapabilities(): PushCapabilities {
  const isIOS = detectIOSDevice();
  const isStandalone = isStandalonePWA();
  if (typeof window === 'undefined') {
    return {
      supported: false,
      isIOS,
      isStandalone,
      requiresIOSInstall: false,
      permission: 'unsupported',
    };
  }
  const hasSW = 'serviceWorker' in navigator;
  const hasPush = 'PushManager' in window;
  const hasNotif = 'Notification' in window;
  const requiresIOSInstall = isIOS && !isStandalone && (!hasNotif || !hasPush);
  const supported = hasSW && hasPush && hasNotif;
  const permission: NotificationPermission | 'unsupported' = hasNotif
    ? Notification.permission
    : 'unsupported';

  return {
    supported,
    isIOS,
    isStandalone,
    requiresIOSInstall,
    permission,
  };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function getReadyServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    let existing = await navigator.serviceWorker.getRegistration('/');
    if (!existing) {
      existing = await navigator.serviceWorker.register('/sw.js', {
        scope: '/',
        updateViaCache: 'none',
      });
    } else {
      existing.update().catch(() => {});
    }
    const ready = await Promise.race<ServiceWorkerRegistration | null>([
      navigator.serviceWorker.ready,
      new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
    ]);
    return ready || existing || null;
  } catch {
    return null;
  }
}

async function fetchVapidPublicKey(idToken: string): Promise<string> {
  const res = await fetch('/api/push/vapid-public-key', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Cache-Control': 'no-store',
    },
  });
  if (!res.ok) {
    throw new Error('Failed to load Web Push public key');
  }
  const json = (await res.json()) as { publicKey?: string };
  if (!json.publicKey) {
    throw new Error('Missing VAPID public key');
  }
  return json.publicKey;
}

export interface SubscribePushContext {
  idToken: string;
  role: UserRole;
  operatorEmail: string;
  saleName?: string;
  language: LanguageCode;
  soundEnabled: boolean;
}

export async function subscribeDeviceToOrderPush(
  ctx: SubscribePushContext,
  options?: { promptPermission?: boolean }
): Promise<{ ok: boolean; reason?: PushUiState; message?: string }> {
  const caps = getPushCapabilities();
  if (caps.requiresIOSInstall) {
    return { ok: false, reason: 'ios-install-required' };
  }
  if (!caps.supported) {
    return { ok: false, reason: 'unsupported' };
  }

  let perm = Notification.permission;
  if (perm === 'default') {
    if (!options?.promptPermission) {
      return { ok: false, reason: 'permission-default' };
    }
    perm = await Notification.requestPermission().catch(() => 'default' as NotificationPermission);
  }

  if (perm === 'denied') {
    return { ok: false, reason: 'permission-denied' };
  }
  if (perm !== 'granted') {
    return { ok: false, reason: 'permission-default' };
  }

  const reg = await getReadyServiceWorkerRegistration();
  if (!reg || !reg.pushManager) {
    return { ok: false, reason: 'unsupported' };
  }

  try {
    const publicKey = await fetchVapidPublicKey(ctx.idToken);
    const appServerKey = urlBase64ToUint8Array(publicKey);

    let sub = await reg.pushManager.getSubscription();
    if (sub) {
      const existingAppKey = sub.options?.applicationServerKey
        ? new Uint8Array(sub.options.applicationServerKey)
        : null;
      if (!existingAppKey || !uint8ArraysEqual(existingAppKey, appServerKey)) {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey as unknown as BufferSource,
      });
    }

    const subJson = sub.toJSON();
    if (!subJson.endpoint || !subJson.keys?.p256dh || !subJson.keys?.auth) {
      // Force fresh subscription if browser returned incomplete keys
      await sub.unsubscribe().catch(() => {});
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey as unknown as BufferSource,
      });
    }

    const finalJson = sub.toJSON();
    const res = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.idToken}`,
      },
      body: JSON.stringify({
        subscription: {
          endpoint: finalJson.endpoint,
          keys: finalJson.keys,
        },
        deviceId: getOrCreatePushDeviceId(),
        role: ctx.role,
        operatorEmail: ctx.operatorEmail,
        saleName: ctx.saleName || '',
        language: ctx.language,
        soundEnabled: ctx.soundEnabled,
      }),
    });

    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      return {
        ok: false,
        reason: 'error',
        message: errJson.error || 'Failed to save push subscription',
      };
    }

    return { ok: true, reason: ctx.soundEnabled ? 'active' : 'muted' };
  } catch (err) {
    return {
      ok: false,
      reason: 'error',
      message: err instanceof Error ? err.message : 'Push subscription failed',
    };
  }
}

export async function unsubscribeDeviceFromOrderPush(idToken?: string): Promise<void> {
  const deviceId = getOrCreatePushDeviceId();
  let endpoint = '';
  try {
    const reg = await getReadyServiceWorkerRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    if (sub) {
      endpoint = sub.endpoint;
      await sub.unsubscribe().catch(() => {});
    }
  } catch {
    // Ignore local SW unsubscribe error
  }

  if (idToken) {
    await fetch('/api/push/unsubscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ endpoint, deviceId }),
    }).catch(() => {});
  }
}

export async function notifyNewOrderPushApi(
  idToken: string,
  order: OrderPushPayloadInput
): Promise<{ ok: boolean; sent?: number; recipients?: number; failed?: number }> {
  if (!idToken) return { ok: false };
  try {
    const res = await fetch('/api/push/notify-order', {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        order,
        senderDeviceId: getOrCreatePushDeviceId(),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      sent?: number;
      recipients?: number;
      failed?: number;
    };
    return {
      ok: Boolean(res.ok && json.ok),
      sent: json.sent,
      recipients: json.recipients,
      failed: json.failed,
    };
  } catch {
    return { ok: false };
  }
}

export async function sendTestOrderPushApi(
  idToken: string,
  language: LanguageCode
): Promise<{ ok: boolean; sent?: number; error?: string }> {
  try {
    const res = await fetch('/api/push/test', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        deviceId: getOrCreatePushDeviceId(),
        language,
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      sent?: number;
      error?: string;
    };
    return {
      ok: Boolean(res.ok && json.ok),
      sent: json.sent,
      error: json.error,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error',
    };
  }
}
