import type { CurrencyCode, LanguageCode, Order, WorkspaceSettings } from '../types';
import { getInvoiceCopy } from './invoiceI18n';

export function resolveImageUrl(rawUrl?: string): string {
  if (!rawUrl || rawUrl.startsWith('asset:')) return '';
  return rawUrl;
}

export function normalizePhone(raw: string): string {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (digits.startsWith('855') && digits.length > 8) {
    return '0' + digits.slice(3);
  }
  if (digits.startsWith('82') && digits.length > 9) {
    return '0' + digits.slice(2);
  }
  return digits;
}

export function cleanSaleNameDisplay(raw: string): string {
  return String(raw || '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeSaleKey(raw: string): string {
  return cleanSaleNameDisplay(raw).toLowerCase();
}

export function normalizeCurrencyCode(
  raw: unknown,
  fallback: CurrencyCode = 'en'
): CurrencyCode {
  if (raw === 'en' || raw === 'kh' || raw === 'kr') return raw;
  return fallback;
}

export function sanitizeAdminCurrenciesMap(
  raw: unknown
): Record<string, CurrencyCode> {
  const result: Record<string, CurrencyCode> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return result;
  }
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 100) break;
    const emailKey = String(k || '').trim().toLowerCase().slice(0, 200);
    if (!emailKey) continue;
    if (v === 'en' || v === 'kh' || v === 'kr') {
      result[emailKey] = v;
      count += 1;
    }
  }
  return result;
}

export function resolveAdminCurrency(
  settings:
    | Pick<WorkspaceSettings, 'currency' | 'adminCurrencies' | 'adminProfiles'>
    | null
    | undefined,
  adminEmail?: string,
  masterEmail?: string
): CurrencyCode {
  const target = String(adminEmail || '').trim().toLowerCase();
  const master = String(masterEmail || '').trim().toLowerCase();
  if (target && settings?.adminCurrencies && settings.adminCurrencies[target]) {
    const c = settings.adminCurrencies[target];
    if (c === 'en' || c === 'kh' || c === 'kr') return c;
  }
  if (target && Array.isArray(settings?.adminProfiles)) {
    const matched = settings.adminProfiles.find(
      (a) => String(a?.email || '').trim().toLowerCase() === target
    );
    if (matched?.currency === 'en' || matched?.currency === 'kh' || matched?.currency === 'kr') {
      return matched.currency;
    }
  }
  if (!target || !master || target === master) {
    return normalizeCurrencyCode(settings?.currency, 'en');
  }
  return 'en';
}

export function normalizeInvoiceLanguageCode(
  raw: unknown,
  fallback: LanguageCode = 'kr'
): LanguageCode {
  if (raw === 'en' || raw === 'kh' || raw === 'kr') return raw;
  return fallback;
}

export function sanitizeAdminInvoiceLanguagesMap(
  raw: unknown
): Record<string, LanguageCode> {
  const result: Record<string, LanguageCode> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return result;
  }
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 100) break;
    const emailKey = String(k || '').trim().toLowerCase().slice(0, 200);
    if (!emailKey) continue;
    if (v === 'en' || v === 'kh' || v === 'kr') {
      result[emailKey] = v;
      count += 1;
    }
  }
  return result;
}

export function resolveAdminInvoiceLanguage(
  settings:
    | Pick<WorkspaceSettings, 'invoiceLanguage' | 'adminInvoiceLanguages' | 'adminProfiles'>
    | null
    | undefined,
  adminEmail?: string,
  masterEmail?: string
): LanguageCode {
  const target = String(adminEmail || '').trim().toLowerCase();
  const master = String(masterEmail || '').trim().toLowerCase();
  if (target && settings?.adminInvoiceLanguages && settings.adminInvoiceLanguages[target]) {
    const lang = settings.adminInvoiceLanguages[target];
    if (lang === 'en' || lang === 'kh' || lang === 'kr') return lang;
  }
  if (target && Array.isArray(settings?.adminProfiles)) {
    const matched = settings.adminProfiles.find(
      (a) => String(a?.email || '').trim().toLowerCase() === target
    );
    if (
      matched?.invoiceLanguage === 'en' ||
      matched?.invoiceLanguage === 'kh' ||
      matched?.invoiceLanguage === 'kr'
    ) {
      return matched.invoiceLanguage;
    }
  }
  if (!target || !master || target === master) {
    return normalizeInvoiceLanguageCode(settings?.invoiceLanguage, 'kr');
  }
  return normalizeInvoiceLanguageCode(settings?.invoiceLanguage, 'kr');
}

export function formatMoney(usdAmount: number, currency: CurrencyCode): string {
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

export function getCurrencyRate(currency: CurrencyCode): number {
  if (currency === 'kh') return 4100;
  if (currency === 'kr') return 1380;
  return 1;
}

export function getCurrencyMeta(currency: CurrencyCode): {
  code: 'USD' | 'KHR' | 'KRW';
  symbol: '$' | '៛' | '₩';
  step: string;
  inputLabel: string;
} {
  if (currency === 'kh') {
    return { code: 'KHR', symbol: '៛', step: '1', inputLabel: '៛ KHR' };
  }
  if (currency === 'kr') {
    return { code: 'KRW', symbol: '₩', step: '1', inputLabel: '₩ KRW' };
  }
  return { code: 'USD', symbol: '$', step: '0.01', inputLabel: '$ USD' };
}

export function roundUsdPrecision(usdAmount: number): number {
  const safe = Number.isFinite(usdAmount) ? Math.max(0, usdAmount) : 0;
  return Math.round(safe * 1e8) / 1e8;
}

export function usdToInputAmount(usdAmount: number, currency: CurrencyCode): number {
  const safe = Number.isFinite(usdAmount) ? Math.max(0, usdAmount) : 0;
  if (currency === 'kh' || currency === 'kr') {
    return Math.round(safe * getCurrencyRate(currency));
  }
  return Math.round(safe * 100) / 100;
}

export function inputAmountToUsd(displayAmount: number, currency: CurrencyCode): number {
  const safe = Number.isFinite(displayAmount) ? Math.max(0, displayAmount) : 0;
  if (currency === 'kh' || currency === 'kr') {
    return Math.round((safe / getCurrencyRate(currency)) * 1e8) / 1e8;
  }
  return Math.round(safe * 100) / 100;
}

function formatCompactMagnitude(absVal: number, isWholeCurrency: boolean): string {
  if (absVal >= 1_000_000_000) {
    const num = Number((absVal / 1_000_000_000).toFixed(2));
    return `${num}B`;
  }
  if (absVal >= 1_000_000) {
    const num = Number((absVal / 1_000_000).toFixed(2));
    return num >= 1000 ? `${Number((num / 1000).toFixed(2))}B` : `${num}M`;
  }
  if (absVal >= 1_000) {
    const decimals = absVal >= 100_000 ? 1 : 2;
    const num = Number((absVal / 1_000).toFixed(decimals));
    return num >= 1000 ? `${Number((num / 1000).toFixed(2))}M` : `${num}K`;
  }
  if (isWholeCurrency) {
    return String(Math.round(absVal));
  }
  return absVal.toFixed(2).replace(/\.00$/, '');
}

export function formatCompactCount(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  const sign = safe < 0 ? '-' : '';
  return `${sign}${formatCompactMagnitude(Math.abs(safe), true)}`;
}

export function formatCompactMoney(usdAmount: number, currency: CurrencyCode): string {
  const safe = Number.isFinite(usdAmount) ? usdAmount : 0;
  if (currency === 'kh') {
    const khr = Math.round(safe * 4100);
    const sign = khr < 0 ? '-' : '';
    return `${sign}${formatCompactMagnitude(Math.abs(khr), true)} ៛`;
  }
  if (currency === 'kr') {
    const krw = Math.round(safe * 1380);
    const sign = krw < 0 ? '-' : '';
    return `${sign}₩${formatCompactMagnitude(Math.abs(krw), true)}`;
  }
  const sign = safe < 0 ? '-' : '';
  return `${sign}$${formatCompactMagnitude(Math.abs(safe), false)}`;
}

export function todayLocalISO(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function nowTimeLocal(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Uploads an image to Cloudinary Console (Cloud name: bn5s5spm, Upload preset: PConly)
 * Falls back cleanly to a compressed lightweight JPEG Data URL if offline or blocked.
 */
export async function uploadImageToCloudinary(file: File): Promise<string> {
  const cloudName = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME || 'bn5s5spm';
  const uploadPreset = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET || 'PConly';

  try {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('upload_preset', uploadPreset);

    const response = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
      method: 'POST',
      body: formData,
    });

    if (response.ok) {
      const data = await response.json();
      if (data && typeof data.secure_url === 'string') {
        return data.secure_url;
      }
    }
  } catch {
    // Fall back to compressed local data URL so memory stays small and uploads never break offline
  }

  return compressImageLocally(file);
}

/**
 * Compresses large camera/gallery photos to max 1080px JPEG before uploading to Cloudinary
 * and strictly returns an HTTPS URL (<= 2000 chars) suitable for Firestore product documents.
 */
export async function uploadProductPhotoUrl(file: File): Promise<string> {
  const cloudName = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME || 'bn5s5spm';
  const uploadPreset = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET || 'PConly';

  const preparedFile = await preparePhotoFileForUpload(file, 1080, 0.85);
  const formData = new FormData();
  formData.append('file', preparedFile);
  formData.append('upload_preset', uploadPreset);

  const response = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    throw new Error('CLOUD_UPLOAD_FAILED');
  }

  const data = (await response.json()) as { secure_url?: unknown; url?: unknown };
  const rawUrl =
    typeof data?.secure_url === 'string'
      ? data.secure_url
      : typeof data?.url === 'string'
      ? data.url
      : '';

  if (!rawUrl || !rawUrl.startsWith('http') || rawUrl.length > 2000) {
    throw new Error('INVALID_IMAGE_URL');
  }

  return rawUrl;
}

function preparePhotoFileForUpload(
  file: File,
  maxSide: number,
  quality: number
): Promise<File> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(file);
    };
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      let w = img.naturalWidth || img.width;
      let h = img.naturalHeight || img.height;
      if (!w || !h) {
        resolve(file);
        return;
      }
      if (w <= maxSide && h <= maxSide && file.size <= 450 * 1024 && file.type === 'image/jpeg') {
        resolve(file);
        return;
      }
      if (w > maxSide || h > maxSide) {
        if (w > h) {
          h = Math.max(1, Math.round((h * maxSide) / w));
          w = maxSide;
        } else {
          w = Math.max(1, Math.round((w * maxSide) / h));
          h = maxSide;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(file);
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            resolve(file);
            return;
          }
          const baseName = (file.name || 'product-photo').replace(/\.[^.]+$/, '');
          resolve(new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' }));
        },
        'image/jpeg',
        quality
      );
    };
    img.src = objectUrl;
  });
}

function compressImageLocally(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('មិនអាចអានឯកសាររូបភាពបានទេ'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(String(reader.result || ''));
      img.onload = () => {
        const maxSide = 640;
        let w = img.width;
        let h = img.height;
        if (w > maxSide || h > maxSide) {
          if (w > h) {
            h = Math.round((h * maxSide) / w);
            w = maxSide;
          } else {
            w = Math.round((w * maxSide) / h);
            h = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(String(reader.result || ''));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.78));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Custom voice notification played when a new order arrives from Sale or any device.
 * Uses a dual-engine (Web Audio API AudioBuffer + HTMLAudioElement fallback) with
 * first-gesture audio unlocking so realtime Firestore order alerts play reliably on
 * iOS Safari, Android, and Desktop browsers.
 */
export const NEW_ORDER_VOICE_URL = '/assets/aistudio/khmervoice_Kore__1__359e4228.mp3';

let sharedAudioCtx: AudioContext | null = null;
let orderVoiceRawBytes: ArrayBuffer | null = null;
let orderVoiceFetchPromise: Promise<ArrayBuffer | null> | null = null;
let decodedOrderVoiceBuffer: AudioBuffer | null = null;
let decodedForCtx: AudioContext | null = null;
let activeVoiceSource: AudioBufferSourceNode | null = null;
let sharedOrderAudioEl: HTMLAudioElement | null = null;
let orderAudioElUnlocked = false;
let lastOrderNotificationPlayAt = 0;

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new AudioCtx();
      decodedOrderVoiceBuffer = null;
      decodedForCtx = null;
    }
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

function getSharedOrderAudioElement(): HTMLAudioElement | null {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return null;
  try {
    if (!sharedOrderAudioEl) {
      const audio = new Audio(NEW_ORDER_VOICE_URL);
      audio.preload = 'auto';
      audio.setAttribute('playsinline', 'true');
      sharedOrderAudioEl = audio;
    }
    return sharedOrderAudioEl;
  } catch {
    return null;
  }
}

async function fetchOrderVoiceBytes(): Promise<ArrayBuffer | null> {
  if (orderVoiceRawBytes) return orderVoiceRawBytes;
  if (!orderVoiceFetchPromise) {
    orderVoiceFetchPromise = fetch(NEW_ORDER_VOICE_URL, { cache: 'force-cache' })
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .then((buf) => {
        if (buf && buf.byteLength > 0) {
          orderVoiceRawBytes = buf;
          return buf;
        }
        orderVoiceFetchPromise = null;
        return null;
      })
      .catch(() => {
        orderVoiceFetchPromise = null;
        return null;
      });
  }
  return orderVoiceFetchPromise;
}

async function ensureDecodedOrderVoiceBuffer(ctx: AudioContext): Promise<AudioBuffer | null> {
  if (decodedOrderVoiceBuffer && decodedForCtx === ctx) {
    return decodedOrderVoiceBuffer;
  }
  const bytes = await fetchOrderVoiceBytes();
  if (!bytes) return null;
  try {
    const copy = bytes.slice(0);
    const decoded = await new Promise<AudioBuffer>((resolve, reject) => {
      const maybePromise = ctx.decodeAudioData(copy, resolve, reject);
      if (maybePromise && typeof (maybePromise as Promise<AudioBuffer>).then === 'function') {
        (maybePromise as Promise<AudioBuffer>).then(resolve, reject);
      }
    });
    decodedOrderVoiceBuffer = decoded;
    decodedForCtx = ctx;
    return decoded;
  } catch {
    return null;
  }
}

/**
 * Unlocks Web Audio & preloads the new-order voice asset during a user interaction
 * so subsequent realtime Firestore new-order alerts can play without autoplay blocks.
 */
export function primeNewOrderNotificationAudio(): void {
  if (typeof window === 'undefined') return;
  try {
    const ctx = getSharedAudioContext();
    if (ctx) {
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      // Play a 1-sample silent buffer to unlock iOS Safari Web Audio output
      const silent = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.start(0);
      void ensureDecodedOrderVoiceBuffer(ctx);
    }
  } catch {
    // Ignore unlock errors
  }

  try {
    const audio = getSharedOrderAudioElement();
    if (audio && !orderAudioElUnlocked) {
      audio.muted = true;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            audio.pause();
            audio.currentTime = 0;
            audio.muted = false;
            orderAudioElUnlocked = true;
          })
          .catch(() => {
            audio.muted = false;
          });
      } else {
        audio.muted = false;
      }
    }
  } catch {
    // Ignore audio element preload errors
  }
}

function speakNewOrderTextFallback(orderNumber?: string, lang: LanguageCode = 'kh'): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  try {
    const numPart = orderNumber ? ` ${orderNumber}` : '';
    const msg =
      lang === 'en'
        ? `New order received${numPart}`
        : lang === 'kr'
        ? `새 주문이 들어왔습니다${numPart}`
        : `មានការបញ្ជាទិញថ្មី${numPart}`;
    const utter = new SpeechSynthesisUtterance(msg);
    utter.lang = lang === 'en' ? 'en-US' : lang === 'kr' ? 'ko-KR' : 'km-KH';
    utter.rate = 1;
    utter.volume = 1;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  } catch {
    // Ignore speech synthesis errors
  }
}

function playFallbackAudioElement(orderNumber?: string, lang: LanguageCode = 'kh'): void {
  try {
    const audio = getSharedOrderAudioElement();
    if (!audio) {
      speakNewOrderTextFallback(orderNumber, lang);
      return;
    }
    audio.muted = false;
    audio.volume = 1;
    audio.pause();
    audio.currentTime = 0;
    const p = audio.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        try {
          const fresh = new Audio(NEW_ORDER_VOICE_URL);
          fresh.volume = 1;
          void fresh.play().catch(() => {
            speakNewOrderTextFallback(orderNumber, lang);
          });
        } catch {
          speakNewOrderTextFallback(orderNumber, lang);
        }
      });
    }
  } catch {
    speakNewOrderTextFallback(orderNumber, lang);
  }
}

export function playNewOrderNotification(
  enabled: boolean,
  orderNumber?: string,
  lang: LanguageCode = 'kh'
): void {
  if (!enabled || typeof window === 'undefined') return;
  const now = Date.now();
  if (now - lastOrderNotificationPlayAt < 280) return;
  lastOrderNotificationPlayAt = now;

  void (async () => {
    try {
      const ctx = getSharedAudioContext();
      if (ctx) {
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        if (ctx.state === 'running') {
          const buffer = await ensureDecodedOrderVoiceBuffer(ctx);
          if (buffer) {
            try {
              activeVoiceSource?.stop();
            } catch {
              // Previous source already ended
            }
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.connect(ctx.destination);
            activeVoiceSource = source;
            source.onended = () => {
              if (activeVoiceSource === source) {
                activeVoiceSource = null;
              }
            };
            source.start(0);
            return;
          }
        }
      }
    } catch {
      // Fall through to HTMLAudioElement playback
    }

    playFallbackAudioElement(orderNumber, lang);
  })();
}

export {
  exportOrdersToExcel,
  exportOrdersToCsv,
  exportOrdersToPdf,
  type OrderExportFormat,
} from './ordersExport';

/**
 * Web Bluetooth ESC/POS thermal print helper (with graceful fallback to formatted Korean receipt print dialog)
 */
export async function tryBluetoothPrintKoreanReceipt(
  order: Order,
  paperWidth: '58mm' | '70mm' | '80mm',
  currency: CurrencyCode,
  language: LanguageCode = 'kh',
  options?: { hidePrices?: boolean; invoiceLanguage?: LanguageCode }
): Promise<{ sentViaBluetooth: boolean; message: string }> {
  const invoiceCopy = getInvoiceCopy(options?.invoiceLanguage || 'kr');
  const btMsgs: Record<
    LanguageCode,
    {
      noSupport: string;
      connectFail: string;
      success: string;
      noChar: string;
      fallback: string;
    }
  > = {
    kh: {
      noSupport: `ឧបករណ៍នេះមិនគាំទ្រ Web Bluetooth ផ្ទាល់ទេ — បានបើកផ្ទាំងព្រីនខ្នាត ${paperWidth} ជំនួស។`,
      connectFail: 'មិនអាចភ្ជាប់ម៉ាស៊ីនព្រីន Bluetooth បានទេ។',
      success: `ព្រីនតាម Bluetooth (${paperWidth}) ជោគជ័យ!`,
      noChar: 'រកមិនឃើញច្រកសរសេរទិន្នន័យលើម៉ាស៊ីនព្រីន — បើកផ្ទាំងព្រីនជំនួស។',
      fallback: `បើកផ្ទាំងព្រីនខ្នាត ${paperWidth} រួចរាល់។`,
    },
    en: {
      noSupport: `Web Bluetooth is not supported on this device — opened ${paperWidth} print preview instead.`,
      connectFail: 'Could not connect to the Bluetooth printer.',
      success: `Printed via Bluetooth (${paperWidth}) successfully!`,
      noChar: 'No writable printer characteristic found — opened print preview instead.',
      fallback: `Opened ${paperWidth} print preview.`,
    },
    kr: {
      noSupport: `이 기기는 Web Bluetooth를 지원하지 않아 ${paperWidth} 인쇄 미리보기를 열었습니다.`,
      connectFail: 'Bluetooth 프린터에 연결할 수 없습니다.',
      success: `Bluetooth (${paperWidth}) 인쇄가 완료되었습니다!`,
      noChar: '프린터 쓰기 포트를 찾지 못해 인쇄 미리보기를 열었습니다.',
      fallback: `${paperWidth} 인쇄 미리보기를 열었습니다.`,
    },
  };
  const msgSet = btMsgs[language] || btMsgs.kh;

  const nav = navigator as unknown as {
    bluetooth?: {
      requestDevice: (opts: unknown) => Promise<{
        gatt?: {
          connect: () => Promise<{
            getPrimaryServices: () => Promise<
              Array<{
                getCharacteristics: () => Promise<
                  Array<{
                    properties: { write?: boolean; writeWithoutResponse?: boolean };
                    writeValue: (data: Uint8Array) => Promise<void>;
                  }>
                >;
              }>
            >;
          }>;
        };
      }>;
    };
  };

  if (!nav.bluetooth) {
    return {
      sentViaBluetooth: false,
      message: msgSet.noSupport,
    };
  }

  try {
    const device = await nav.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: [
        '000018f0-0000-1000-8000-00805f9b34fb',
        'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
        '49535343-fe7d-4ae5-8fa9-9fafd205e455',
      ],
    });
    const server = await device.gatt?.connect();
    if (!server) {
      return { sentViaBluetooth: false, message: msgSet.connectFail };
    }
    const services = await server.getPrimaryServices();
    const lines = [
      `=== ${invoiceCopy.headerTitle} (${paperWidth}) ===`,
      `${invoiceCopy.orderNumberLabel} ${order.orderNumber}`,
      `${invoiceCopy.dateTimeLabel} ${order.date} ${order.time}`,
      `${invoiceCopy.customerNameLabel} ${order.customerName}`,
      `${invoiceCopy.phoneLabel} ${order.customerPhone || '-'}`,
      `${invoiceCopy.addressLabel} ${order.customerAddress || '-'}`,
      `${invoiceCopy.storeGroupLabel} ${order.storeName || '-'} / ${order.groupName || '-'}`,
      `${invoiceCopy.staffLabel} ${order.staffName || '-'}`,
      `--------------------------------`,
      ...(options?.hidePrices ? [] : [`${invoiceCopy.totalAmountLabel} ${formatMoney(order.totalAmount, currency)}`]),
      `${invoiceCopy.paymentStatusLabel} ${order.paymentStatus === 'paid' ? invoiceCopy.paidLabel : invoiceCopy.unpaidLabel}`,
      `--------------------------------`,
      invoiceCopy.footerText,
      `\n\n\n`,
    ].join('\n');

    const encoder = new TextEncoder();
    const bytes = encoder.encode(lines);

    for (const svc of services) {
      const chars = await svc.getCharacteristics();
      const writable = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
      if (writable) {
        const chunkSize = 180;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          await writable.writeValue(bytes.slice(i, i + chunkSize));
        }
        return { sentViaBluetooth: true, message: msgSet.success };
      }
    }
    return { sentViaBluetooth: false, message: msgSet.noChar };
  } catch {
    return { sentViaBluetooth: false, message: msgSet.fallback };
  }
}

type IntlSegmenterCtor = new (
  locale?: string,
  options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
) => {
  segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }>;
};

function getCanvasTextWidth(ctx: CanvasRenderingContext2D, text: string): number {
  const m = ctx.measureText(text);
  const left = typeof m.actualBoundingBoxLeft === 'number' ? Math.abs(m.actualBoundingBoxLeft) : 0;
  const right = typeof m.actualBoundingBoxRight === 'number' ? Math.abs(m.actualBoundingBoxRight) : 0;
  return Math.max(m.width, left + right);
}

function segmentTextUnits(text: string, granularity: 'grapheme' | 'word'): string[] {
  const Seg = (Intl as unknown as { Segmenter?: IntlSegmenterCtor }).Segmenter;
  if (typeof Seg === 'function') {
    try {
      const seg = new Seg(granularity === 'word' ? 'km' : undefined, { granularity });
      return Array.from(seg.segment(text), (s) => s.segment).filter(Boolean);
    } catch {
      // Fallback below
    }
  }
  return Array.from(text);
}

/**
 * Word/grapheme-aware line wrapper for HTML5 Canvas (keeps Khmer clusters, Korean, and Latin words intact).
 */
function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const safe = String(text || '');
  if (!safe) return ['-'];
  if (getCanvasTextWidth(ctx, safe) <= maxWidth) return [safe];

  const lines: string[] = [];
  const paragraphs = safe.split(/\r?\n/);

  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let current = '';
    const spaceTokens = para.split(/(\s+)/);
    const wordTokens: string[] = [];
    for (const st of spaceTokens) {
      if (!st) continue;
      if (/^\s+$/.test(st) || getCanvasTextWidth(ctx, st) <= maxWidth) {
        wordTokens.push(st);
      } else {
        wordTokens.push(...segmentTextUnits(st, 'word'));
      }
    }

    for (const token of wordTokens) {
      if (!token) continue;
      const test = current + token;
      if (getCanvasTextWidth(ctx, test) <= maxWidth) {
        current = test;
      } else if (getCanvasTextWidth(ctx, token) > maxWidth) {
        if (current.trim()) {
          lines.push(current.trimEnd());
          current = '';
        }
        const graphemes = segmentTextUnits(token, 'grapheme');
        for (const ch of graphemes) {
          if (getCanvasTextWidth(ctx, current + ch) > maxWidth && current) {
            lines.push(current);
            current = ch;
          } else {
            current += ch;
          }
        }
      } else {
        if (current.trim()) {
          lines.push(current.trimEnd());
        }
        current = token.trimStart();
      }
    }
    if (current) {
      lines.push(current);
    }
  }
  return lines.length > 0 ? lines : [safe];
}

function drawInvoiceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function loadImageElementFromSrc(
  src: string,
  timeoutMs = 6000,
  crossOrigin?: 'anonymous'
): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(result);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    if (crossOrigin) {
      img.crossOrigin = crossOrigin;
    }
    img.onload = () => {
      if (settled) return;
      if (typeof img.decode === 'function') {
        img
          .decode()
          .catch(() => {})
          .finally(() => {
            finish(img.naturalWidth > 0 && img.naturalHeight > 0 ? img : null);
          });
      } else {
        finish(img.naturalWidth > 0 && img.naturalHeight > 0 ? img : null);
      }
    };
    img.onerror = () => finish(null);
    img.src = src;
  });
}

function blobToDataUrl(blob: Blob): Promise<string | null> {
  if (typeof FileReader === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === 'string' && reader.result.startsWith('data:') ? reader.result : null);
    };
    reader.onerror = () => resolve(null);
    try {
      reader.readAsDataURL(blob);
    } catch {
      resolve(null);
    }
  });
}

function toFastInvoiceThumbUrl(cleanUrl: string): string {
  try {
    const parsed = new URL(cleanUrl);
    if (
      parsed.hostname.endsWith('res.cloudinary.com') &&
      parsed.pathname.includes('/image/upload/') &&
      !/\.svg($|\?)/i.test(parsed.pathname)
    ) {
      const marker = '/image/upload/';
      const idx = parsed.pathname.indexOf(marker);
      const after = parsed.pathname.slice(idx + marker.length);
      if (after && !after.startsWith('w_') && !after.startsWith('c_')) {
        parsed.pathname = `${parsed.pathname.slice(0, idx + marker.length)}w_160,h_160,c_fill,f_jpg,q_auto/${after}`;
        return parsed.toString();
      }
    }
  } catch {
    // Ignore URL parse errors and return original
  }
  return cleanUrl;
}

function appendCorsCacheBuster(targetUrl: string): string {
  try {
    const parsed = new URL(targetUrl);
    parsed.searchParams.set('drpos_img', '1');
    return parsed.toString();
  } catch {
    return targetUrl;
  }
}

async function loadCanvasSafeProductImage(
  rawUrl: string,
  getAuthToken?: () => Promise<string | null>
): Promise<{ img: HTMLImageElement; objectUrlToRevoke?: string } | null> {
  let cleanUrl = resolveImageUrl(rawUrl).trim();
  if (!cleanUrl) return null;

  if (cleanUrl.startsWith('//')) {
    cleanUrl = `https:${cleanUrl}`;
  }

  if (cleanUrl.startsWith('data:') || cleanUrl.startsWith('blob:')) {
    const img = await loadImageElementFromSrc(cleanUrl, 5000);
    return img ? { img } : null;
  }

  const isRelativeSameOrigin =
    cleanUrl.startsWith('/') || cleanUrl.startsWith('./') || cleanUrl.startsWith('../');

  if (!isRelativeSameOrigin && !/^https?:\/\//i.test(cleanUrl)) {
    return null;
  }

  const tryFetchBlobImage = async (
    targetUrl: string,
    sameOrigin: boolean,
    headers?: Record<string, string>
  ): Promise<{ img: HTMLImageElement; objectUrlToRevoke?: string } | null> => {
    try {
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 12000);
      const res = await fetch(targetUrl, {
        method: 'GET',
        mode: sameOrigin ? 'same-origin' : 'cors',
        cache: 'no-store',
        headers,
        signal: controller.signal,
      }).finally(() => window.clearTimeout(timeoutId));
      if (!res.ok) return null;
      const blob = await res.blob();
      const mime = String(blob?.type || '').toLowerCase();
      if (
        !blob ||
        blob.size === 0 ||
        mime.includes('svg') ||
        mime.startsWith('text/') ||
        mime.includes('json')
      ) {
        return null;
      }

      const objectUrl = URL.createObjectURL(blob);
      const imgFromBlob = await loadImageElementFromSrc(objectUrl, 6000);
      if (imgFromBlob) {
        return { img: imgFromBlob, objectUrlToRevoke: objectUrl };
      }
      URL.revokeObjectURL(objectUrl);

      // Mobile Safari / WebKit standalone PWA fallback via Data URL
      if (blob.size <= 3 * 1024 * 1024) {
        const dataUrl = await blobToDataUrl(blob);
        if (dataUrl) {
          const imgFromData = await loadImageElementFromSrc(dataUrl, 6000);
          if (imgFromData) {
            return { img: imgFromData };
          }
        }
      }
      return null;
    } catch {
      return null;
    }
  };

  if (isRelativeSameOrigin) {
    return tryFetchBlobImage(cleanUrl, true);
  }

  const thumbUrl = toFastInvoiceThumbUrl(cleanUrl);
  const candidates = thumbUrl !== cleanUrl ? [thumbUrl, cleanUrl] : [cleanUrl];

  // 1. Direct CORS fetch (with cache:'no-store' so non-CORS cached <img> responses on Mobile Safari/Chrome never poison CORS)
  for (const candidate of candidates) {
    const direct = await tryFetchBlobImage(candidate, false);
    if (direct) return direct;
  }

  // 2. Fallback via <img crossOrigin="anonymous"> with cache-buster parameter
  for (const candidate of candidates) {
    const imgDirect = await loadImageElementFromSrc(appendCorsCacheBuster(candidate), 6000, 'anonymous');
    if (imgDirect) return { img: imgDirect };
  }

  // 3. Fallback via authenticated same-origin /api/image-proxy (handles http://, non-CORS hosts, and restrictive CDNs)
  if (getAuthToken) {
    const token = await getAuthToken().catch(() => null);
    if (token) {
      for (const candidate of candidates) {
        const proxied = await tryFetchBlobImage(
          `/api/image-proxy?url=${encodeURIComponent(candidate)}`,
          true,
          { Authorization: `Bearer ${token}` }
        );
        if (proxied) return proxied;
      }
    }
  }

  return null;
}

/**
 * Renders the DR-POS Receipt / Invoice to a crisp high-DPI HTML5 canvas
 * matching the selected thermal width ('58mm' | '70mm' | '80mm') and Master-Admin invoiceLanguage ('en' | 'kr' | 'kh').
 */
export async function downloadOrderInvoiceAsPng(
  order: Order,
  currency: CurrencyCode,
  paperWidth: '58mm' | '70mm' | '80mm' = '80mm',
  bluetoothOnly = false,
  options?: {
    hidePrices?: boolean;
    invoiceLanguage?: LanguageCode;
    productImages?: Record<string, string>;
    getAuthToken?: () => Promise<string | null>;
  }
): Promise<void> {
  const hidePrices = Boolean(options?.hidePrices);
  const copy = getInvoiceCopy(options?.invoiceLanguage || 'kr');
  const fontFamily =
    copy.lang === 'kh'
      ? '"Kantumruy Pro", "Figtree", "Noto Sans KR", sans-serif'
      : copy.lang === 'en'
      ? '"Figtree", "Noto Sans KR", "Kantumruy Pro", sans-serif'
      : '"Noto Sans KR", "Kantumruy Pro", "Figtree", sans-serif';

  const getItemImageUrl = (item: Order['items'][number]): string => {
    const map = options?.productImages;
    if (!map) return '';
    const byId = item.productId ? map[item.productId] : '';
    if (byId) {
      const resolved = resolveImageUrl(byId).trim();
      if (resolved) return resolved;
    }
    if (item.productName) {
      const byNormName = map[`name:${normalizeSaleKey(item.productName)}`];
      if (byNormName) {
        const resolved = resolveImageUrl(byNormName).trim();
        if (resolved) return resolved;
      }
      const byLowerName = map[`name:${item.productName.trim().toLowerCase()}`];
      if (byLowerName) {
        const resolved = resolveImageUrl(byLowerName).trim();
        if (resolved) return resolved;
      }
    }
    return '';
  };

  const loadedImagesMap = new Map<string, HTMLImageElement>();
  const objectUrlsToRevoke: string[] = [];

  try {
    const fontLoadPromise =
      typeof document !== 'undefined' && 'fonts' in document
        ? Promise.race([
            Promise.allSettled([
              document.fonts.ready,
              document.fonts.load(
                `400 11px ${
                  copy.lang === 'kh'
                    ? '"Kantumruy Pro"'
                    : copy.lang === 'en'
                    ? '"Figtree"'
                    : '"Noto Sans KR"'
                }`,
                copy.headerSubtitle + order.customerAddress
              ),
              document.fonts.load(
                `600 11px ${
                  copy.lang === 'kh'
                    ? '"Kantumruy Pro"'
                    : copy.lang === 'en'
                    ? '"Figtree"'
                    : '"Noto Sans KR"'
                }`,
                copy.addressLabel + copy.paymentStatusLabel
              ),
              document.fonts.load(
                `700 18px ${
                  copy.lang === 'kh'
                    ? '"Kantumruy Pro"'
                    : copy.lang === 'en'
                    ? '"Figtree"'
                    : '"Noto Sans KR"'
                }`,
                copy.headerTitle
              ),
            ]),
            new Promise<void>((resolve) => setTimeout(resolve, 1500)),
          ]).catch(() => {})
        : Promise.resolve();

    const uniqueImgUrls = !bluetoothOnly
      ? Array.from(new Set(order.items.map(getItemImageUrl).filter(Boolean)))
      : [];

    const imageLoadPromise =
      uniqueImgUrls.length > 0
        ? Promise.all(
            uniqueImgUrls.map(async (url) => {
              const loaded = await loadCanvasSafeProductImage(url, options?.getAuthToken);
              if (loaded) {
                loadedImagesMap.set(url, loaded.img);
                if (loaded.objectUrlToRevoke) {
                  objectUrlsToRevoke.push(loaded.objectUrlToRevoke);
                }
              }
            })
          )
        : Promise.resolve();

    await Promise.all([fontLoadPromise, imageLoadPromise]);

    const hasAnyItemThumb =
      !bluetoothOnly &&
      order.items.some((item) => {
        const u = getItemImageUrl(item);
        return Boolean(u && loadedImagesMap.has(u));
      });

    const width = paperWidth === '58mm' ? 320 : paperWidth === '70mm' ? 360 : 400;
    const padding = 22;
    const contentWidth = width - padding * 2;
    const lineStep = copy.lang === 'kh' ? 18 : 16;
    const thumbSize = paperWidth === '58mm' ? 34 : paperWidth === '70mm' ? 38 : 42;
    const thumbGap = 8;

    const renderReceipt = (
      ctx: CanvasRenderingContext2D,
      draw: boolean,
      canvasHeight = 0
    ): number => {
      // Always keep textAlign='left' and direction='ltr' to avoid iOS WebKit CoreText
      // alignment offset bugs when rendering Khmer / Korean / mixed webfonts onto Canvas.
      ctx.direction = 'ltr';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';

      if (draw) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, canvasHeight);

        ctx.strokeStyle = '#d4d4d4';
        ctx.lineWidth = 1;
        ctx.strokeRect(0.5, 0.5, width - 1, canvasHeight - 1);
      }

      let y = 32;

      const drawCenterText = (text: string, currY: number) => {
        if (!draw) return;
        const textW = getCanvasTextWidth(ctx, text);
        const x = Math.max(padding, Math.min(width - padding - textW, width / 2 - textW / 2));
        ctx.textAlign = 'left';
        ctx.fillText(text, x, currY);
      };

      const drawRightText = (text: string, currY: number, minX = padding) => {
        if (!draw) return;
        const textW = getCanvasTextWidth(ctx, text);
        const x = Math.max(minX, width - padding - textW);
        ctx.textAlign = 'left';
        ctx.fillText(text, x, currY);
      };

      const drawDashedDivider = (currY: number) => {
        if (!draw) return;
        ctx.save();
        ctx.beginPath();
        ctx.setLineDash([4, 3]);
        ctx.moveTo(padding, currY);
        ctx.lineTo(width - padding, currY);
        ctx.strokeStyle = '#a3a3a3';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
      };

      // Header
      ctx.font = `700 18px ${fontFamily}`;
      const titleLines = wrapCanvasText(ctx, copy.headerTitle, contentWidth);
      if (draw) {
        ctx.fillStyle = '#000000';
        titleLines.forEach((line, idx) => drawCenterText(line, y + idx * 22));
      }
      y += titleLines.length * 22 - 3;

      ctx.font = `400 11px ${fontFamily}`;
      const subtitleLines = wrapCanvasText(ctx, copy.headerSubtitle, contentWidth);
      if (draw) {
        ctx.fillStyle = '#525252';
        subtitleLines.forEach((line, idx) => drawCenterText(line, y + idx * lineStep));
      }
      y += subtitleLines.length * lineStep - 2;

      drawDashedDivider(y);
      y += 18;

      // Order Metadata Rows
      const drawInfoRow = (label: string, value: string, valueFontWeight = 400) => {
        ctx.font = `600 11px ${fontFamily}`;
        const labelW = getCanvasTextWidth(ctx, label);
        const minGap = 10;
        const availRightW = contentWidth - labelW - minGap;

        if (availRightW >= 96) {
          ctx.font = `${valueFontWeight} 11px ${fontFamily}`;
          const valLines = wrapCanvasText(ctx, value || '-', availRightW);
          if (draw) {
            ctx.fillStyle = '#000000';
            ctx.font = `600 11px ${fontFamily}`;
            ctx.fillText(label, padding, y);

            ctx.font = `${valueFontWeight} 11px ${fontFamily}`;
            valLines.forEach((line, idx) => {
              drawRightText(line, y + idx * lineStep, padding + labelW + minGap);
            });
          }
          y += valLines.length * lineStep + 2;
        } else {
          ctx.font = `${valueFontWeight} 11px ${fontFamily}`;
          const valLines = wrapCanvasText(ctx, value || '-', contentWidth - 8);
          if (draw) {
            ctx.fillStyle = '#000000';
            ctx.font = `600 11px ${fontFamily}`;
            ctx.fillText(label, padding, y);

            ctx.font = `${valueFontWeight} 11px ${fontFamily}`;
            valLines.forEach((line, idx) => {
              ctx.fillText(line, padding + 8, y + (idx + 1) * lineStep);
            });
          }
          y += (valLines.length + 1) * lineStep + 2;
        }
      };

      drawInfoRow(copy.orderNumberLabel, order.orderNumber, 500);
      drawInfoRow(copy.dateTimeLabel, `${order.date} ${order.time}`);
      drawInfoRow(copy.customerNameLabel, order.customerName);
      drawInfoRow(copy.phoneLabel, order.customerPhone || '-');
      drawInfoRow(copy.addressLabel, order.customerAddress || '-');
      drawInfoRow(copy.storeGroupLabel, `${order.storeName || '-'} / ${order.groupName || '-'}`);
      drawInfoRow(copy.staffLabel, order.staffName || '-');

      if (!bluetoothOnly) {
        // Items Section Divider & Table Header
        y += 4;
        drawDashedDivider(y);
        y += 18;

        ctx.font = `700 11px ${fontFamily}`;
        const amountHdrW = hidePrices ? 0 : getCanvasTextWidth(ctx, copy.amountHeader);
        if (draw) {
          ctx.fillStyle = '#000000';
          ctx.fillText(copy.itemQtyHeader, padding, y);
          if (!hidePrices) {
            drawRightText(copy.amountHeader, y, padding + contentWidth - amountHdrW - 4);
          }
        }
        y += 19;

        // Items List (with product image thumbnails when available)
        order.items.forEach((item, itemIdx) => {
          const priceText = hidePrices ? '' : formatMoney(item.unitPrice * item.quantity, currency);
          ctx.font = `500 11px ${fontFamily}`;
          const priceWidth = hidePrices ? 0 : getCanvasTextWidth(ctx, priceText);

          if (hasAnyItemThumb) {
            const textStartX = padding + thumbSize + thumbGap;
            const availTitleW = hidePrices
              ? Math.max(84, contentWidth - thumbSize - thumbGap)
              : Math.max(72, contentWidth - thumbSize - thumbGap - priceWidth - 10);

            ctx.font = `400 11px ${fontFamily}`;
            const titleLines = wrapCanvasText(
              ctx,
              `${item.productName} × ${item.quantity}`,
              availTitleW
            );
            const textBlockH = titleLines.length * lineStep;
            const rowH = Math.max(thumbSize, textBlockH);
            const rowTopY = y - 11;
            const textOffsetY =
              textBlockH < thumbSize ? Math.round((thumbSize - textBlockH) / 2) + 2 : 0;

            if (draw) {
              const imgUrl = getItemImageUrl(item);
              const imgEl = imgUrl ? loadedImagesMap.get(imgUrl) : undefined;

              ctx.save();
              drawInvoiceRoundedRect(ctx, padding, rowTopY, thumbSize, thumbSize, 5);
              ctx.fillStyle = '#f8fafc';
              ctx.fill();
              if (imgEl && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
                ctx.clip();
                const coverScale = Math.max(
                  thumbSize / imgEl.naturalWidth,
                  thumbSize / imgEl.naturalHeight
                );
                const dw = imgEl.naturalWidth * coverScale;
                const dh = imgEl.naturalHeight * coverScale;
                const dx = padding + (thumbSize - dw) / 2;
                const dy = rowTopY + (thumbSize - dh) / 2;
                ctx.drawImage(imgEl, dx, dy, dw, dh);
                ctx.restore();
              } else {
                ctx.restore();
                // Subtle placeholder camera outline for items without image
                ctx.save();
                ctx.strokeStyle = '#cbd5e1';
                ctx.lineWidth = 1.2;
                const cx = padding + thumbSize / 2;
                const cy = rowTopY + thumbSize / 2;
                ctx.strokeRect(cx - 7, cy - 5, 14, 10);
                ctx.beginPath();
                ctx.arc(cx, cy, 2.4, 0, Math.PI * 2);
                ctx.stroke();
                ctx.restore();
              }

              // Crisp hairline frame around thumbnail
              ctx.save();
              drawInvoiceRoundedRect(ctx, padding, rowTopY, thumbSize, thumbSize, 5);
              ctx.strokeStyle = '#cbd5e1';
              ctx.lineWidth = 1;
              ctx.stroke();
              ctx.restore();

              ctx.fillStyle = '#000000';
              ctx.font = `400 11px ${fontFamily}`;
              titleLines.forEach((line, idx) => {
                ctx.fillText(line, textStartX, y + textOffsetY + idx * lineStep);
              });

              if (!hidePrices) {
                ctx.font = `500 11px ${fontFamily}`;
                drawRightText(priceText, y + textOffsetY, textStartX + availTitleW + 6);
              }

              if (itemIdx < order.items.length - 1) {
                ctx.save();
                ctx.strokeStyle = '#f1f5f9';
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(padding, rowTopY + rowH + 4);
                ctx.lineTo(width - padding, rowTopY + rowH + 4);
                ctx.stroke();
                ctx.restore();
              }
            }

            y += rowH + 8;
          } else {
            const maxTitleWidth = hidePrices
              ? contentWidth
              : Math.max(96, contentWidth - priceWidth - 12);

            ctx.font = `400 11px ${fontFamily}`;
            const titleLines = wrapCanvasText(
              ctx,
              `${item.productName} × ${item.quantity}`,
              maxTitleWidth
            );

            if (draw) {
              ctx.fillStyle = '#000000';
              ctx.font = `400 11px ${fontFamily}`;
              titleLines.forEach((line, idx) => {
                ctx.fillText(line, padding, y + idx * lineStep);
              });

              if (!hidePrices) {
                ctx.font = `500 11px ${fontFamily}`;
                drawRightText(priceText, y, padding + maxTitleWidth + 6);
              }
            }
            y += titleLines.length * lineStep + 3;
          }
        });
      }

      y += 3;
      drawDashedDivider(y);
      y += 18;

      // Totals & Payment Status
      if (!hidePrices && !bluetoothOnly && (order.discountAmount || 0) > 0) {
        const subtotal =
          order.subtotalAmount ??
          order.items.reduce((s, it) => s + it.unitPrice * it.quantity, 0);

        ctx.font = `400 11px ${fontFamily}`;
        const subLabelW = getCanvasTextWidth(ctx, copy.subtotalLabel);
        if (draw) {
          ctx.fillStyle = '#525252';
          ctx.fillText(copy.subtotalLabel, padding, y);
          drawRightText(formatMoney(subtotal, currency), y, padding + subLabelW + 8);
        }
        y += lineStep + 2;

        const colonSuffix = copy.lang === 'kh' ? '៖' : ':';
        const discountLabel =
          order.discountType === 'percent' && order.discountValue
            ? `${copy.discountLabel} (${order.discountValue}%)${colonSuffix}`
            : `${copy.discountLabel}${colonSuffix}`;
        ctx.font = `600 11px ${fontFamily}`;
        const discLabelW = getCanvasTextWidth(ctx, discountLabel);
        if (draw) {
          ctx.fillStyle = '#b91c1c';
          ctx.fillText(discountLabel, padding, y);
          drawRightText(
            `-${formatMoney(order.discountAmount || 0, currency)}`,
            y,
            padding + discLabelW + 8
          );
        }
        y += lineStep + 3;
      }

      if (!hidePrices) {
        ctx.font = `700 14px ${fontFamily}`;
        const totalLabelW = getCanvasTextWidth(ctx, copy.totalAmountLabel);
        if (draw) {
          ctx.fillStyle = '#000000';
          ctx.fillText(copy.totalAmountLabel, padding, y);
          drawRightText(formatMoney(order.totalAmount, currency), y, padding + totalLabelW + 8);
        }
        y += 21;
      }

      ctx.font = `600 11px ${fontFamily}`;
      const payLabelW = getCanvasTextWidth(ctx, copy.paymentStatusLabel);
      if (draw) {
        ctx.fillStyle = '#000000';
        ctx.fillText(copy.paymentStatusLabel, padding, y);
        ctx.font = `700 11px ${fontFamily}`;
        drawRightText(
          order.paymentStatus === 'paid' ? copy.paidLabel : copy.unpaidLabel,
          y,
          padding + payLabelW + 8
        );
      }
      y += lineStep + 2;

      if (!bluetoothOnly && order.dueDate) {
        ctx.font = `600 11px ${fontFamily}`;
        const dueLabelW = getCanvasTextWidth(ctx, copy.dueDateLabel);
        if (draw) {
          ctx.fillStyle = '#000000';
          ctx.fillText(copy.dueDateLabel, padding, y);
          ctx.font = `400 11px ${fontFamily}`;
          drawRightText(order.dueDate, y, padding + dueLabelW + 8);
        }
        y += lineStep + 2;
      }

      if (!bluetoothOnly && order.note) {
        ctx.font = `600 11px ${fontFamily}`;
        const prefixW = getCanvasTextWidth(ctx, copy.notePrefix);
        ctx.font = `400 11px ${fontFamily}`;
        const firstLineMaxW = Math.max(80, contentWidth - prefixW);
        const rawNoteLines = wrapCanvasText(ctx, order.note, contentWidth);
        // Ensure line 0 fits beside bold notePrefix
        const firstChunks = wrapCanvasText(ctx, rawNoteLines[0] || '', firstLineMaxW);
        const noteLines = [...firstChunks, ...rawNoteLines.slice(1)];

        if (draw) {
          ctx.fillStyle = '#000000';
          noteLines.forEach((line, idx) => {
            if (idx === 0) {
              ctx.font = `600 11px ${fontFamily}`;
              ctx.fillText(copy.notePrefix, padding, y);
              ctx.font = `400 11px ${fontFamily}`;
              ctx.fillText(line, padding + prefixW, y);
            } else {
              ctx.font = `400 11px ${fontFamily}`;
              ctx.fillText(line, padding, y + idx * lineStep);
            }
          });
        }
        y += noteLines.length * lineStep + 2;
      }

      // Footer
      y += 6;
      drawDashedDivider(y);
      y += 18;

      ctx.font = `400 10px ${fontFamily}`;
      const footerLines = wrapCanvasText(ctx, copy.footerText, contentWidth);
      if (draw) {
        ctx.fillStyle = '#525252';
        footerLines.forEach((line, idx) => drawCenterText(line, y + idx * 14));
      }
      y += footerLines.length * 14 + 6;

      return y;
    };

    // Pass 1: Measure exact height without cutting off any items/notes/addresses
    const measureCanvas = document.createElement('canvas');
    measureCanvas.width = width;
    measureCanvas.height = 32;
    const measureCtx = measureCanvas.getContext('2d');
    if (!measureCtx) return;
    const exactHeight = renderReceipt(measureCtx, false);

    // Pass 2: Render crisp high-DPI receipt image safely within mobile canvas limits
    const rawScale = Math.min(3, Math.max(2, Math.ceil(window.devicePixelRatio || 2)));
    const maxSafeDim = 4096;
    const scale =
      exactHeight * rawScale > maxSafeDim ? Math.max(1.5, maxSafeDim / exactHeight) : rawScale;

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(exactHeight * scale);

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(scale, scale);
    renderReceipt(ctx, true, exactHeight);

    // Trigger reliable PNG download via Blob URL (with DataURL fallback)
    const fileName = `DR-POS_Invoice_${order.orderNumber}_${order.date}.png`;
    const triggerDownload = (href: string, revokeAfter = false) => {
      const link = document.createElement('a');
      link.download = fileName;
      link.href = href;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      if (revokeAfter) {
        window.setTimeout(() => URL.revokeObjectURL(href), 4000);
      }
    };

    await new Promise<void>((resolve) => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((blob) => {
          if (blob) {
            triggerDownload(URL.createObjectURL(blob), true);
          } else {
            triggerDownload(canvas.toDataURL('image/png'));
          }
          resolve();
        }, 'image/png');
      } else {
        triggerDownload(canvas.toDataURL('image/png'));
        resolve();
      }
    });
  } finally {
    for (const objUrl of objectUrlsToRevoke) {
      try {
        URL.revokeObjectURL(objUrl);
      } catch {
        // Ignore revoke errors
      }
    }
  }
}

