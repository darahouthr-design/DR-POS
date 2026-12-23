import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  Bell,
  CheckCircle2,
  LogOut,
  Menu,
  Send,
  User as UserIcon,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { deleteUser, onAuthStateChanged, signOut, type User } from 'firebase/auth';
import { auth, setOrLinkCurrentAdminPassword } from './firebase';
import {
  addProblemCustomerFs,
  addStockLogFs,
  createOrderFs,
  deleteAccountWorkspaceFs,
  deleteOrderFs,
  deleteOrdersNoRestoreFs,
  deletePriceRecordFs,
  deleteProblemCustomerFs,
  deleteProductFs,
  deleteStaffFs,
  fetchLatestWorkspaceSaleProfilesFromServer,
  isTimestampExpired,
  logSaleActivityFs,
  markSalePresenceOfflineFs,
  purgeExpiredActivityLogsFs,
  purgeExpiredStockLogsFs,
  purgeNonManagementFirestoreDataFs,
  pushWarehouseMirrorToServer,
  reorderProductsFs,
  savePriceRecordFs,
  saveProductFs,
  saveStaffFs,
  subscribeToSaleActivityLogs,
  subscribeToSalePresence,
  subscribeToWorkspace,
  updateOrderFs,
  updateProductImageFs,
  updateSalePreferencesFs,
  updateSettingsFs,
  updateWorkspaceLicenseFs,
  upsertSalePresenceFs,
  type WorkspaceCollectionReadiness,
  type WorkspaceSubscription,
} from './services/firestoreWorkspace';
import { isSupabaseConfiguredOnServer } from './services/supabasePartitionClient';
import {
  clearRolePref,
  consumePendingOperatorEmail,
  consumePendingRolePref,
  loadOperatorEmailPref,
  loadRolePref,
  saveOperatorEmailPref,
  saveRolePref,
  setExternalAuthError,
  SUB_ADMIN_EXTERNAL_BLOCK_ERROR,
  WAREHOUSE_MANAGER_EXTERNAL_BLOCK_ERROR,
  type StoredRolePref,
} from './utils/authPrefs';
import {
  clearWorkspaceBootSnapshot,
  loadWorkspaceBootSnapshot,
  saveWorkspaceBootSnapshot,
} from './utils/workspaceBootCache';
import {
  checkEmailAuthGate,
  checkPendingMasterPasswordSyncApi,
  DEFAULT_TELEGRAM_URL,
  isWorkspaceExpired,
  syncMasterPasswordToVaultApi,
  syncWorkspaceLicenseWithServer,
} from './services/developerLicense';
import { APP_LOGO_URL, DrPosLogo, Icon3D, type Icon3DName } from './components/Icon3D';
import { NetworkSpeedSignal } from './components/NetworkSpeedSignal';
import { LicenseCountdown } from './components/LicenseCountdown';

function lazyWithRetry<T extends React.ComponentType<any>>(
  importer: () => Promise<{ default: T }>
): React.LazyExoticComponent<T> {
  return React.lazy(async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await importer();
      } catch (err) {
        lastError = err;
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
        }
      }
    }
    throw lastError;
  });
}

const AuthGate = lazyWithRetry(() =>
  import('./components/AuthGate').then((m) => ({ default: m.AuthGate }))
);

const DashboardView = lazyWithRetry(() =>
  import('./components/DashboardView').then((m) => ({ default: m.DashboardView }))
);
const PosView = lazyWithRetry(() =>
  import('./components/PosView').then((m) => ({ default: m.PosView }))
);
const OrdersView = lazyWithRetry(() =>
  import('./components/OrdersView').then((m) => ({ default: m.OrdersView }))
);
const ProductsView = lazyWithRetry(() =>
  import('./components/ProductsView').then((m) => ({ default: m.ProductsView }))
);
const AnalyticsView = lazyWithRetry(() =>
  import('./components/OperationsViews').then((m) => ({ default: m.AnalyticsView }))
);
const DuePaymentsView = lazyWithRetry(() =>
  import('./components/OperationsViews').then((m) => ({ default: m.DuePaymentsView }))
);
const PriceRecordView = lazyWithRetry(() =>
  import('./components/OperationsViews').then((m) => ({ default: m.PriceRecordView }))
);
const ProblemCustomersView = lazyWithRetry(() =>
  import('./components/OperationsViews').then((m) => ({ default: m.ProblemCustomersView }))
);
const StaffInfoView = lazyWithRetry(() =>
  import('./components/OperationsViews').then((m) => ({ default: m.StaffInfoView }))
);
const StockLogView = lazyWithRetry(() =>
  import('./components/OperationsViews').then((m) => ({ default: m.StockLogView }))
);
const TrackStaffView = lazyWithRetry(() =>
  import('./components/OperationsViews').then((m) => ({ default: m.TrackStaffView }))
);
const AboutView = lazyWithRetry(() =>
  import('./components/SettingsAndAboutViews').then((m) => ({ default: m.AboutView }))
);
const PrivacyPolicyView = lazyWithRetry(() =>
  import('./components/SettingsAndAboutViews').then((m) => ({ default: m.PrivacyPolicyView }))
);
const SettingsView = lazyWithRetry(() =>
  import('./components/SettingsAndAboutViews').then((m) => ({ default: m.SettingsView }))
);
import { Button, ImageZoomModal, Surface } from './components/ui';
import { AppBootSplash, type BootStage } from './components/AppBootSplash';
import { DatabaseProgressBar } from './components/DatabaseProgressBar';
import { SaleMobileHome } from './components/SaleMobileHome';
import { PushAlertControlCard } from './components/PushAlertControlCard';
import { useIsDesktopDevice } from './utils/device';
import {
  dismissPushBannerSession,
  getPushCapabilities,
  isPushBannerDismissed,
  notifyNewOrderPushApi,
  sendTestOrderPushApi,
  subscribeDeviceToOrderPush,
  unsubscribeDeviceFromOrderPush,
  type PushUiState,
} from './services/pushNotificationsClient';
import {
  formatMoney,
  getCurrencyMeta,
  normalizeCurrencyCode,
  normalizeInvoiceLanguageCode,
  normalizeSaleKey,
  playNewOrderNotification,
  primeNewOrderNotificationAudio,
  resolveAdminCurrency,
  resolveAdminInvoiceLanguage,
  sanitizeAdminCurrenciesMap,
  sanitizeAdminInvoiceLanguagesMap,
  todayLocalISO,
} from './utils/helpers';
import { TRANSLATIONS } from './utils/i18n';
import { LanguageProvider } from './utils/i18nContext';
import type {
  AdminProfile,
  AuthSession,
  CurrencyCode,
  LanguageCode,
  PageId,
  PriceTier,
  ProblemCustomer,
  Product,
  SaleActivityActionType,
  SaleActivityLog,
  SalePresence,
  SaleProfile,
  SaleUserPreferences,
  StaffMember,
  WarehouseManagerProfile,
  WorkspaceData,
  WorkspacePaginationState,
  WorkspaceSettings,
} from './types';

const PRESENCE_DEVICE_KEY = 'drpos_presence_device_id_v1';
const PRESENCE_ID_STORAGE_KEY = 'drpos_sale_presence_id';
const PRESENCE_LOGIN_STORAGE_KEY = 'drpos_sale_logged_in_at';
const PRESENCE_OWNER_STORAGE_KEY = 'drpos_sale_presence_owner';

function hashSaleKeyAscii(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

const SALE_PREFS_STORAGE_PREFIX = 'drpos_sale_prefs_v1_';

function getSalePrefsStorageKey(uid: string, saleName: string): string {
  const saleKey = normalizeSaleKey(saleName);
  if (!uid || !saleKey) return '';
  return `${SALE_PREFS_STORAGE_PREFIX}${uid}_${hashSaleKeyAscii(saleKey)}`;
}

function sanitizeSalePrefs(raw: unknown): SaleUserPreferences | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const out: SaleUserPreferences = {};
  if (typeof obj.darkMode === 'boolean') out.darkMode = obj.darkMode;
  if (typeof obj.soundEnabled === 'boolean') out.soundEnabled = obj.soundEnabled;
  if (obj.language === 'kh' || obj.language === 'en' || obj.language === 'kr') {
    out.language = obj.language;
  }
  if (typeof obj.updatedAt === 'string' && obj.updatedAt) {
    out.updatedAt = obj.updatedAt;
  }
  return out;
}

function loadSalePrefsFromStorage(uid: string, saleName: string): SaleUserPreferences | null {
  const key = getSalePrefsStorageKey(uid, saleName);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return sanitizeSalePrefs(JSON.parse(raw));
  } catch {
    return null;
  }
}

function saveSalePrefsToStorage(uid: string, saleName: string, prefs: SaleUserPreferences): void {
  const key = getSalePrefsStorageKey(uid, saleName);
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(prefs));
  } catch {
    // Ignore storage access restrictions
  }
}

const WAREHOUSE_PREFS_STORAGE_PREFIX = 'drpos_wh_prefs_v1_';

function getWarehousePrefsStorageKey(uid: string): string {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return '';
  return `${WAREHOUSE_PREFS_STORAGE_PREFIX}${cleanUid}`;
}

function loadWarehousePrefsFromStorage(uid: string): SaleUserPreferences | null {
  const key = getWarehousePrefsStorageKey(uid);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return sanitizeSalePrefs(JSON.parse(raw));
  } catch {
    return null;
  }
}

function saveWarehousePrefsToStorage(uid: string, prefs: SaleUserPreferences): void {
  const key = getWarehousePrefsStorageKey(uid);
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(prefs));
  } catch {
    // Ignore storage access restrictions
  }
}

function getOrCreateStableDeviceId(): string {
  const randomId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.replace(
    /[^a-zA-Z0-9]/g,
    ''
  );
  try {
    const existing = localStorage.getItem(PRESENCE_DEVICE_KEY);
    if (existing && /^[a-zA-Z0-9]{6,40}$/.test(existing)) {
      return existing;
    }
    localStorage.setItem(PRESENCE_DEVICE_KEY, randomId);
    return randomId;
  } catch {
    return randomId;
  }
}

function clearSalePresenceSessionKeys() {
  try {
    sessionStorage.removeItem(PRESENCE_ID_STORAGE_KEY);
    sessionStorage.removeItem(PRESENCE_LOGIN_STORAGE_KEY);
    sessionStorage.removeItem(PRESENCE_OWNER_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

function getOrCreateTabSalePresence(ownerTag: string): { presenceId: string; loggedInAt: string } {
  const nowIso = new Date().toISOString();
  const deviceId = getOrCreateStableDeviceId();
  const stablePresenceId = `sale_${deviceId}_${hashSaleKeyAscii(ownerTag)}`.slice(0, 120);
  try {
    const existingOwner = sessionStorage.getItem(PRESENCE_OWNER_STORAGE_KEY);
    const existingLogin = sessionStorage.getItem(PRESENCE_LOGIN_STORAGE_KEY);
    if (existingOwner === ownerTag && existingLogin) {
      sessionStorage.setItem(PRESENCE_ID_STORAGE_KEY, stablePresenceId);
      return {
        presenceId: stablePresenceId,
        loggedInAt: existingLogin,
      };
    }
    sessionStorage.setItem(PRESENCE_OWNER_STORAGE_KEY, ownerTag);
    sessionStorage.setItem(PRESENCE_ID_STORAGE_KEY, stablePresenceId);
    sessionStorage.setItem(PRESENCE_LOGIN_STORAGE_KEY, nowIso);
    return { presenceId: stablePresenceId, loggedInAt: nowIso };
  } catch {
    return { presenceId: stablePresenceId, loggedInAt: nowIso };
  }
}

function detectPresenceDeviceType(): string {
  if (typeof window === 'undefined') return 'desktop';
  if (window.innerWidth < 768) return 'mobile';
  if (window.innerWidth < 1024) return 'tablet';
  return 'desktop';
}

const NAV_ITEMS: Array<{ id: PageId; icon: Icon3DName }> = [
  { id: 'dashboard', icon: 'dashboard' },
  { id: 'pos', icon: 'pos' },
  { id: 'orders', icon: 'orders' },
  { id: 'products', icon: 'products' },
  { id: 'track-staff', icon: 'track-staff' },
  { id: 'analytics', icon: 'analytics' },
  { id: 'problem-customers', icon: 'problem-customers' },
  { id: 'due-payments', icon: 'due-payments' },
  { id: 'staff-info', icon: 'staff-info' },
  { id: 'price-record', icon: 'price-record' },
  { id: 'stock-log', icon: 'stock-log' },
  { id: 'settings', icon: 'settings' },
  { id: 'privacy-policy', icon: 'privacy-policy' },
  { id: 'about', icon: 'about' },
];

const SALE_ALLOWED_PAGES: PageId[] = [
  'dashboard',
  'pos',
  'orders',
  'products',
  'price-record',
  'due-payments',
  'settings',
  'privacy-policy',
  'about',
];

const WAREHOUSE_ALLOWED_PAGES: PageId[] = [
  'products',
  'orders',
  'settings',
  'privacy-policy',
  'about',
];

const EMPTY_COLLECTION_READINESS: WorkspaceCollectionReadiness = {
  products: false,
  orders: false,
  staff: false,
  priceRecords: false,
  stockLogs: false,
  problemCustomers: false,
};

const PAGE_DB_DEPS: Record<PageId, Array<keyof WorkspaceCollectionReadiness>> = {
  dashboard: ['orders', 'products'],
  pos: ['products', 'orders', 'problemCustomers', 'staff'],
  orders: ['orders', 'products'],
  products: ['products'],
  'track-staff': ['orders', 'staff'],
  analytics: ['orders'],
  'due-payments': ['orders'],
  'problem-customers': ['problemCustomers', 'orders'],
  'staff-info': ['staff'],
  'price-record': ['priceRecords'],
  'stock-log': ['stockLogs', 'products'],
  settings: ['staff'],
  'privacy-policy': [],
  about: [],
};

export function App() {
  const isDesktop = useIsDesktopDevice();
  const [initializing, setInitializing] = useState<boolean>(true);
  const [bootStage, setBootStage] = useState<BootStage>('auth');
  const [splashDismissed, setSplashDismissed] = useState<boolean>(false);
  const [collectionsLoaded, setCollectionsLoaded] = useState<WorkspaceCollectionReadiness>(
    EMPTY_COLLECTION_READINESS
  );
  const [usedBootCache, setUsedBootCache] = useState<boolean>(false);
  const [dbCardHolding, setDbCardHolding] = useState<boolean>(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [operatorEmailState, setOperatorEmailState] = useState<string>('');
  const [roleState, setRoleState] = useState<StoredRolePref>({ role: 'admin' });
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [problemCustomers, setProblemCustomers] = useState<ProblemCustomer[]>([]);
  const [activePage, setActivePage] = useState<PageId>('dashboard');
  const [saleMobileView, setSaleMobileView] = useState<'home' | 'page'>('home');

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [bellOpen, setBellOpen] = useState(false);
  const [saleSwitchOpen, setSaleSwitchOpen] = useState(false);
  const [apiError, setApiError] = useState('');
  const [firestoreSyncErrorKind, setFirestoreSyncErrorKind] = useState<
    'none' | 'quota' | 'permission' | 'transient'
  >('none');
  const [firestoreSyncHalted, setFirestoreSyncHalted] = useState(false);
  const [operationalBackend, setOperationalBackend] = useState<'supabase' | 'firestore'>('firestore');
  const operationalSyncHalted = firestoreSyncHalted && operationalBackend !== 'supabase';
  const [pagination, setPagination] = useState<WorkspacePaginationState>({
    hasMoreOrders: false,
    hasMoreStockLogs: false,
  });
  const [loadingMoreOrders, setLoadingMoreOrders] = useState(false);
  const [loadingSaleOrders, setLoadingSaleOrders] = useState(false);
  const [loadingMoreStockLogs, setLoadingMoreStockLogs] = useState(false);
  const [licenseClockTick, setLicenseClockTick] = useState(0);
  const [todayDateKey, setTodayDateKey] = useState(() => todayLocalISO());
  const [salePresenceList, setSalePresenceList] = useState<SalePresence[]>([]);
  const [saleActivityLogs, setSaleActivityLogs] = useState<SaleActivityLog[]>([]);
  const [loadingActivityLogs, setLoadingActivityLogs] = useState<boolean>(false);
  const [autoClearedStockCount, setAutoClearedStockCount] = useState<number | null>(null);
  const [autoClearedActivityCount, setAutoClearedActivityCount] = useState<number | null>(null);
  const [isNetworkOnline, setIsNetworkOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [salePrefsState, setSalePrefsState] = useState<{
    key: string;
    prefs: SaleUserPreferences;
  } | null>(null);
  const [warehousePrefsState, setWarehousePrefsState] = useState<{
    key: string;
    prefs: SaleUserPreferences;
  } | null>(null);

  // Image Zoom Lightbox state
  const [zoomState, setZoomState] = useState<{ url: string | null; title: string }>({
    url: null,
    title: '',
  });
  const [pushState, setPushState] = useState<PushUiState>(() => {
    const caps = getPushCapabilities();
    if (caps.requiresIOSInstall) return 'ios-install-required';
    if (!caps.supported) return 'unsupported';
    if (caps.permission === 'denied') return 'permission-denied';
    if (caps.permission === 'granted') return 'active';
    return 'permission-default';
  });
  const [pushBannerDismissed, setPushBannerDismissed] = useState<boolean>(() =>
    isPushBannerDismissed()
  );
  const pendingLaunchVoiceOrderRef = useRef<string | null>(null);

  const wsSubRef = useRef<WorkspaceSubscription | null>(null);
  const notifiedOrderIdsRef = useRef<Set<string>>(new Set());
  const soundEnabledRef = useRef<boolean>(true);
  const langRef = useRef<'kh' | 'en' | 'kr'>('kh');
  const activeRoleRef = useRef<StoredRolePref>({ role: 'admin' });
  const activeAdminEmailRef = useRef<string>('');
  const activePageRef = useRef<PageId>('dashboard');
  const activeSalePresenceRef = useRef<{ uid: string; presenceId: string } | null>(null);
  const latestWorkspaceRef = useRef<WorkspaceData | null>(null);
  const licenseSyncSeqRef = useRef(0);
  const deletingAccountRef = useRef(false);
  const saleVerifyInFlightRef = useRef<string | null>(null);
  const serverVerifiedSaleProfilesRef = useRef<SaleProfile[] | null>(null);
  const stockPurgeInFlightRef = useRef(false);
  const stockPurgeLastRunRef = useRef(0);
  const activityPurgeInFlightRef = useRef(false);
  const activityPurgeLastRunRef = useRef(0);
  const bootCacheSavedAtRef = useRef(0);
  const lastLicenseSyncAtRef = useRef(0);
  const hasTrustedSettingsRef = useRef(false);
  const mobileNavRef = useRef<HTMLElement | null>(null);
  const mobileNavObserverRef = useRef<ResizeObserver | null>(null);

  const setMobileNavEl = useCallback((el: HTMLElement | null) => {
    mobileNavRef.current = el;
    if (mobileNavObserverRef.current) {
      mobileNavObserverRef.current.disconnect();
      mobileNavObserverRef.current = null;
    }
    const syncNavHeight = () => {
      const node = mobileNavRef.current;
      const h = node ? Math.ceil(node.getBoundingClientRect().height) : 0;
      if (h > 0) {
        document.documentElement.style.setProperty('--mobile-nav-height', `${h}px`);
      } else {
        document.documentElement.style.removeProperty('--mobile-nav-height');
      }
    };
    syncNavHeight();
    if (el && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(syncNavHeight);
      ro.observe(el);
      mobileNavObserverRef.current = ro;
    }
  }, []);

  useEffect(() => {
    activeRoleRef.current = roleState;
  }, [roleState]);

  useEffect(() => {
    activePageRef.current = activePage;
  }, [activePage]);

  useEffect(() => {
    latestWorkspaceRef.current = workspace;
  }, [workspace]);

  // Unlock & preload custom new-order voice audio on user interaction & tab resume (iOS/Android autoplay policies)
  useEffect(() => {
    let unlocked = false;
    const handleUnlockGesture = () => {
      primeNewOrderNotificationAudio();
      if (!unlocked) {
        unlocked = true;
        if (pendingLaunchVoiceOrderRef.current !== null) {
          const pendingNum = pendingLaunchVoiceOrderRef.current;
          pendingLaunchVoiceOrderRef.current = null;
          playNewOrderNotification(soundEnabledRef.current, pendingNum || undefined, langRef.current);
        }
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        primeNewOrderNotificationAudio();
      }
    };
    window.addEventListener('pointerdown', handleUnlockGesture, { passive: true });
    window.addEventListener('touchstart', handleUnlockGesture, { passive: true });
    window.addEventListener('keydown', handleUnlockGesture, { passive: true });
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pointerdown', handleUnlockGesture);
      window.removeEventListener('touchstart', handleUnlockGesture);
      window.removeEventListener('keydown', handleUnlockGesture);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  // Handle Service Worker push messages & notification-click deep-link (?openOrders=1&playOrderVoice=1)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('openOrders') === '1') {
        setActivePage('orders');
        if (activeRoleRef.current.role === 'sale') {
          setSaleMobileView('page');
        }
      }
      if (params.get('playOrderVoice') === '1') {
        const orderNumber = params.get('orderNumber') || '';
        pendingLaunchVoiceOrderRef.current = orderNumber;
        playNewOrderNotification(soundEnabledRef.current, orderNumber || undefined, langRef.current);
      }
      if (params.has('openOrders') || params.has('playOrderVoice') || params.has('orderNumber') || params.has('orderId')) {
        params.delete('openOrders');
        params.delete('playOrderVoice');
        params.delete('orderNumber');
        params.delete('orderId');
        const nextQuery = params.toString();
        const cleanUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
        window.history.replaceState(window.history.state, '', cleanUrl);
      }
    } catch {
      // Ignore query cleanup failures
    }

    if (!('serviceWorker' in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const msg = event.data as
        | {
            type?: string;
            payload?: { orderId?: string; orderNumber?: string; lang?: LanguageCode; openOrders?: boolean };
          }
        | undefined;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'DRPOS_NEW_ORDER_PUSH') {
        const ordId = String(msg.payload?.orderId || '').trim();
        if (ordId && notifiedOrderIdsRef.current.has(ordId)) return;
        if (ordId) notifiedOrderIdsRef.current.add(ordId);
        playNewOrderNotification(
          soundEnabledRef.current,
          msg.payload?.orderNumber || undefined,
          msg.payload?.lang || langRef.current
        );
      } else if (msg.type === 'DRPOS_PLAY_ORDER_VOICE') {
        if (msg.payload?.openOrders) {
          setActivePage('orders');
          if (activeRoleRef.current.role === 'sale') {
            setSaleMobileView('page');
          }
        }
        playNewOrderNotification(
          true,
          msg.payload?.orderNumber || undefined,
          msg.payload?.lang || langRef.current
        );
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener('message', onSwMessage);
    };
  }, []);

  const isSaleMobileMode = roleState.role === 'sale' && !isDesktop;

  useEffect(() => {
    if (roleState.role === 'sale') {
      setSaleMobileView('home');
    }
  }, [roleState.role, roleState.saleName, firebaseUser?.uid]);

  useEffect(() => {
    if (!isSaleMobileMode) return;
    document.documentElement.style.removeProperty('--mobile-nav-height');
  }, [isSaleMobileMode]);

  useEffect(() => {
    if (!isSaleMobileMode || saleMobileView !== 'page') return;
    const onPopState = () => {
      setSaleMobileView('home');
      setBellOpen(false);
      setSaleSwitchOpen(false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [isSaleMobileMode, saleMobileView]);

  const navigatePage = useCallback(
    (page: PageId) => {
      setActivePage(page);
      setBellOpen(false);
      setSaleSwitchOpen(false);
      if (roleState.role === 'sale' && !isDesktop) {
        if (saleMobileView !== 'page') {
          try {
            window.history.pushState({ drposSaleMobilePage: page }, '');
          } catch {
            // Ignore history state restrictions inside sandboxed iframes
          }
        }
        setSaleMobileView('page');
        window.scrollTo({ top: 0, behavior: 'auto' });
      }
    },
    [roleState.role, isDesktop, saleMobileView]
  );

  const handleSaleMobileBackToHome = useCallback(() => {
    setSaleMobileView('home');
    setBellOpen(false);
    setSaleSwitchOpen(false);
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  // Silently sync any Developer-updated password into Firebase Auth for an active Master Admin session
  useEffect(() => {
    if (!firebaseUser || roleState.role !== 'admin') return;
    let cancelled = false;
    const syncPendingDevPassword = async () => {
      try {
        const idToken = await firebaseUser.getIdToken();
        if (!idToken || cancelled) return;
        const pending = await checkPendingMasterPasswordSyncApi(idToken);
        if (!pending.pending || !pending.newPassword || cancelled) return;
        await setOrLinkCurrentAdminPassword(pending.newPassword);
        const freshToken = await firebaseUser.getIdToken(true).catch(() => idToken);
        await syncMasterPasswordToVaultApi(freshToken, {
          password: pending.newPassword,
          source: 'dev-sync',
          displayName: firebaseUser.displayName || undefined,
        });
      } catch {
        // If Firebase requires recent login, next password sign-in will complete the sync seamlessly
      }
    };
    const timer = window.setTimeout(() => {
      void syncPendingDevPassword();
    }, 2200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [firebaseUser, roleState.role]);

  // Persistent Firebase Authentication + Realtime Multi-Device Firestore Sync
  useEffect(() => {
    let activeRunId = 0;

    const unsubAuth = onAuthStateChanged(auth, async (fbUser) => {
      activeRunId += 1;
      licenseSyncSeqRef.current += 1;
      const currentRun = activeRunId;

      if (wsSubRef.current) {
        wsSubRef.current.unsubscribe();
        wsSubRef.current = null;
      }

      notifiedOrderIdsRef.current.clear();

      if (!fbUser) {
        hasTrustedSettingsRef.current = false;
        activeSalePresenceRef.current = null;
        clearSalePresenceSessionKeys();
        setSalePresenceList([]);
        setAutoClearedStockCount(null);
        setAutoClearedActivityCount(null);
        stockPurgeLastRunRef.current = 0;
        activityPurgeLastRunRef.current = 0;
        setFirebaseUser(null);
        setOperatorEmailState('');
        setRoleState({ role: 'admin' });
        activeRoleRef.current = { role: 'admin' };
        setWorkspace(null);
        setProblemCustomers([]);
        setPagination({ hasMoreOrders: false, hasMoreStockLogs: false });
        setCollectionsLoaded(EMPTY_COLLECTION_READINESS);
        setUsedBootCache(false);
        setDbCardHolding(false);
        setOperationalBackend('firestore');
        setBootStage('ready');
        setInitializing(false);
        return;
      }

      hasTrustedSettingsRef.current = false;
      setBootStage('workspace');
      setCollectionsLoaded(EMPTY_COLLECTION_READINESS);
      setUsedBootCache(false);
      setDbCardHolding(false);
      setOperationalBackend('firestore');
      setFirestoreSyncHalted(false);
      setFirestoreSyncErrorKind('none');
      setApiError('');
      setFirebaseUser(fbUser);

      const cleanEmail = (fbUser.email || `${fbUser.uid}@drpos.local`).trim().toLowerCase();
      const displayName = fbUser.displayName || cleanEmail.split('@')[0] || 'DR-POS User';

      const pendingRole = consumePendingRolePref();
      if (pendingRole) {
        saveRolePref(fbUser.uid, pendingRole);
      }
      let resolvedRole: StoredRolePref = pendingRole || loadRolePref(fbUser.uid) || { role: 'admin' };

      const gateCheck = await checkEmailAuthGate(cleanEmail).catch(() => null);
      if (currentRun !== activeRunId) return;
      const whDir =
        gateCheck && gateCheck.isWarehouseManager && gateCheck.warehouseMasterUid
          ? {
              warehouseUid: fbUser.uid,
              masterUid: gateCheck.warehouseMasterUid,
              masterEmail: gateCheck.warehouseMasterEmail || '',
              name: gateCheck.warehouseName || '',
              email: cleanEmail,
              assignedAdminEmail:
                gateCheck.assignedAdminEmail || gateCheck.warehouseMasterEmail || '',
              active: gateCheck.warehouseActive !== false,
            }
          : null;

      if (whDir) {
        if (whDir.active === false) {
          clearRolePref(fbUser.uid);
          saveOperatorEmailPref(fbUser.uid, '');
          clearWorkspaceBootSnapshot(fbUser.uid);
          setExternalAuthError(
            'គណនីអ្នកគ្រប់គ្រងឃ្លាំងនេះត្រូវបានបិទសិទ្ធិប្រើប្រាស់! សូមទាក់ទង Master Admin។'
          );
          setWorkspace(null);
          setProblemCustomers([]);
          setPagination({ hasMoreOrders: false, hasMoreStockLogs: false });
          setInitializing(false);
          await signOut(auth).catch(() => {});
          return;
        }
        if (
          pendingRole?.saleName &&
          whDir.name &&
          normalizeSaleKey(pendingRole.saleName) !== normalizeSaleKey(whDir.name)
        ) {
          clearRolePref(fbUser.uid);
          saveOperatorEmailPref(fbUser.uid, '');
          clearWorkspaceBootSnapshot(fbUser.uid);
          setExternalAuthError(
            'ឈ្មោះអ្នកគ្រប់គ្រងឃ្លាំងមិនត្រឹមត្រូវតាមដែល Master Admin បានបង្កើតទេ! សូមពិនិត្យឈ្មោះឡើងវិញ។'
          );
          setWorkspace(null);
          setProblemCustomers([]);
          setPagination({ hasMoreOrders: false, hasMoreStockLogs: false });
          setInitializing(false);
          await signOut(auth).catch(() => {});
          return;
        }

        resolvedRole = {
          role: 'warehouse',
          saleName: whDir.name || resolvedRole.warehouseName || resolvedRole.saleName,
          warehouseName: whDir.name || resolvedRole.warehouseName || resolvedRole.saleName,
          masterUid: whDir.masterUid,
          assignedAdminEmail: whDir.assignedAdminEmail,
        };
        saveRolePref(fbUser.uid, resolvedRole);
        saveOperatorEmailPref(fbUser.uid, whDir.assignedAdminEmail);
      } else if (resolvedRole.role === 'warehouse') {
        clearRolePref(fbUser.uid);
        saveOperatorEmailPref(fbUser.uid, '');
        clearWorkspaceBootSnapshot(fbUser.uid);
        setExternalAuthError(
          'គណនីអ្នកគ្រប់គ្រងឃ្លាំងនេះត្រូវបានលុប ឬបិទសិទ្ធិប្រើប្រាស់! សូមទាក់ទង Master Admin។'
        );
        setWorkspace(null);
        setProblemCustomers([]);
        setPagination({ hasMoreOrders: false, hasMoreStockLogs: false });
        setInitializing(false);
        await signOut(auth).catch(() => {});
        return;
      }

      setRoleState(resolvedRole);
      activeRoleRef.current = resolvedRole;

      const pendingOp = consumePendingOperatorEmail();
      if (pendingOp && resolvedRole.role !== 'warehouse') {
        saveOperatorEmailPref(fbUser.uid, pendingOp);
      }
      const savedOp = pendingOp || loadOperatorEmailPref(fbUser.uid);
      const initialOp = (
        resolvedRole.role === 'warehouse'
          ? whDir?.assignedAdminEmail || resolvedRole.assignedAdminEmail || ''
          : savedOp || (resolvedRole.role === 'sale' ? '' : cleanEmail)
      )
        .trim()
        .toLowerCase();
      setOperatorEmailState(initialOp);
      activeAdminEmailRef.current = initialOp;

      setActivePage(resolvedRole.role === 'warehouse' ? 'products' : 'dashboard');

      saleVerifyInFlightRef.current = null;
      serverVerifiedSaleProfilesRef.current = null;
      bootCacheSavedAtRef.current = 0;

      // Instant boot hydration from compact per-uid localStorage snapshot so mobile PWA
      // opens immediately without waiting on network round-trips while live Firestore syncs.
      const cachedBoot =
        resolvedRole.role === 'warehouse' ? null : loadWorkspaceBootSnapshot(fbUser.uid);
      let hydratedFromCache = false;
      if (cachedBoot) {
        let cacheAllowed = true;
        if (resolvedRole.role === 'sale') {
          const targetSale = normalizeSaleKey(resolvedRole.saleName || '');
          const cachedSales = cachedBoot.workspace.settings.saleProfiles || [];
          cacheAllowed = Boolean(
            targetSale &&
              cachedSales.some(
                (sp) => sp.active !== false && normalizeSaleKey(sp.name) === targetSale
              )
          );
        }
        if (cacheAllowed) {
          hydratedFromCache = true;
          hasTrustedSettingsRef.current = true;
          setUsedBootCache(true);
          setWorkspace(cachedBoot.workspace);
          setProblemCustomers(
            cachedBoot.workspace.settings.problemCustomersRealtimeSync === false
              ? cachedBoot.problemCustomers.filter(
                  (c) => !c.ownerUid || c.ownerUid === fbUser.uid
                )
              : cachedBoot.problemCustomers
          );
          setPagination(cachedBoot.pagination);
          setBootStage('ready');
          setInitializing(false);
        }
      }
      if (!hydratedFromCache) {
        setSplashDismissed(false);
        setInitializing(true);
      }

      // Parallel non-blocking Sub-Admin & Warehouse gate check (never stalls startup waterfall)
      if (fbUser.email && resolvedRole.role !== 'warehouse') {
        void checkEmailAuthGate(cleanEmail)
          .then(async (gate) => {
            if (currentRun !== activeRunId) return;
            if (gate.isSubAdmin || gate.isWarehouseManager) {
              if (wsSubRef.current) {
                wsSubRef.current.unsubscribe();
                wsSubRef.current = null;
              }
              clearWorkspaceBootSnapshot(fbUser.uid);
              setExternalAuthError(
                gate.isWarehouseManager
                  ? WAREHOUSE_MANAGER_EXTERNAL_BLOCK_ERROR
                  : SUB_ADMIN_EXTERNAL_BLOCK_ERROR
              );
              clearRolePref(fbUser.uid);
              setWorkspace(null);
              setProblemCustomers([]);
              setPagination({ hasMoreOrders: false, hasMoreStockLogs: false });
              setInitializing(false);
              await signOut(auth).catch(() => {});
            }
          })
          .catch(() => {});
      }

      try {
        const rejectSaleLogin = () => {
          licenseSyncSeqRef.current += 1;
          if (activeSalePresenceRef.current) {
            void markSalePresenceOfflineFs(
              activeSalePresenceRef.current.uid,
              activeSalePresenceRef.current.presenceId
            ).catch(() => {});
            activeSalePresenceRef.current = null;
          }
          clearSalePresenceSessionKeys();
          if (wsSubRef.current) {
            wsSubRef.current.unsubscribe();
            wsSubRef.current = null;
          }
          clearWorkspaceBootSnapshot(fbUser.uid);
          setExternalAuthError(
            'ឈ្មោះ Sale នេះមិនមាននៅក្នុងការកំណត់របស់ Admin ឬត្រូវបានបិទសិទ្ធិប្រើប្រាស់! សូមពិនិត្យឈ្មោះ Sale ម្ដងទៀត ឬទាក់ទង Admin។'
          );
          clearRolePref(fbUser.uid);
          setWorkspace(null);
          setProblemCustomers([]);
          setPagination({ hasMoreOrders: false, hasMoreStockLogs: false });
          setInitializing(false);
          signOut(auth).catch(() => {});
        };

        const rejectWarehouseLogin = (reason: string) => {
          licenseSyncSeqRef.current += 1;
          if (wsSubRef.current) {
            wsSubRef.current.unsubscribe();
            wsSubRef.current = null;
          }
          clearWorkspaceBootSnapshot(fbUser.uid);
          setExternalAuthError(reason);
          clearRolePref(fbUser.uid);
          saveOperatorEmailPref(fbUser.uid, '');
          setWorkspace(null);
          setProblemCustomers([]);
          setPagination({ hasMoreOrders: false, hasMoreStockLogs: false });
          setInitializing(false);
          signOut(auth).catch(() => {});
        };

        const targetWsUid =
          resolvedRole.role === 'warehouse' && whDir ? whDir.masterUid : fbUser.uid;
        const targetWsEmail =
          resolvedRole.role === 'warehouse' && whDir ? whDir.masterEmail : cleanEmail;
        const targetDisplayName =
          resolvedRole.role === 'warehouse' && whDir
            ? whDir.name || displayName
            : displayName;
        const wsSubOptions = {
          ...(resolvedRole.role === 'warehouse' && whDir
            ? {
                isWarehouseViewer: true,
                warehouseUid: fbUser.uid,
                assignedAdminEmail: whDir.assignedAdminEmail,
              }
            : {}),
          ...(cachedBoot?.workspace?.settings
            ? {
                fallbackSettings: cachedBoot.workspace.settings,
                fallbackLicense: cachedBoot.workspace.license,
              }
            : {}),
          allowQuotaRootFallback: true,
        };

        wsSubRef.current = subscribeToWorkspace(
          targetWsUid,
          targetWsEmail,
          targetDisplayName,
          {
            onUpdate: ({
              workspace: ws,
              problemCustomers: pc,
              newOrders,
              pagination: nextPag,
              rootFromCache,
              hasTrustedSettings: nextTrustedSettings,
              operationalBackend: nextBackend,
              collectionsLoaded: nextCollections,
            }) => {
              if (currentRun !== activeRunId) return;
              if (typeof nextTrustedSettings === 'boolean') {
                hasTrustedSettingsRef.current = nextTrustedSettings;
              } else if (!rootFromCache) {
                hasTrustedSettingsRef.current = true;
              }
              if (nextBackend) {
                setOperationalBackend(nextBackend);
              }
              if (!rootFromCache) {
                setFirestoreSyncHalted(false);
                setFirestoreSyncErrorKind((prev) => {
                  if (prev === 'transient' || prev === 'quota') {
                    setApiError('');
                    return 'none';
                  }
                  return prev;
                });
              }
              if (nextCollections) {
                setCollectionsLoaded((prev) =>
                  prev.products === nextCollections.products &&
                  prev.orders === nextCollections.orders &&
                  prev.staff === nextCollections.staff &&
                  prev.priceRecords === nextCollections.priceRecords &&
                  prev.stockLogs === nextCollections.stockLogs &&
                  prev.problemCustomers === nextCollections.problemCustomers
                    ? prev
                    : nextCollections
                );
              }

              let effectiveWs = ws;
              const currentRole = activeRoleRef.current;
              if (currentRole.role === 'warehouse') {
                const whList = ws.settings.warehouseProfiles || [];
                const matchedWh = whList.find(
                  (wp) =>
                    wp.uid === fbUser.uid ||
                    wp.email.trim().toLowerCase() === cleanEmail
                );
                if (!rootFromCache && (!matchedWh || matchedWh.active === false)) {
                  rejectWarehouseLogin(
                    'គណនីអ្នកគ្រប់គ្រងឃ្លាំងនេះត្រូវបានបិទសិទ្ធិប្រើប្រាស់ ឬលុបចេញពីប្រព័ន្ធ! សូមទាក់ទង Master Admin។'
                  );
                  return;
                }
                if (matchedWh) {
                  if (matchedWh.active === false) {
                    rejectWarehouseLogin(
                      'គណនីអ្នកគ្រប់គ្រងឃ្លាំងនេះត្រូវបានបិទសិទ្ធិប្រើប្រាស់! សូមទាក់ទង Master Admin។'
                    );
                    return;
                  }
                  const liveAssigned = (matchedWh.assignedAdminEmail || ws.email)
                    .trim()
                    .toLowerCase();
                  if (
                    liveAssigned !==
                      (currentRole.assignedAdminEmail || '').trim().toLowerCase() ||
                    matchedWh.name !== currentRole.warehouseName
                  ) {
                    const updatedWhRole: StoredRolePref = {
                      role: 'warehouse',
                      saleName: matchedWh.name,
                      warehouseName: matchedWh.name,
                      masterUid: targetWsUid,
                      assignedAdminEmail: liveAssigned,
                    };
                    saveRolePref(fbUser.uid, updatedWhRole);
                    saveOperatorEmailPref(fbUser.uid, liveAssigned);
                    setRoleState(updatedWhRole);
                    activeRoleRef.current = updatedWhRole;
                    setOperatorEmailState(liveAssigned);
                    activeAdminEmailRef.current = liveAssigned;
                  }
                }
              } else if (currentRole.role === 'sale') {
              const targetSale = normalizeSaleKey(currentRole.saleName || '');
              const currentSaleList = ws.settings.saleProfiles || [];
              let matchedSale = currentSaleList.find(
                (sp) => sp.active !== false && normalizeSaleKey(sp.name) === targetSale
              );

              if (!matchedSale && rootFromCache && serverVerifiedSaleProfilesRef.current) {
                const serverMatched = serverVerifiedSaleProfilesRef.current.find(
                  (sp) => sp.active !== false && normalizeSaleKey(sp.name) === targetSale
                );
                if (serverMatched) {
                  matchedSale = serverMatched;
                  effectiveWs = {
                    ...ws,
                    settings: {
                      ...ws.settings,
                      saleProfiles: serverVerifiedSaleProfilesRef.current,
                    },
                  };
                }
              }

              if (!targetSale) {
                rejectSaleLogin();
                return;
              }

              if (!matchedSale) {
                const verifyKey = `${currentRun}:${targetSale}`;
                if (saleVerifyInFlightRef.current !== verifyKey) {
                  saleVerifyInFlightRef.current = verifyKey;
                  void fetchLatestWorkspaceSaleProfilesFromServer(fbUser.uid).then(
                    (serverSales) => {
                      if (currentRun !== activeRunId) return;
                      saleVerifyInFlightRef.current = null;
                      if (serverSales === null) {
                        if (!rootFromCache) {
                          rejectSaleLogin();
                        }
                        return;
                      }
                      const serverMatched = serverSales.find(
                        (sp) => sp.active !== false && normalizeSaleKey(sp.name) === targetSale
                      );
                      if (!serverMatched) {
                        serverVerifiedSaleProfilesRef.current = null;
                        rejectSaleLogin();
                        return;
                      }
                      serverVerifiedSaleProfilesRef.current = serverSales;
                      if (serverMatched.name !== activeRoleRef.current.saleName) {
                        const normalizedPref: StoredRolePref = {
                          role: 'sale',
                          saleName: serverMatched.name,
                        };
                        saveRolePref(fbUser.uid, normalizedPref);
                        setRoleState(normalizedPref);
                        activeRoleRef.current = normalizedPref;
                      }
                      setWorkspace((prev) => {
                        const base = prev || effectiveWs;
                        return {
                          ...base,
                          settings: {
                            ...base.settings,
                            saleProfiles: serverSales,
                          },
                        };
                      });
                      setProblemCustomers(pc);
                      setPagination(nextPag);
                      setInitializing(false);
                    }
                  );
                }
                return;
              }

              if (!rootFromCache) {
                serverVerifiedSaleProfilesRef.current = currentSaleList;
              }
              if (matchedSale.name !== currentRole.saleName) {
                const normalizedPref: StoredRolePref = { role: 'sale', saleName: matchedSale.name };
                saveRolePref(fbUser.uid, normalizedPref);
                setRoleState(normalizedPref);
                activeRoleRef.current = normalizedPref;
              }
            }

            setWorkspace(effectiveWs);
            setProblemCustomers(pc);
            setPagination(nextPag);
            setInitializing(false);

            // Persist compact boot snapshot (throttled to at most once every 2.5s; never persist untrusted empty defaults)
            const nowMs = Date.now();
            if (
              currentRole.role !== 'warehouse' &&
              !deletingAccountRef.current &&
              hasTrustedSettingsRef.current &&
              (bootCacheSavedAtRef.current === 0 || nowMs - bootCacheSavedAtRef.current >= 2500)
            ) {
              bootCacheSavedAtRef.current = nowMs;
              saveWorkspaceBootSnapshot(fbUser.uid, effectiveWs, pc, nextPag);
            }

            for (const o of newOrders) {
              const targetAdmin = (activeAdminEmailRef.current || effectiveWs.email)
                .trim()
                .toLowerCase();
              const orderAdmin = (
                o.operatorEmail ||
                o.createdByEmail ||
                effectiveWs.email
              )
                .trim()
                .toLowerCase();
              if (currentRole.role === 'sale') {
                const sKey = normalizeSaleKey(currentRole.saleName || '');
                if (normalizeSaleKey(o.staffName) !== sKey) continue;
                if (activeAdminEmailRef.current && orderAdmin !== targetAdmin) continue;
              } else if (orderAdmin !== targetAdmin) {
                continue;
              }
              if (!notifiedOrderIdsRef.current.has(o.id)) {
                notifiedOrderIdsRef.current.add(o.id);
                playNewOrderNotification(soundEnabledRef.current, o.orderNumber, langRef.current);
              }
            }
          },
          onDeleted: () => {
            if (currentRun !== activeRunId) return;
            clearWorkspaceBootSnapshot(fbUser.uid);
            setWorkspace(null);
            setProblemCustomers([]);
            setPagination({ hasMoreOrders: false, hasMoreStockLogs: false });
            setInitializing(false);
          },
          onError: (err) => {
            if (currentRun !== activeRunId) return;
            const rawMsg = err instanceof Error ? err.message : String(err || '');
            let detail = rawMsg;
            if (rawMsg.startsWith('{')) {
              try {
                const parsed = JSON.parse(rawMsg) as { error?: string };
                if (parsed?.error) detail = String(parsed.error);
              } catch {
                // Keep rawMsg
              }
            }
            const lower = detail.toLowerCase();
            setDbCardHolding(false);
            if (
              lower.includes('resource-exhausted') ||
              lower.includes('quota exceeded') ||
              lower.includes('free daily read units')
            ) {
              setFirestoreSyncHalted(true);
              setFirestoreSyncErrorKind('quota');
              setApiError(
                'កូតាអានទិន្នន័យប្រចាំថ្ងៃ (Cloud Firestore Free Tier) បានពេញហើយ។ កូតានឹងកំណត់ឡើងវិញនៅថ្ងៃស្អែក ឬលោកអ្នកអាច Upgrade ផែនការ Firebase។'
              );
            } else if (
              lower.includes('missing or insufficient permissions') ||
              lower.includes('permission-denied')
            ) {
              setFirestoreSyncHalted(true);
              setFirestoreSyncErrorKind('permission');
              setApiError(
                'គ្មានសិទ្ធិចូលប្រើទិន្នន័យគណនីនេះទេ។ សូមពិនិត្យការចូលគណនី Gmail ម្ដងទៀត។'
              );
            } else if (
              lower.includes('supabase') ||
              lower.includes('grant all') ||
              lower.includes('permission denied for table')
            ) {
              setFirestoreSyncErrorKind('transient');
              setApiError(detail);
            } else {
              setFirestoreSyncErrorKind('transient');
              setApiError(
                'មានបញ្ហាក្នុងការធ្វើសមកាលកម្មទិន្នន័យ Realtime Firestore។ ប្រព័ន្ធកំពុងព្យាយាមភ្ជាប់ឡើងវិញ។'
              );
            }
            setInitializing(false);
          },
          onRecovered: () => {
            if (currentRun !== activeRunId) return;
            setFirestoreSyncHalted(false);
            setFirestoreSyncErrorKind('none');
            setApiError('');
          },
        }, wsSubOptions);
      } catch (err) {
        if (currentRun !== activeRunId) return;
        setDbCardHolding(false);
        setApiError(
          err instanceof Error && !err.message.startsWith('{')
            ? err.message
            : 'មិនអាចផ្ទុកទិន្នន័យគណនីពី Cloud Firestore បានទេ។'
        );
        setInitializing(false);
      }
    });

    return () => {
      activeRunId += 1;
      unsubAuth();
      if (wsSubRef.current) {
        wsSubRef.current.unsubscribe();
        wsSubRef.current = null;
      }
    };
  }, []);

  const session: AuthSession | null = useMemo(() => {
    if (!firebaseUser) return null;
    const email = (firebaseUser.email || `${firebaseUser.uid}@drpos.local`).trim().toLowerCase();
    return {
      token: firebaseUser.uid,
      email,
      displayName:
        (roleState.role === 'sale' || roleState.role === 'warehouse') &&
        (roleState.warehouseName || roleState.saleName)
          ? roleState.warehouseName || roleState.saleName || ''
          : firebaseUser.displayName ||
            workspace?.settings.personalName ||
            email.split('@')[0] ||
            'DR-POS User',
      operatorEmail: operatorEmailState || email,
      role: roleState.role,
      saleName: roleState.saleName,
      warehouseName: roleState.warehouseName,
      masterUid: roleState.masterUid,
      assignedAdminEmail: roleState.assignedAdminEmail,
      createdAt: firebaseUser.metadata.creationTime || new Date().toISOString(),
    };
  }, [firebaseUser, workspace?.settings.personalName, operatorEmailState, roleState]);

  const formatFsErrorMessage = useCallback((err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err || '');
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as {
          error?: string;
          operationType?: string;
          path?: string | null;
        };
        const detail = String(parsed.error || '').trim();
        const detailLower = detail.toLowerCase();
        const pathLabel = parsed.path ? ` [${parsed.path}]` : '';
        if (
          detailLower.includes('resource-exhausted') ||
          detailLower.includes('quota exceeded') ||
          detailLower.includes('free daily read units')
        ) {
          return 'កូតាប្រើប្រាស់ប្រចាំថ្ងៃរបស់ Cloud Firestore (Free Tier) បានពេញហើយ។ កូតានឹងកំណត់ឡើងវិញនៅថ្ងៃស្អែក ឬលោកអ្នកអាច Upgrade ផែនការ Firebase។';
        }
        if (
          detailLower.includes('missing or insufficient permissions') ||
          detailLower.includes('permission-denied')
        ) {
          return `គ្មានសិទ្ធិរក្សាទុកទិន្នន័យទៅកាន់ Cloud Firestore ទេ (Permission Denied${pathLabel})! សូមប្រាកដថា Firestore Security Rules ត្រូវបាន Publish រួចរាល់។`;
        }
        if (detail) {
          return `${detail}${pathLabel}`;
        }
      } catch {
        // Fallback below
      }
    }
    return raw || 'ប្រតិបត្តិការរក្សាទុកទិន្នន័យមិនជោគជ័យទេ។ សូមព្យាយាមម្ដងទៀត។';
  }, []);

  const runFsMutationWithError = useCallback(
    async (action: () => Promise<void>): Promise<{ ok: boolean; error?: string }> => {
      if (isWorkspaceExpired(latestWorkspaceRef.current?.license)) {
        const expMsg =
          'គណនីរបស់អ្នកបានផុតកំណត់ (Expired)! លោកអ្នកអាចមើលបានតែរបាយការណ៍លក់ និង Export Excel ប៉ុណ្ណោះ។ សូមទាក់ទង Developer តាម Telegram ដើម្បីបន្តសុពលភាព។';
        setApiError(expMsg);
        return { ok: false, error: expMsg };
      }
      setApiError('');
      try {
        await action();
        return { ok: true };
      } catch (err) {
        const msg = formatFsErrorMessage(err);
        setApiError(msg);
        return { ok: false, error: msg };
      }
    },
    [formatFsErrorMessage]
  );

  const runFsMutation = useCallback(
    async (action: () => Promise<void>): Promise<boolean> => {
      const res = await runFsMutationWithError(action);
      return res.ok;
    },
    [runFsMutationWithError]
  );

  const handleLoadMoreOrders = useCallback(async () => {
    if (!wsSubRef.current || loadingMoreOrders) return;
    setLoadingMoreOrders(true);
    try {
      const roleNow = activeRoleRef.current;
      const opEmail = activeAdminEmailRef.current || '';
      const scope =
        roleNow?.role === 'sale' && roleNow.saleName
          ? {
              operatorEmail: opEmail,
              staffName: roleNow.saleName.trim(),
            }
          : roleNow?.role === 'admin' && opEmail
          ? {
              operatorEmail: opEmail,
            }
          : undefined;
      await wsSubRef.current.loadMoreOrders(scope);
    } finally {
      setLoadingMoreOrders(false);
    }
  }, [loadingMoreOrders]);

  const handleLoadMoreStockLogs = useCallback(async () => {
    if (!wsSubRef.current || loadingMoreStockLogs) return;
    setLoadingMoreStockLogs(true);
    try {
      await wsSubRef.current.loadMoreStockLogs();
    } finally {
      setLoadingMoreStockLogs(false);
    }
  }, [loadingMoreStockLogs]);

  useEffect(() => {
    if (!workspace?.license?.expireAt) return;
    const timer = window.setInterval(() => setLicenseClockTick((t) => t + 1), 15_000);
    return () => window.clearInterval(timer);
  }, [workspace?.license?.expireAt]);

  // Keep Bell Notification daily date synchronized automatically across midnight
  useEffect(() => {
    const syncDateKey = () => {
      const next = todayLocalISO();
      setTodayDateKey((prev) => (prev === next ? prev : next));
    };
    const timer = window.setInterval(syncDateKey, 60_000);
    window.addEventListener('focus', syncDateKey);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', syncDateKey);
    };
  }, []);

  useEffect(() => {
    if (!workspace) return;
    const currentlyExpired = isWorkspaceExpired(workspace.license);
    if (!currentlyExpired && apiError.includes('Expired')) {
      setApiError('');
    }
  }, [workspace, apiError, licenseClockTick]);

  // Sync Master Admin license (1-month trial / Developer Expire Date / Telegram Link) & Sub-Admin registry with server
  const adminProfilesFingerprint = useMemo(
    () =>
      (workspace?.settings.adminProfiles || [])
        .map((a) => `${a.email.toLowerCase()}:${a.name}:${a.isMaster ? '1' : '0'}`)
        .join('|'),
    [workspace?.settings.adminProfiles]
  );

  const hasWorkspace = Boolean(workspace);

  const revalidateLicenseInBackground = useCallback(
    async (forceServer = false, bypassCooldown = false) => {
      const ws = latestWorkspaceRef.current;
      if (
        deletingAccountRef.current ||
        !firebaseUser ||
        !ws ||
        activeRoleRef.current.role === 'warehouse' ||
        auth.currentUser?.uid !== firebaseUser.uid
      ) {
        return;
      }
      const nowMs = Date.now();
      const needsImmediateHydration = !ws.license?.expireAt || !hasTrustedSettingsRef.current;
      if (!bypassCooldown) {
        if (!forceServer && !needsImmediateHydration && nowMs - lastLicenseSyncAtRef.current < 4 * 60_000) {
          return;
        }
        if ((forceServer || needsImmediateHydration) && nowMs - lastLicenseSyncAtRef.current < 25_000) {
          return;
        }
      }
      lastLicenseSyncAtRef.current = nowMs;
      const seqId = ++licenseSyncSeqRef.current;
      const cleanEmail = (firebaseUser.email || ws.email || `${firebaseUser.uid}@drpos.local`)
        .trim()
        .toLowerCase();
      const trustedSettings = hasTrustedSettingsRef.current;
      const res = await syncWorkspaceLicenseWithServer(
        {
          uid: firebaseUser.uid,
          email: cleanEmail,
          displayName:
            firebaseUser.displayName ||
            ws.settings.personalName ||
            cleanEmail.split('@')[0] ||
            'DR-POS Admin',
          license: ws.license,
          subAdmins: trustedSettings ? ws.settings.adminProfiles || [] : [],
          warehouseProfiles: trustedSettings ? ws.settings.warehouseProfiles || [] : [],
        },
        { forceServer, preserveExistingRegistry: !trustedSettings }
      );
      if (
        deletingAccountRef.current ||
        seqId !== licenseSyncSeqRef.current ||
        !res?.license ||
        auth.currentUser?.uid !== firebaseUser.uid
      ) {
        return;
      }

      const cur = latestWorkspaceRef.current?.license;
      const licenseChanged =
        !cur ||
        cur.expireAt !== res.license.expireAt ||
        cur.planType !== res.license.planType ||
        cur.telegramUrl !== res.license.telegramUrl ||
        cur.developerUpdatedAt !== res.license.developerUpdatedAt ||
        cur.trialStartedAt !== res.license.trialStartedAt;

      const serverSubAdmins = Array.isArray(res.subAdmins) ? res.subAdmins : [];
      const curAdmins = latestWorkspaceRef.current?.settings.adminProfiles || [];
      const curAdminEmails = new Set(
        curAdmins.map((a) => String(a?.email || '').trim().toLowerCase()).filter(Boolean)
      );
      const missingSubAdmins = serverSubAdmins.filter((sa) => {
        const em = String(sa?.email || '').trim().toLowerCase();
        return Boolean(em) && !curAdminEmails.has(em);
      });

      if (licenseChanged || missingSubAdmins.length > 0) {
        setWorkspace((prev) => {
          if (!prev) return prev;
          const nextAdminProfiles =
            missingSubAdmins.length > 0
              ? [...(prev.settings.adminProfiles || []), ...missingSubAdmins].slice(0, 100)
              : prev.settings.adminProfiles;
          const nextWs: WorkspaceData = {
            ...prev,
            ...(licenseChanged ? { license: res.license } : {}),
            ...(missingSubAdmins.length > 0
              ? {
                  settings: {
                    ...prev.settings,
                    adminProfiles: nextAdminProfiles,
                  },
                }
              : {}),
          };
          latestWorkspaceRef.current = nextWs;
          return nextWs;
        });
        if (licenseChanged && !isWorkspaceExpired(res.license)) {
          setApiError((prev) => (prev.includes('Expired') ? '' : prev));
        }
      }

      if (
        !deletingAccountRef.current &&
        !isSupabaseConfiguredOnServer() &&
        (licenseChanged || res.shouldUpdateFirestore) &&
        auth.currentUser?.uid === firebaseUser.uid
      ) {
        await updateWorkspaceLicenseFs(firebaseUser.uid, res.license).catch(() => {});
      }
    },
    [firebaseUser]
  );

  useEffect(() => {
    if (!firebaseUser || !hasWorkspace || session?.role === 'warehouse') return;
    const delayMs =
      !latestWorkspaceRef.current?.license?.expireAt || !hasTrustedSettingsRef.current ? 700 : 3500;
    const bootTimer = window.setTimeout(() => {
      void revalidateLicenseInBackground(false);
    }, delayMs);
    const onOnline = () => void revalidateLicenseInBackground(true);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void revalidateLicenseInBackground(false);
      }
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    const interval = window.setInterval(() => void revalidateLicenseInBackground(false), 5 * 60_000);

    return () => {
      window.clearTimeout(bootTimer);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(interval);
    };
  }, [firebaseUser, hasWorkspace, session?.role, adminProfilesFingerprint, revalidateLicenseInBackground]);

  // Background license check when switching to POS or Orders (throttled)
  useEffect(() => {
    if (!firebaseUser || !hasWorkspace || session?.role === 'warehouse') return;
    if (activePage !== 'pos' && activePage !== 'orders') return;
    void revalidateLicenseInBackground(false);
  }, [activePage, firebaseUser, hasWorkspace, session?.role, revalidateLicenseInBackground]);

  // Keep server warehouse mirror warm whenever workspace data updates and at least one warehouse manager exists
  useEffect(() => {
    if (!firebaseUser || !workspace || session?.role === 'warehouse') return;
    if ((workspace.settings.warehouseProfiles || []).length === 0) return;
    const timer = window.setTimeout(() => {
      if (latestWorkspaceRef.current && auth.currentUser?.uid === firebaseUser.uid) {
        void pushWarehouseMirrorToServer(latestWorkspaceRef.current);
      }
    }, 650);
    return () => window.clearTimeout(timer);
  }, [firebaseUser, workspace, session?.role]);

  useEffect(() => {
    if (!saleSwitchOpen && !bellOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSaleSwitchOpen(false);
        setBellOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [saleSwitchOpen, bellOpen]);

  // Access Control Rules for active operator email
  const activeAccessRule = useMemo(() => {
    if (!workspace || !session) return null;
    const op = (session.operatorEmail || session.email).toLowerCase();
    return workspace.settings.accessRules.find((r) => r.email.toLowerCase() === op) || null;
  }, [workspace, session]);

  const knownAdminEmails = useMemo(() => {
    if (!workspace) return new Set<string>();
    const set = new Set<string>();
    const master = workspace.email.trim().toLowerCase();
    if (master) set.add(master);
    for (const adm of workspace.settings.adminProfiles || []) {
      const em = (adm.email || '').trim().toLowerCase();
      if (em) set.add(em);
    }
    return set;
  }, [workspace]);

  const hiddenSubAdminEmails = useMemo(() => {
    const set = new Set<string>();
    if (!workspace) return set;
    const master = workspace.email.trim().toLowerCase();
    for (const adm of workspace.settings.adminProfiles || []) {
      const em = (adm.email || '').trim().toLowerCase();
      if (!em || adm.isMaster || em === master) continue;
      if (adm.hiddenFromSale === true) {
        set.add(em);
      }
    }
    return set;
  }, [workspace]);

  const activeAdminEmail = useMemo(
    () => (session?.operatorEmail || session?.email || '').trim().toLowerCase(),
    [session?.operatorEmail, session?.email]
  );

  const matchedSaleProfile = useMemo(() => {
    if (!workspace || session?.role !== 'sale') return null;
    const targetSale = normalizeSaleKey(session.saleName || '');
    if (!targetSale) return null;
    return (
      (workspace.settings.saleProfiles || []).find(
        (sp) => sp.active !== false && normalizeSaleKey(sp.name) === targetSale
      ) || null
    );
  }, [workspace, session?.role, session?.saleName]);

  const activeSaleStorageKey = useMemo(() => {
    if (!firebaseUser?.uid || session?.role !== 'sale' || !session.saleName) return '';
    return getSalePrefsStorageKey(firebaseUser.uid, session.saleName);
  }, [firebaseUser?.uid, session?.role, session?.saleName]);

  const resolvedSalePrefs = useMemo<SaleUserPreferences | null>(() => {
    if (!firebaseUser?.uid || session?.role !== 'sale' || !session.saleName || !activeSaleStorageKey) {
      return null;
    }
    const targetSaleKey = normalizeSaleKey(session.saleName);
    const localPrefs =
      salePrefsState && salePrefsState.key === activeSaleStorageKey
        ? salePrefsState.prefs
        : loadSalePrefsFromStorage(firebaseUser.uid, session.saleName);

    let cloudPrefs: SaleUserPreferences | null = null;
    let cloudTs = -1;
    for (const sp of workspace?.settings.saleProfiles || []) {
      if (normalizeSaleKey(sp?.name || '') !== targetSaleKey) continue;
      const sanitized = sanitizeSalePrefs(sp.preferences);
      if (!sanitized) continue;
      const ts = Date.parse(String(sanitized.updatedAt || '')) || 0;
      if (ts >= cloudTs) {
        cloudTs = ts;
        cloudPrefs = sanitized;
      }
    }

    if (!localPrefs && !cloudPrefs) return null;
    if (!localPrefs) return cloudPrefs;
    if (!cloudPrefs) return localPrefs;

    const localTs = Date.parse(String(localPrefs.updatedAt || '')) || 0;
    return localTs >= cloudTs ? { ...cloudPrefs, ...localPrefs } : { ...localPrefs, ...cloudPrefs };
  }, [
    firebaseUser?.uid,
    session?.role,
    session?.saleName,
    activeSaleStorageKey,
    salePrefsState,
    workspace?.settings.saleProfiles,
  ]);

  const activeWarehouseStorageKey = useMemo(() => {
    if (!firebaseUser?.uid || session?.role !== 'warehouse') return '';
    return getWarehousePrefsStorageKey(firebaseUser.uid);
  }, [firebaseUser?.uid, session?.role]);

  const resolvedWarehousePrefs = useMemo<SaleUserPreferences | null>(() => {
    if (!firebaseUser?.uid || session?.role !== 'warehouse' || !activeWarehouseStorageKey) {
      return null;
    }
    if (warehousePrefsState && warehousePrefsState.key === activeWarehouseStorageKey) {
      return warehousePrefsState.prefs;
    }
    return loadWarehousePrefsFromStorage(firebaseUser.uid);
  }, [firebaseUser?.uid, session?.role, activeWarehouseStorageKey, warehousePrefsState]);

  const effectiveDarkMode = useMemo(() => {
    if (!workspace) return false;
    if (session?.role === 'warehouse' && typeof resolvedWarehousePrefs?.darkMode === 'boolean') {
      return resolvedWarehousePrefs.darkMode;
    }
    if (session?.role === 'sale' && typeof resolvedSalePrefs?.darkMode === 'boolean') {
      return resolvedSalePrefs.darkMode;
    }
    return Boolean(workspace.settings.darkMode);
  }, [
    workspace,
    session?.role,
    resolvedWarehousePrefs?.darkMode,
    resolvedSalePrefs?.darkMode,
  ]);

  const effectiveSoundEnabled = useMemo(() => {
    if (!workspace) return true;
    if (session?.role === 'warehouse' && typeof resolvedWarehousePrefs?.soundEnabled === 'boolean') {
      return resolvedWarehousePrefs.soundEnabled;
    }
    if (session?.role === 'sale' && typeof resolvedSalePrefs?.soundEnabled === 'boolean') {
      return resolvedSalePrefs.soundEnabled;
    }
    return workspace.settings.soundEnabled ?? true;
  }, [
    workspace,
    session?.role,
    resolvedWarehousePrefs?.soundEnabled,
    resolvedSalePrefs?.soundEnabled,
  ]);

  const effectiveLanguage: LanguageCode = useMemo(() => {
    if (!workspace) return 'kh';
    if (
      session?.role === 'warehouse' &&
      (resolvedWarehousePrefs?.language === 'kh' ||
        resolvedWarehousePrefs?.language === 'en' ||
        resolvedWarehousePrefs?.language === 'kr')
    ) {
      return resolvedWarehousePrefs.language;
    }
    if (
      session?.role === 'sale' &&
      (resolvedSalePrefs?.language === 'kh' ||
        resolvedSalePrefs?.language === 'en' ||
        resolvedSalePrefs?.language === 'kr')
    ) {
      return resolvedSalePrefs.language;
    }
    return workspace.settings.language || 'kh';
  }, [
    workspace,
    session?.role,
    resolvedWarehousePrefs?.language,
    resolvedSalePrefs?.language,
  ]);

  useEffect(() => {
    if (!workspace) return;
    soundEnabledRef.current = effectiveSoundEnabled;
    langRef.current = effectiveLanguage;
    document.documentElement.classList.toggle('dark', Boolean(effectiveDarkMode));
  }, [workspace, effectiveDarkMode, effectiveSoundEnabled, effectiveLanguage]);

  const effectiveAdminEmail = useMemo(() => {
    if (!workspace || !session) return '';
    if (session.role === 'warehouse') {
      const liveWh = (workspace.settings.warehouseProfiles || []).find(
        (wp) =>
          wp.uid === firebaseUser?.uid ||
          wp.email.trim().toLowerCase() === session.email.trim().toLowerCase()
      );
      return (
        liveWh?.assignedAdminEmail ||
        session.assignedAdminEmail ||
        operatorEmailState ||
        workspace.email
      )
        .trim()
        .toLowerCase();
    }
    if (session.role === 'sale') {
      const masterLower = workspace.email.trim().toLowerCase();
      const explicitOp = operatorEmailState.trim().toLowerCase();
      if (explicitOp && knownAdminEmails.has(explicitOp) && !hiddenSubAdminEmails.has(explicitOp)) {
        return explicitOp;
      }
      const ownerEmail = (matchedSaleProfile?.ownerAdminEmail || masterLower).trim().toLowerCase();
      if (ownerEmail && knownAdminEmails.has(ownerEmail) && !hiddenSubAdminEmails.has(ownerEmail)) {
        return ownerEmail;
      }
      return masterLower;
    }
    if (activeAdminEmail && knownAdminEmails.has(activeAdminEmail)) {
      return activeAdminEmail;
    }
    return workspace.email.trim().toLowerCase();
  }, [
    workspace,
    session,
    firebaseUser?.uid,
    operatorEmailState,
    knownAdminEmails,
    hiddenSubAdminEmails,
    matchedSaleProfile,
    activeAdminEmail,
  ]);

  useEffect(() => {
    activeAdminEmailRef.current = effectiveAdminEmail;
  }, [effectiveAdminEmail]);

  useEffect(() => {
    if (
      !firebaseUser?.uid ||
      !workspace ||
      !hasTrustedSettingsRef.current ||
      session?.role === 'warehouse'
    ) {
      return;
    }
    const cleanOp = operatorEmailState.trim().toLowerCase();
    const masterLower = workspace.email.trim().toLowerCase();
    const isInvalidOp = Boolean(cleanOp && cleanOp !== masterLower && !knownAdminEmails.has(cleanOp));
    const isHiddenForSale = Boolean(
      session?.role === 'sale' && cleanOp && hiddenSubAdminEmails.has(cleanOp)
    );
    if (isInvalidOp || isHiddenForSale) {
      const ownerLower = (matchedSaleProfile?.ownerAdminEmail || '').trim().toLowerCase();
      const fallbackEmail =
        session?.role === 'sale' &&
        ownerLower &&
        knownAdminEmails.has(ownerLower) &&
        !hiddenSubAdminEmails.has(ownerLower)
          ? ownerLower
          : masterLower;
      saveOperatorEmailPref(firebaseUser.uid, fallbackEmail);
      setOperatorEmailState(fallbackEmail);
    }
  }, [
    firebaseUser?.uid,
    workspace,
    session?.role,
    operatorEmailState,
    knownAdminEmails,
    hiddenSubAdminEmails,
    matchedSaleProfile?.ownerAdminEmail,
  ]);

  const masterEmailLowerComputed = useMemo(
    () => (workspace?.email || firebaseUser?.email || '').trim().toLowerCase(),
    [firebaseUser?.email, workspace?.email]
  );

  const isMasterAdmin = useMemo(
    () =>
      Boolean(
        firebaseUser &&
          workspace &&
          session?.role === 'admin' &&
          effectiveAdminEmail === masterEmailLowerComputed
      ),
    [firebaseUser, workspace, session?.role, effectiveAdminEmail, masterEmailLowerComputed]
  );

  const reportOperatorEmail = effectiveAdminEmail;

  const handleLoadPeriodOrders = useCallback(
    async (params: {
      datePrefix?: string;
      dateFrom?: string;
      dateTo?: string;
      paymentStatus?: 'paid' | 'unpaid' | '';
      unpaidOnly?: boolean;
      staffName?: string;
      limit?: number;
      fetchAll?: boolean;
    }) => {
      if (!wsSubRef.current || session?.role === 'warehouse') return [];
      return wsSubRef.current.loadPeriodOrders({
        ...params,
        operatorEmail: effectiveAdminEmail || session?.operatorEmail || '',
        staffName:
          session?.role === 'sale' && session?.saleName
            ? session.saleName.trim()
            : params.staffName,
      });
    },
    [effectiveAdminEmail, session?.operatorEmail, session?.role, session?.saleName]
  );

  const handleLoadDueOrders = useCallback(
    () => handleLoadPeriodOrders({ unpaidOnly: true, limit: 1000 }),
    [handleLoadPeriodOrders]
  );

  // Automatically hydrate ALL historical orders (all dates) for the logged-in Sale name
  // and re-sync whenever the Sale switches Admin accounts.
  const preloadedSaleOrdersScopeRef = useRef('');
  useEffect(() => {
    if (
      !firebaseUser?.uid ||
      !hasWorkspace ||
      session?.role !== 'sale' ||
      !session.saleName?.trim() ||
      !effectiveAdminEmail ||
      operationalSyncHalted
    ) {
      return;
    }
    const cleanSaleName = session.saleName.trim();
    const saleScopeSig = `${firebaseUser.uid}|${effectiveAdminEmail}|${normalizeSaleKey(cleanSaleName)}`;
    if (preloadedSaleOrdersScopeRef.current === saleScopeSig) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || !wsSubRef.current) return;
      preloadedSaleOrdersScopeRef.current = saleScopeSig;
      setLoadingSaleOrders(true);
      void wsSubRef.current
        .loadPeriodOrders({
          operatorEmail: effectiveAdminEmail,
          staffName: cleanSaleName,
          fetchAll: true,
          limit: 999,
        })
        .finally(() => {
          if (!cancelled) {
            setLoadingSaleOrders(false);
          }
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    firebaseUser?.uid,
    hasWorkspace,
    session?.role,
    session?.saleName,
    effectiveAdminEmail,
    operationalSyncHalted,
  ]);

  const preloadedDueScopeRef = useRef('');
  useEffect(() => {
    if (
      !firebaseUser?.uid ||
      !hasWorkspace ||
      session?.role === 'warehouse' ||
      session?.role === 'sale' ||
      (!pagination.hasMoreOrders && !operationalSyncHalted)
    ) {
      return;
    }
    const scopeSig = `${firebaseUser.uid}|${effectiveAdminEmail}|${session?.role || ''}|${session?.saleName || ''}`;
    if (preloadedDueScopeRef.current === scopeSig) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || !wsSubRef.current) return;
      preloadedDueScopeRef.current = scopeSig;
      void wsSubRef.current.loadPeriodOrders({
        unpaidOnly: true,
        limit: 500,
        mongoOnly: true,
        operatorEmail: effectiveAdminEmail || session?.operatorEmail || '',
      });
    }, 3200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    firebaseUser?.uid,
    hasWorkspace,
    session?.role,
    session?.saleName,
    session?.operatorEmail,
    effectiveAdminEmail,
    pagination.hasMoreOrders,
    operationalSyncHalted,
    handleLoadPeriodOrders,
  ]);

  // Live Sale Web App Presence Heartbeat (tracks when a Sale signs in / navigates / closes tab)
  useEffect(() => {
    if (
      !firebaseUser?.uid ||
      !hasWorkspace ||
      operationalSyncHalted ||
      session?.role !== 'sale' ||
      !session.saleName
    ) {
      if (
        activeSalePresenceRef.current &&
        firebaseUser?.uid === activeSalePresenceRef.current.uid &&
        session?.role !== 'sale' &&
        !deletingAccountRef.current
      ) {
        void markSalePresenceOfflineFs(
          activeSalePresenceRef.current.uid,
          activeSalePresenceRef.current.presenceId
        );
      }
      activeSalePresenceRef.current = null;
      return;
    }

    const uid = firebaseUser.uid;
    const saleDisplayName = session.saleName.trim();
    const saleKey = normalizeSaleKey(saleDisplayName);
    if (!saleKey) return;

    const { presenceId, loggedInAt } = getOrCreateTabSalePresence(`${uid}:${saleKey}`);
    const prev = activeSalePresenceRef.current;
    if (prev && prev.uid === uid && prev.presenceId !== presenceId && !deletingAccountRef.current) {
      void markSalePresenceOfflineFs(prev.uid, prev.presenceId);
    }
    activeSalePresenceRef.current = { uid, presenceId };

    const ownerAdmin = (effectiveAdminEmail || masterEmailLowerComputed).trim().toLowerCase();

    const pingOnline = () => {
      if (deletingAccountRef.current || auth.currentUser?.uid !== uid) return;
      void upsertSalePresenceFs(uid, {
        presenceId,
        saleName: saleDisplayName,
        saleKey,
        ownerAdminEmail: ownerAdmin,
        online: true,
        activePage: activePageRef.current || 'dashboard',
        deviceType: detectPresenceDeviceType(),
        loggedInAt,
      });
    };

    pingOnline();

    // 60s heartbeat reduces Firestore Free Tier writes by 75% while tab focus/navigation/unload sync instantly
    const heartbeat = window.setInterval(pingOnline, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        pingOnline();
      }
    };
    const onOnline = () => pingOnline();
    const onUnload = () => {
      if (deletingAccountRef.current) return;
      void markSalePresenceOfflineFs(uid, presenceId);
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);

    return () => {
      window.clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [
    firebaseUser?.uid,
    hasWorkspace,
    operationalSyncHalted,
    session?.role,
    session?.saleName,
    effectiveAdminEmail,
    masterEmailLowerComputed,
  ]);

  // Immediately update activePage in Sale's live presence when navigating between tabs
  useEffect(() => {
    if (
      !firebaseUser?.uid ||
      !hasWorkspace ||
      operationalSyncHalted ||
      session?.role !== 'sale' ||
      !session.saleName ||
      !activeSalePresenceRef.current
    ) {
      return;
    }
    const saleDisplayName = session.saleName.trim();
    const saleKey = normalizeSaleKey(saleDisplayName);
    if (!saleKey) return;
    const { presenceId, loggedInAt } = getOrCreateTabSalePresence(
      `${firebaseUser.uid}:${saleKey}`
    );
    void upsertSalePresenceFs(firebaseUser.uid, {
      presenceId,
      saleName: saleDisplayName,
      saleKey,
      ownerAdminEmail: (effectiveAdminEmail || masterEmailLowerComputed).trim().toLowerCase(),
      online: true,
      activePage,
      deviceType: detectPresenceDeviceType(),
      loggedInAt,
    });
  }, [
    activePage,
    firebaseUser?.uid,
    hasWorkspace,
    operationalSyncHalted,
    session?.role,
    session?.saleName,
    effectiveAdminEmail,
    masterEmailLowerComputed,
  ]);

  // Real-time Sale Presence Subscription (Strictly Master Admin ONLY)
  useEffect(() => {
    if (!firebaseUser?.uid || !hasWorkspace || !isMasterAdmin || operationalSyncHalted) {
      if (!firebaseUser?.uid || !hasWorkspace || !isMasterAdmin) {
        setSalePresenceList([]);
      }
      return;
    }
    const unsub = subscribeToSalePresence(
      firebaseUser.uid,
      (items) => setSalePresenceList(items),
      () => {
        // Presence subscription error is non-fatal for core POS operation
      }
    );
    return () => unsub();
  }, [firebaseUser?.uid, hasWorkspace, isMasterAdmin, operationalSyncHalted]);

  // Real-time Sale Staff Activity Log Subscription (Strictly Master Admin ONLY)
  useEffect(() => {
    if (!firebaseUser?.uid || !hasWorkspace || !isMasterAdmin || operationalSyncHalted) {
      if (!firebaseUser?.uid || !hasWorkspace || !isMasterAdmin) {
        setSaleActivityLogs([]);
      }
      setLoadingActivityLogs(false);
      return;
    }
    setLoadingActivityLogs(true);
    const unsub = subscribeToSaleActivityLogs(
      firebaseUser.uid,
      (items) => {
        setSaleActivityLogs(items);
        setLoadingActivityLogs(false);
      },
      () => {
        setLoadingActivityLogs(false);
      }
    );
    return () => unsub();
  }, [firebaseUser?.uid, hasWorkspace, isMasterAdmin, operationalSyncHalted]);

  const recordSaleActivity = useCallback(
    (payload: {
      actionType: SaleActivityActionType;
      targetId?: string;
      orderNumber?: string;
      customerName?: string;
      amount?: number;
      summary: string;
    }) => {
      if (!firebaseUser?.uid || session?.role !== 'sale' || !session.saleName) return;
      const saleDisplayName = session.saleName.trim();
      const saleKey = normalizeSaleKey(saleDisplayName);
      if (!saleKey) return;
      void logSaleActivityFs(firebaseUser.uid, {
        saleName: saleDisplayName,
        saleKey,
        ownerAdminEmail: (effectiveAdminEmail || masterEmailLowerComputed).trim().toLowerCase(),
        actionType: payload.actionType,
        targetId: payload.targetId,
        orderNumber: payload.orderNumber,
        customerName: payload.customerName,
        amount: payload.amount,
        summary: payload.summary,
      });
    },
    [firebaseUser?.uid, session?.role, session?.saleName, effectiveAdminEmail, masterEmailLowerComputed]
  );

  const runStockLogAutoPurge = useCallback(
    async (force = false): Promise<number> => {
      const uid = firebaseUser?.uid;
      if (
        !uid ||
        !hasWorkspace ||
        operationalSyncHalted ||
        session?.role === 'sale' ||
        session?.role === 'warehouse' ||
        deletingAccountRef.current ||
        auth.currentUser?.uid !== uid ||
        stockPurgeInFlightRef.current
      ) {
        return 0;
      }

      const nowMs = Date.now();
      const cooldownMs = 6 * 60 * 60_000;
      if (!force && nowMs - stockPurgeLastRunRef.current < cooldownMs) {
        return 0;
      }

      const storageKey = `drpos_stock_autopurge_v1_${uid}`;
      if (!force) {
        try {
          const lastSaved = Number(window.localStorage.getItem(storageKey) || '0');
          if (Number.isFinite(lastSaved) && nowMs - lastSaved < cooldownMs) {
            stockPurgeLastRunRef.current = lastSaved;
            return 0;
          }
        } catch {
          // Ignore storage restrictions
        }
      }

      stockPurgeInFlightRef.current = true;
      try {
        const res = await purgeExpiredStockLogsFs(uid);
        stockPurgeLastRunRef.current = Date.now();
        try {
          window.localStorage.setItem(storageKey, String(stockPurgeLastRunRef.current));
        } catch {
          // Ignore storage restrictions
        }
        if (res.deletedIds.length > 0) {
          wsSubRef.current?.evictStockLogs(res.deletedIds);
        }
        if (res.deletedCount > 0) {
          setAutoClearedStockCount(res.deletedCount);
        }
        return res.deletedCount;
      } finally {
        stockPurgeInFlightRef.current = false;
      }
    },
    [firebaseUser?.uid, hasWorkspace, operationalSyncHalted, session?.role]
  );

  const runActivityLogAutoPurge = useCallback(
    async (force = false): Promise<number> => {
      const uid = firebaseUser?.uid;
      if (
        !uid ||
        !hasWorkspace ||
        !isMasterAdmin ||
        operationalSyncHalted ||
        deletingAccountRef.current ||
        auth.currentUser?.uid !== uid ||
        activityPurgeInFlightRef.current
      ) {
        return 0;
      }

      const nowMs = Date.now();
      const cooldownMs = 6 * 60 * 60_000;
      if (!force && nowMs - activityPurgeLastRunRef.current < cooldownMs) {
        return 0;
      }

      const storageKey = `drpos_activity_autopurge_v1_${uid}`;
      if (!force) {
        try {
          const lastSaved = Number(window.localStorage.getItem(storageKey) || '0');
          if (Number.isFinite(lastSaved) && nowMs - lastSaved < cooldownMs) {
            activityPurgeLastRunRef.current = lastSaved;
            return 0;
          }
        } catch {
          // Ignore storage restrictions
        }
      }

      activityPurgeInFlightRef.current = true;
      try {
        const res = await purgeExpiredActivityLogsFs(uid);
        activityPurgeLastRunRef.current = Date.now();
        try {
          window.localStorage.setItem(storageKey, String(activityPurgeLastRunRef.current));
        } catch {
          // Ignore storage restrictions
        }
        if (res.deletedIds.length > 0) {
          const rm = new Set(res.deletedIds);
          setSaleActivityLogs((prev) => prev.filter((item) => !rm.has(item.id)));
        }
        if (res.deletedCount > 0) {
          setAutoClearedActivityCount(res.deletedCount);
        }
        return res.deletedCount;
      } finally {
        activityPurgeInFlightRef.current = false;
      }
    },
    [firebaseUser?.uid, hasWorkspace, isMasterAdmin, operationalSyncHalted]
  );

  // Automatic 30-day cleanup scheduler for Stock Logs (deferred on mount with 6h persistent cooldown)
  useEffect(() => {
    if (
      !firebaseUser?.uid ||
      !hasWorkspace ||
      operationalSyncHalted ||
      session?.role === 'sale' ||
      session?.role === 'warehouse'
    ) {
      return;
    }
    const bootTimer = window.setTimeout(() => {
      void runStockLogAutoPurge(false);
    }, 4000);
    const timer = window.setInterval(() => {
      void runStockLogAutoPurge(false);
    }, 6 * 60 * 60 * 1000);
    return () => {
      window.clearTimeout(bootTimer);
      window.clearInterval(timer);
    };
  }, [firebaseUser?.uid, hasWorkspace, operationalSyncHalted, session?.role, runStockLogAutoPurge]);

  // Automatic 30-day cleanup scheduler for Sale Activity Logs (deferred on mount with 6h persistent cooldown)
  useEffect(() => {
    if (!firebaseUser?.uid || !hasWorkspace || !isMasterAdmin || operationalSyncHalted) {
      return;
    }
    const bootTimer = window.setTimeout(() => {
      void runActivityLogAutoPurge(false);
    }, 4500);
    const timer = window.setInterval(() => {
      void runActivityLogAutoPurge(false);
    }, 6 * 60 * 60 * 1000);
    return () => {
      window.clearTimeout(bootTimer);
      window.clearInterval(timer);
    };
  }, [firebaseUser?.uid, hasWorkspace, isMasterAdmin, operationalSyncHalted, runActivityLogAutoPurge]);

  // Master Admin, Sub-Admins, Sales, and Warehouse Managers remain strictly isolated
  // to their own operatorEmail scope (never mixing Master Admin & Sub-Admin reports).
  const visibleOrders = useMemo(() => {
    if (!workspace || !session) return [];
    if (session.role === 'warehouse') {
      const targetAdmin = effectiveAdminEmail;
      const masterWsEmail = workspace.email.trim().toLowerCase();
      if (!targetAdmin) return [];
      return workspace.orders
        .filter((o) => {
          const op = (o.operatorEmail || o.createdByEmail || '').trim().toLowerCase();
          return (op || masterWsEmail) === targetAdmin;
        })
        .map((o) => ({
          ...o,
          subtotalAmount: 0,
          discountValue: 0,
          discountAmount: 0,
          totalAmount: 0,
          totalCost: 0,
          items: o.items.map((it) => ({
            ...it,
            unitPrice: 0,
            catalogUnitPrice: undefined,
            costPrice: 0,
          })),
        }));
    }
    if (session.role === 'sale') {
      const targetSale = normalizeSaleKey(session.saleName || '');
      if (!targetSale) return [];
      return workspace.orders.filter(
        (o) =>
          normalizeSaleKey(o.staffName) === targetSale &&
          (o.operatorEmail || o.createdByEmail || workspace.email).trim().toLowerCase() ===
            effectiveAdminEmail
      );
    }
    return workspace.orders.filter(
      (o) =>
        (o.operatorEmail || o.createdByEmail || workspace.email).trim().toLowerCase() ===
        effectiveAdminEmail
    );
  }, [workspace, session, effectiveAdminEmail]);

  // Ensure Admin/Sub-Admin accounts whose orders fall behind other accounts in the initial global window
  // immediately hydrate their own recent sales reports instead of appearing empty or incomplete.
  const preloadedAdminEmptyScopeRef = useRef('');
  useEffect(() => {
    if (
      !firebaseUser?.uid ||
      !hasWorkspace ||
      session?.role !== 'admin' ||
      !effectiveAdminEmail ||
      visibleOrders.length >= 20 ||
      !pagination.hasMoreOrders ||
      operationalSyncHalted
    ) {
      return;
    }
    const adminScopeSig = `${firebaseUser.uid}|${effectiveAdminEmail}`;
    if (preloadedAdminEmptyScopeRef.current === adminScopeSig) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || !wsSubRef.current) return;
      preloadedAdminEmptyScopeRef.current = adminScopeSig;
      setLoadingSaleOrders(true);
      void wsSubRef.current
        .loadPeriodOrders({
          operatorEmail: effectiveAdminEmail,
          limit: 200,
        })
        .finally(() => {
          if (!cancelled) {
            setLoadingSaleOrders(false);
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    firebaseUser?.uid,
    hasWorkspace,
    session?.role,
    effectiveAdminEmail,
    visibleOrders.length,
    pagination.hasMoreOrders,
    operationalSyncHalted,
  ]);

  const visibleProducts = useMemo(() => {
    if (!workspace || !session) return [];
    if (session.role === 'warehouse') {
      const targetAdmin = effectiveAdminEmail;
      const masterWsEmail = workspace.email.trim().toLowerCase();
      if (!targetAdmin) return [];
      return workspace.products
        .filter((p) => {
          const op = (p.operatorEmail || '').trim().toLowerCase();
          return (op || masterWsEmail) === targetAdmin;
        })
        .map((p) => ({
          ...p,
          costPrice: 0,
          sellingPrice: 0,
          promotion: 0,
        }));
    }
    return workspace.products.filter(
      (p) => (p.operatorEmail || workspace.email).trim().toLowerCase() === effectiveAdminEmail
    );
  }, [workspace, session, effectiveAdminEmail]);

  const visibleStaff = useMemo(() => {
    if (!workspace || !session || session.role === 'warehouse') return [];
    return workspace.staff.filter(
      (s) => (s.operatorEmail || workspace.email).trim().toLowerCase() === effectiveAdminEmail
    );
  }, [workspace, session, effectiveAdminEmail]);

  const visiblePriceRecords = useMemo(() => {
    if (!workspace || !session || session.role === 'warehouse') return [];
    return workspace.priceRecords.filter(
      (r) => (r.operatorEmail || workspace.email).trim().toLowerCase() === effectiveAdminEmail
    );
  }, [workspace, session, effectiveAdminEmail]);

  const visibleSaleProfiles = useMemo(() => {
    if (!workspace || !session || session.role === 'warehouse') return [];
    return (workspace.settings.saleProfiles || []).filter(
      (sp) => (sp.ownerAdminEmail || workspace.email).trim().toLowerCase() === effectiveAdminEmail
    );
  }, [workspace, session, effectiveAdminEmail]);

  const visibleSalePresenceList = useMemo(() => {
    if (!workspace || !isMasterAdmin) return [];
    return salePresenceList.filter(
      (p) => (p.ownerAdminEmail || workspace.email).trim().toLowerCase() === effectiveAdminEmail
    );
  }, [workspace, isMasterAdmin, salePresenceList, effectiveAdminEmail]);

  const visibleSaleActivityLogs = useMemo(() => {
    if (!workspace || !isMasterAdmin) return [];
    return saleActivityLogs.filter(
      (log) =>
        (log.ownerAdminEmail || workspace.email).trim().toLowerCase() === effectiveAdminEmail
    );
  }, [workspace, isMasterAdmin, saleActivityLogs, effectiveAdminEmail]);

  const effectiveInvoiceLanguage: LanguageCode = useMemo(
    () =>
      resolveAdminInvoiceLanguage(
        workspace?.settings,
        effectiveAdminEmail,
        masterEmailLowerComputed
      ),
    [workspace?.settings, effectiveAdminEmail, masterEmailLowerComputed]
  );

  const effectiveCurrency: CurrencyCode = useMemo(
    () =>
      resolveAdminCurrency(
        workspace?.settings,
        effectiveAdminEmail,
        masterEmailLowerComputed
      ),
    [workspace?.settings, effectiveAdminEmail, masterEmailLowerComputed]
  );

  const scopedSettings = useMemo(() => {
    if (!workspace) return null;
    return {
      ...workspace.settings,
      darkMode: effectiveDarkMode,
      soundEnabled: effectiveSoundEnabled,
      language: effectiveLanguage,
      invoiceLanguage: effectiveInvoiceLanguage,
      currency: effectiveCurrency,
      saleProfiles: visibleSaleProfiles,
    };
  }, [
    workspace,
    effectiveDarkMode,
    effectiveSoundEnabled,
    effectiveLanguage,
    effectiveInvoiceLanguage,
    effectiveCurrency,
    visibleSaleProfiles,
  ]);

  const visibleStockLogs = useMemo(() => {
    if (!workspace || !session) return [];
    if (session.role === 'sale' || session.role === 'warehouse') return [];
    return workspace.stockLogs.filter(
      (l) =>
        (l.operatorEmail || workspace.email).trim().toLowerCase() === effectiveAdminEmail &&
        !isTimestampExpired(l.createdAt)
    );
  }, [workspace, session, effectiveAdminEmail]);

  const hideWarehouse = Boolean(activeAccessRule?.hideWarehouseReports);
  const blockedPages = useMemo(
    () =>
      session?.role === 'sale' || session?.role === 'warehouse'
        ? []
        : activeAccessRule?.blockedPages || [],
    [activeAccessRule, session?.role]
  );

  useEffect(() => {
    if (session?.role === 'warehouse') {
      if (!WAREHOUSE_ALLOWED_PAGES.includes(activePage)) {
        setActivePage('products');
      }
      return;
    }
    if (session?.role === 'sale') {
      if (!SALE_ALLOWED_PAGES.includes(activePage)) {
        setActivePage('dashboard');
      }
      return;
    }
    if (activePage !== 'settings' && blockedPages.includes(activePage)) {
      const firstAllowed =
        NAV_ITEMS.map((n) => n.id).find((id) => !blockedPages.includes(id)) || 'settings';
      setActivePage(firstAllowed);
    }
  }, [activePage, blockedPages, session?.role]);

  const todayOrdersForBell = useMemo(
    () => visibleOrders.filter((o) => o.date === todayDateKey),
    [visibleOrders, todayDateKey]
  );

  const lowStockItems = useMemo(
    () => visibleProducts.filter((p) => p.stock <= 10),
    [visibleProducts]
  );

  const duePaymentItems = useMemo(
    () =>
      session?.role === 'warehouse'
        ? []
        : visibleOrders.filter((o) => o.paymentStatus === 'unpaid' || Boolean(o.dueDate)),
    [visibleOrders, session?.role]
  );

  const dueAlertItems = useMemo(() => {
    const todayIso = todayLocalISO();
    return duePaymentItems.filter((o) => {
      if (o.paymentStatus === 'paid') return false;
      const d = String(o.dueDate || '').trim();
      return /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= todayIso;
    });
  }, [duePaymentItems]);

  const activePageDbDeps = PAGE_DB_DEPS[activePage] || [];
  const activePageLoadedCount = activePageDbDeps.filter((k) => collectionsLoaded[k]).length;
  const isActivePageDbFetching =
    !operationalSyncHalted &&
    !apiError &&
    activePageDbDeps.length > 0 &&
    activePageLoadedCount < activePageDbDeps.length;
  const activePageDbTarget =
    activePageDbDeps.length > 0
      ? Math.min(94, Math.round(28 + (activePageLoadedCount / activePageDbDeps.length) * 64))
      : 94;

  useEffect(() => {
    if (!usedBootCache && isActivePageDbFetching) {
      setDbCardHolding(true);
    } else if (operationalSyncHalted || apiError) {
      setDbCardHolding(false);
    }
  }, [usedBootCache, isActivePageDbFetching, operationalSyncHalted, apiError]);

  const t = TRANSLATIONS[effectiveLanguage] || TRANSLATIONS.kh;

  // Auto-sync Web Push device subscription whenever permission is granted & role/operator/language/sound changes
  useEffect(() => {
    const caps = getPushCapabilities();
    if (caps.requiresIOSInstall) {
      setPushState('ios-install-required');
      return;
    }
    if (!caps.supported) {
      setPushState('unsupported');
      return;
    }
    if (caps.permission === 'denied') {
      setPushState('permission-denied');
      return;
    }
    if (!effectiveSoundEnabled) {
      setPushState('muted');
    } else if (caps.permission === 'default') {
      setPushState('permission-default');
    }

    if (caps.permission !== 'granted' || !firebaseUser || !session || !workspace) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const idToken = await firebaseUser.getIdToken();
          if (!idToken || cancelled) return;
          const res = await subscribeDeviceToOrderPush(
            {
              idToken,
              role: session.role,
              operatorEmail: effectiveAdminEmail,
              saleName: session.role === 'sale' ? session.saleName : '',
              language: effectiveLanguage,
              soundEnabled: effectiveSoundEnabled,
            },
            { promptPermission: false }
          );
          if (!cancelled && res.reason) {
            setPushState(res.reason);
          }
        } catch {
          // Retry on next state change
        }
      })();
    }, 800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    firebaseUser,
    session,
    workspace,
    effectiveAdminEmail,
    effectiveLanguage,
    effectiveSoundEnabled,
  ]);

  const handleEnableBackgroundPush = useCallback(async () => {
    primeNewOrderNotificationAudio();
    const caps = getPushCapabilities();
    if (caps.requiresIOSInstall) {
      setPushState('ios-install-required');
      return;
    }
    if (!caps.supported) {
      setPushState('unsupported');
      return;
    }
    if (!firebaseUser || !session) return;
    setPushState('subscribing');
    try {
      const idToken = await firebaseUser.getIdToken(true);
      const res = await subscribeDeviceToOrderPush(
        {
          idToken,
          role: session.role,
          operatorEmail: effectiveAdminEmail,
          saleName: session.role === 'sale' ? session.saleName : '',
          language: effectiveLanguage,
          soundEnabled: effectiveSoundEnabled,
        },
        { promptPermission: true }
      );
      setPushState(res.reason || (res.ok ? 'active' : 'permission-default'));
      if (res.ok) {
        setPushBannerDismissed(true);
        dismissPushBannerSession();
      }
    } catch {
      setPushState('error');
    }
  }, [
    firebaseUser,
    session,
    effectiveAdminEmail,
    effectiveLanguage,
    effectiveSoundEnabled,
  ]);

  const handleTestPushAndVoice = useCallback(async (): Promise<{
    ok: boolean;
    error?: string;
  }> => {
    primeNewOrderNotificationAudio();
    playNewOrderNotification(true, 'TEST', effectiveLanguage);
    if (!firebaseUser) return { ok: false, error: t.pushAlerts.testSentFail };
    try {
      const idToken = await firebaseUser.getIdToken();
      if (!idToken) return { ok: false, error: t.pushAlerts.testSentFail };
      const res = await sendTestOrderPushApi(idToken, effectiveLanguage);
      if (!res.ok) {
        return { ok: false, error: res.error || t.pushAlerts.testSentFail };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: t.pushAlerts.testSentFail };
    }
  }, [firebaseUser, effectiveLanguage, t.pushAlerts.testSentFail]);

  if (initializing || !splashDismissed) {
    return (
      <MotionConfig reducedMotion="user">
        <AppBootSplash
          stage={initializing ? bootStage : 'ready'}
          onComplete={() => setSplashDismissed(true)}
        />
      </MotionConfig>
    );
  }

  if (firebaseUser && session && !workspace && (firestoreSyncHalted || apiError)) {
    return (
      <MotionConfig reducedMotion="user">
        <div className="min-h-dvh bg-background text-foreground flex items-center justify-center p-4">
          <Surface className="w-full max-w-md p-6 space-y-4 border-danger/35 shadow-float">
            <div className="flex items-start gap-3">
              <AlertTriangle className="h-6 w-6 text-danger shrink-0 mt-0.5" />
              <div className="space-y-1.5 min-w-0">
                <h2 className="text-base font-semibold text-foreground">
                  {firestoreSyncErrorKind === 'quota'
                    ? 'កូតា Cloud Firestore Free Tier បានពេញកំណត់'
                    : 'មិនអាចភ្ជាប់ទៅទិន្នន័យ Cloud Firestore'}
                </h2>
                <p className="text-sm text-muted leading-relaxed">{apiError}</p>
              </div>
            </div>
            {firestoreSyncErrorKind === 'quota' && (
              <a
                href="https://console.firebase.google.com/project/device-streaming-82b54df4/firestore/databases/ai-studio-drpos-9cabd018-5fb5-407d-9beb-49c30ba87234/data?openUpgradeDialog=true"
                target="_blank"
                rel="noopener noreferrer"
                className="block w-full text-center rounded-control border border-primary/35 bg-primary/10 px-4 py-2.5 text-sm font-semibold text-primary hover:bg-primary/15"
              >
                បើក Firebase Console ដើម្បី Upgrade ផែនការ Firestore →
              </a>
            )}
            <div className="flex items-center gap-2.5 pt-1">
              {wsSubRef.current?.retry && (
                <button
                  type="button"
                  onClick={() => {
                    setApiError('');
                    setFirestoreSyncHalted(false);
                    setFirestoreSyncErrorKind('none');
                    wsSubRef.current?.retry?.();
                  }}
                  className="flex-1 min-h-10 rounded-control bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:brightness-105 cursor-pointer"
                >
                  ព្យាយាមម្ដងទៀត
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  if (wsSubRef.current) {
                    wsSubRef.current.unsubscribe();
                    wsSubRef.current = null;
                  }
                  await signOut(auth).catch(() => {});
                }}
                className="min-h-10 rounded-control border border-border bg-surface px-4 py-2 text-sm font-medium text-foreground hover:bg-background cursor-pointer"
              >
                ចាកចេញ
              </button>
            </div>
          </Surface>
        </div>
      </MotionConfig>
    );
  }

  // Mandatory Auth Gate (Lazy-loaded so signed-in mobile boots skip 150KB+ of auth UI)
  if (!firebaseUser || !session || !workspace) {
    return (
      <MotionConfig reducedMotion="user">
        <Suspense fallback={<AppBootSplash stage="suspense" />}>
          <AuthGate
            onSaveOperatorPref={(uid, opEmail) => {
              if (uid === firebaseUser?.uid) {
                setOperatorEmailState(opEmail || session?.email || '');
              }
            }}
            onSaveRolePref={(uid, pref) => {
              if (uid === firebaseUser?.uid) {
                setRoleState(pref);
                activeRoleRef.current = pref;
              }
            }}
          />
        </Suspense>
      </MotionConfig>
    );
  }

  const currency = effectiveCurrency;
  void licenseClockTick;
  const isExpired = isWorkspaceExpired(workspace.license);
  const telegramUrl = workspace.license?.telegramUrl || DEFAULT_TELEGRAM_URL;
  const hasQuotaBellAlert = Boolean(apiError && firestoreSyncErrorKind === 'quota');
  const showTopApiErrorBanner = Boolean(apiError && !hasQuotaBellAlert);
  const totalBellAlerts =
    todayOrdersForBell.length +
    lowStockItems.length +
    duePaymentItems.length +
    (hasQuotaBellAlert ? 1 : 0);

  const isSaleRole = session.role === 'sale';
  const isWarehouseRole = session.role === 'warehouse';
  const allowedNavItems = isWarehouseRole
    ? NAV_ITEMS.filter((item) => WAREHOUSE_ALLOWED_PAGES.includes(item.id))
    : isSaleRole
    ? NAV_ITEMS.filter((item) => SALE_ALLOWED_PAGES.includes(item.id))
    : NAV_ITEMS.filter(
        (item) => item.id === 'settings' || !blockedPages.includes(item.id)
      );

  const masterEmailLower = workspace.email.trim().toLowerCase();
  const rawAdminProfiles = workspace.settings.adminProfiles || [];
  const adminSwitchOptions: AdminProfile[] = rawAdminProfiles.some(
    (a) => a.email.trim().toLowerCase() === masterEmailLower
  )
    ? rawAdminProfiles.map((a) => ({
        ...a,
        isMaster: a.isMaster || a.email.trim().toLowerCase() === masterEmailLower,
        currency: resolveAdminCurrency(workspace.settings, a.email, masterEmailLower),
        invoiceLanguage: resolveAdminInvoiceLanguage(workspace.settings, a.email, masterEmailLower),
      }))
    : [
        {
          id: 'adm-master',
          name: workspace.settings.personalName || session.displayName || 'Master Admin',
          email: masterEmailLower,
          isMaster: true,
          currency: resolveAdminCurrency(workspace.settings, masterEmailLower, masterEmailLower),
          invoiceLanguage: resolveAdminInvoiceLanguage(
            workspace.settings,
            masterEmailLower,
            masterEmailLower
          ),
          createdAt: session.createdAt,
        },
        ...rawAdminProfiles.map((a) => ({
          ...a,
          currency: resolveAdminCurrency(workspace.settings, a.email, masterEmailLower),
          invoiceLanguage: resolveAdminInvoiceLanguage(workspace.settings, a.email, masterEmailLower),
        })),
      ];

  const saleVisibleAdminSwitchOptions = adminSwitchOptions.filter((adm) => {
    const em = adm.email.trim().toLowerCase();
    return adm.isMaster || em === masterEmailLower || !hiddenSubAdminEmails.has(em);
  });

  const activeAdminOption =
    adminSwitchOptions.find((a) => a.email.trim().toLowerCase() === effectiveAdminEmail) ||
    adminSwitchOptions[0];
  const activeAdminLabel = activeAdminOption?.name || effectiveAdminEmail;

  const handleQuickSwitchAdmin = (nextEmail: string) => {
    if (isWarehouseRole) return;
    const clean = nextEmail.trim().toLowerCase() || masterEmailLower;
    if (isSaleRole && hiddenSubAdminEmails.has(clean)) {
      return;
    }
    saveOperatorEmailPref(firebaseUser.uid, clean);
    activeAdminEmailRef.current = clean;
    setOperatorEmailState(clean);
    setBellOpen(false);
    setSaleSwitchOpen(false);
    setMobileMenuOpen(false);
    setZoomState({ url: null, title: '' });
  };

  const handleSignOut = async () => {
    setSaleSwitchOpen(false);
    setBellOpen(false);
    licenseSyncSeqRef.current += 1;
    try {
      const tk = await firebaseUser.getIdToken().catch(() => '');
      await unsubscribeDeviceFromOrderPush(tk);
    } catch {
      // Ignore push unsubscribe error on signout
    }
    if (activeSalePresenceRef.current) {
      await markSalePresenceOfflineFs(
        activeSalePresenceRef.current.uid,
        activeSalePresenceRef.current.presenceId
      ).catch(() => {});
      activeSalePresenceRef.current = null;
    }
    clearSalePresenceSessionKeys();
    if (wsSubRef.current) {
      wsSubRef.current.unsubscribe();
      wsSubRef.current = null;
    }
    saveOperatorEmailPref(firebaseUser.uid, '');
    clearRolePref(firebaseUser.uid);
    clearWorkspaceBootSnapshot(firebaseUser.uid);
    setSalePrefsState(null);
    setWarehousePrefsState(null);
    await signOut(auth);
  };

  const activeSaleAvatarUrl = (() => {
    if (!isSaleRole || !session.saleName) return '';
    const targetKey = normalizeSaleKey(session.saleName);
    if (!targetKey) return '';
    const allSaleProfiles = workspace.settings.saleProfiles || [];
    const allStaff = workspace.staff || [];

    // 1. Master Admin's SaleProfile avatar (stays identical when Sale switches Admin)
    const masterSaleProfile =
      allSaleProfiles.find(
        (sp) =>
          sp.active !== false &&
          normalizeSaleKey(sp.name) === targetKey &&
          (sp.ownerAdminEmail || masterEmailLower).trim().toLowerCase() === masterEmailLower &&
          Boolean(sp.avatarUrl?.trim())
      ) ||
      allSaleProfiles.find(
        (sp) =>
          normalizeSaleKey(sp.name) === targetKey &&
          (sp.ownerAdminEmail || masterEmailLower).trim().toLowerCase() === masterEmailLower &&
          Boolean(sp.avatarUrl?.trim())
      );
    if (masterSaleProfile?.avatarUrl?.trim()) {
      return masterSaleProfile.avatarUrl.trim();
    }

    // 2. Master Admin's Staff photo from full workspace.staff (not visibleStaff which is scoped per switched Admin)
    const masterStaffPhoto = allStaff.find(
      (st) =>
        normalizeSaleKey(st.name) === targetKey &&
        (st.operatorEmail || masterEmailLower).trim().toLowerCase() === masterEmailLower &&
        Boolean(st.photoUrl?.trim())
    );
    if (masterStaffPhoto?.photoUrl?.trim()) {
      return masterStaffPhoto.photoUrl.trim();
    }

    // 3. Fallback to matched/switched or any SaleProfile with a non-empty avatarUrl
    if (matchedSaleProfile?.avatarUrl?.trim()) {
      return matchedSaleProfile.avatarUrl.trim();
    }
    const anySaleProfile =
      allSaleProfiles.find(
        (sp) =>
          sp.active !== false &&
          normalizeSaleKey(sp.name) === targetKey &&
          Boolean(sp.avatarUrl?.trim())
      ) ||
      allSaleProfiles.find(
        (sp) => normalizeSaleKey(sp.name) === targetKey && Boolean(sp.avatarUrl?.trim())
      );
    if (anySaleProfile?.avatarUrl?.trim()) {
      return anySaleProfile.avatarUrl.trim();
    }

    // 4. Fallback to switched Admin's or any Admin's Staff photo
    const activeStaffPhoto = allStaff.find(
      (st) =>
        normalizeSaleKey(st.name) === targetKey &&
        (st.operatorEmail || masterEmailLower).trim().toLowerCase() === effectiveAdminEmail &&
        Boolean(st.photoUrl?.trim())
    );
    if (activeStaffPhoto?.photoUrl?.trim()) {
      return activeStaffPhoto.photoUrl.trim();
    }
    const anyStaffPhoto = allStaff.find(
      (st) => normalizeSaleKey(st.name) === targetKey && Boolean(st.photoUrl?.trim())
    );
    return (anyStaffPhoto?.photoUrl || '').trim();
  })();

  const networkSignalButtonNode = (
    <NetworkSpeedSignal
      onlineTitle={t.header.networkOnlineTitle}
      offlineTitle={t.header.networkOfflineTitle}
      onOnlineChange={setIsNetworkOnline}
    />
  );

  const saleDisplayName = session.saleName || session.displayName || 'Sale';
  const saleInitials = (() => {
    const parts = saleDisplayName.trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0].slice(0, 1)}${parts[1].slice(0, 1)}`.toUpperCase();
    }
    return saleDisplayName.slice(0, 2).toUpperCase() || 'S';
  })();

  const renderSaleSwitchPopover = (align: 'left' | 'right') => {
    if (!isSaleRole) return null;
    const positionClass =
      align === 'left'
        ? 'fixed inset-x-3 top-21 sm:absolute sm:inset-x-auto sm:left-0 sm:top-full sm:mt-2.5 sm:w-96 z-50'
        : 'fixed inset-x-3 top-16 sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2.5 sm:w-96 z-50';

    return (
      <AnimatePresence>
        {saleSwitchOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16, ease: 'easeOut' }}
              className="fixed inset-0 z-40 bg-foreground/20 backdrop-blur-[1px]"
              onClick={() => setSaleSwitchOpen(false)}
              aria-hidden="true"
            />
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-label={t.settings.saleSwitchAdminTitle}
              initial={{ opacity: 0, scale: 0.94, y: -8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: -6 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              style={{ transformOrigin: align === 'left' ? 'top left' : 'top right' }}
              className={positionClass}
            >
              <Surface className="p-4 shadow-float space-y-3.5 max-h-[75dvh] overflow-y-auto rounded-2xl">
                <div className="flex items-center justify-between gap-3 border-b border-border/60 pb-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="h-11 w-11 shrink-0 rounded-full p-[2px] bg-gradient-to-tr from-[#22c8e5] via-[#2ed7cb] to-[#49e3c4]">
                      <div className="h-full w-full rounded-full bg-surface overflow-hidden flex items-center justify-center text-xs font-bold text-foreground">
                        {activeSaleAvatarUrl ? (
                          <img
                            src={activeSaleAvatarUrl}
                            alt={saleDisplayName}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          saleInitials
                        )}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground truncate leading-snug">
                        {saleDisplayName}
                      </p>
                      <p className="text-xs text-muted truncate">
                        {t.settings.saleSwitchAdminTitle}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSaleSwitchOpen(false)}
                    aria-label={t.common.close}
                    className="inline-flex min-h-11 min-w-11 sm:min-h-9 sm:min-w-9 items-center justify-center rounded-full text-muted hover:text-foreground hover:bg-background cursor-pointer transition-colors shrink-0"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="space-y-2">
                  {saleVisibleAdminSwitchOptions.map((adm) => {
                    const admEmail = adm.email.trim().toLowerCase();
                    const isMaster = adm.isMaster || admEmail === masterEmailLower;
                    const isCurrent = admEmail === effectiveAdminEmail;
                    const admCurrMeta = getCurrencyMeta(
                      adm.currency ||
                        resolveAdminCurrency(workspace.settings, adm.email, masterEmailLower)
                    );
                    return (
                      <motion.button
                        key={adm.id || admEmail}
                        type="button"
                        whileTap={{ scale: 0.985 }}
                        onClick={() => handleQuickSwitchAdmin(adm.email)}
                        className={`w-full min-h-[56px] rounded-control border px-3.5 py-2.5 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                          isCurrent
                            ? 'border-primary/70 bg-primary/8'
                            : 'border-border/70 bg-background/55 hover:border-primary/50 hover:bg-background'
                        }`}
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-1.5 text-xs sm:text-sm min-w-0 flex-wrap">
                            <span className="font-semibold text-foreground truncate">
                              {adm.name}
                            </span>
                            <span aria-hidden="true" className="text-muted">·</span>
                            <span
                              className={`text-xs font-medium whitespace-nowrap shrink-0 ${
                                isMaster
                                  ? 'text-primary'
                                  : 'text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {isMaster ? t.common.masterAdmin : t.common.subAdmin}
                            </span>
                            <span aria-hidden="true" className="text-muted">·</span>
                            <span className="text-xs font-semibold text-foreground tabular-nums whitespace-nowrap shrink-0">
                              {admCurrMeta.inputLabel}
                            </span>
                          </div>
                          <p className="text-xs text-muted truncate">{adm.email}</p>
                        </div>

                        <div className="shrink-0">
                          {isCurrent ? (
                            <span className="inline-flex items-center gap-1 text-xs font-semibold text-primary whitespace-nowrap">
                              <CheckCircle2 className="h-4 w-4 shrink-0" />
                              <span>{t.settings.currentlyActiveBadge}</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 rounded-control bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground whitespace-nowrap shadow-xs">
                              <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" />
                              <span>{t.settings.switchBtn}</span>
                            </span>
                          )}
                        </div>
                      </motion.button>
                    );
                  })}
                </div>

                {saleVisibleAdminSwitchOptions.length <= 1 && (
                  <p className="text-xs text-muted leading-relaxed">
                    {t.settings.saleSingleAdminHint}
                  </p>
                )}
              </Surface>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    );
  };

  const bellPopoverNode = (
    <AnimatePresence>
      {bellOpen && (
        <>
          <div
            className="fixed inset-0 z-40 bg-transparent"
            onClick={() => setBellOpen(false)}
            aria-hidden="true"
          />
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6 }}
            className="fixed inset-x-3 top-16 sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-96 z-50"
          >
            <Surface className="p-4 shadow-float space-y-4 max-h-[75dvh] overflow-y-auto">
              <div className="flex items-center justify-between border-b border-border/60 pb-2.5">
                <span className="text-sm font-semibold">{t.header.notifications}</span>
                <button
                  type="button"
                  onClick={() => setBellOpen(false)}
                  className="min-h-10 px-2.5 text-xs font-medium text-muted hover:text-foreground cursor-pointer"
                >
                  {t.common.close}
                </button>
              </div>

              <PushAlertControlCard
                variant="popover"
                pushState={pushState}
                soundEnabled={effectiveSoundEnabled}
                onEnablePush={handleEnableBackgroundPush}
                onTestPushAndVoice={handleTestPushAndVoice}
              />

              {/* System Firestore Quota Notification (Shown inside Notifications Bell on Mobile & PC) */}
              {hasQuotaBellAlert && (
                <div
                  role="alert"
                  className="rounded-control border border-danger/40 bg-danger/10 p-3 text-xs text-danger space-y-2"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 text-danger shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-1.5 leading-relaxed">
                      <span className="block font-medium">{apiError}</span>
                      <a
                        href="https://console.firebase.google.com/project/device-streaming-82b54df4/firestore/databases/ai-studio-drpos-9cabd018-5fb5-407d-9beb-49c30ba87234/data?openUpgradeDialog=true"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-block font-semibold underline hover:opacity-80"
                      >
                        បើក Firebase Console ដើម្បីពិនិត្យ ឬ Upgrade ផែនការ Firestore →
                      </a>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2 pt-0.5">
                    {wsSubRef.current?.retry && (
                      <button
                        type="button"
                        onClick={() => {
                          setApiError('');
                          setFirestoreSyncHalted(false);
                          setFirestoreSyncErrorKind('none');
                          wsSubRef.current?.retry?.();
                        }}
                        className="min-h-8 rounded-control border border-danger/35 bg-surface px-2.5 text-[11px] font-semibold text-danger hover:bg-danger/10 cursor-pointer"
                      >
                        ព្យាយាមម្ដងទៀត
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setApiError('');
                        setFirestoreSyncErrorKind('none');
                      }}
                      className="min-h-8 px-2 text-[11px] font-semibold cursor-pointer hover:underline"
                    >
                      {t.common.close}
                    </button>
                  </div>
                </div>
              )}

              {/* 1. Daily Sales Reports (Strict today-only reset each day) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => navigatePage('orders')}
                    className="text-xs font-semibold text-primary hover:underline cursor-pointer text-left"
                  >
                    {t.header.recentSales} ({todayOrdersForBell.length})
                  </button>
                  <span className="text-[11px] text-muted tabular-nums shrink-0">
                    {todayDateKey}
                  </span>
                </div>
                {todayOrdersForBell.length === 0 ? (
                  <p className="text-xs text-muted">{t.header.noTodaySales}</p>
                ) : (
                  <div className="max-h-52 overflow-y-auto space-y-0.5 pr-1">
                    {todayOrdersForBell.map((o) => (
                      <div
                        key={o.id}
                        className="flex justify-between gap-2 text-xs py-1.5 border-b border-border/30"
                      >
                        <span className="truncate">
                          {o.customerName} ({o.staffName}){o.time ? ` · ${o.time}` : ''}
                        </span>
                        <strong className="tabular-nums shrink-0">
                          {isWarehouseRole
                            ? `${o.items.reduce((s, it) => s + it.quantity, 0)} ${t.dashboard.itemsUnit}`
                            : formatMoney(o.totalAmount, currency)}
                        </strong>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 2. Low Stock <= 10 */}
              <div className="space-y-1.5">
                <button
                  type="button"
                  onClick={() => navigatePage('products')}
                  className="text-xs font-semibold text-danger hover:underline cursor-pointer"
                >
                  {t.header.lowStockAlert} ({lowStockItems.length})
                </button>
                {lowStockItems.length === 0 ? (
                  <p className="text-xs text-muted">{t.header.noLowStock}</p>
                ) : (
                  lowStockItems.slice(0, 5).map((p) => (
                    <div
                      key={p.id}
                      className="flex justify-between text-xs py-1.5 border-b border-border/30"
                    >
                      <span className="truncate pr-2">{p.name}</span>
                      <strong className="text-danger tabular-nums shrink-0">
                        {t.common.remaining} {p.stock}
                      </strong>
                    </div>
                  ))
                )}
              </div>

              {/* 3. Due Payment Customers (Hidden for Warehouse Manager) */}
              {!isWarehouseRole && (
                <div className="space-y-1.5">
                  <button
                    type="button"
                    onClick={() => navigatePage('due-payments')}
                    className="text-xs font-semibold text-accent hover:underline cursor-pointer"
                  >
                    {t.header.dueCustomerReport} ({duePaymentItems.length})
                  </button>
                  {duePaymentItems.length === 0 ? (
                    <p className="text-xs text-muted">{t.header.noDueCustomers}</p>
                  ) : (
                    duePaymentItems.slice(0, 4).map((d) => (
                      <div
                        key={d.id}
                        className="flex justify-between text-xs py-1.5 border-b border-border/30"
                      >
                        <span className="truncate pr-2">
                          {d.customerName} ({d.dueDate || t.common.unscheduled})
                        </span>
                        <strong className="tabular-nums shrink-0">
                          {formatMoney(d.totalAmount, currency)}
                        </strong>
                      </div>
                    ))
                  )}
                </div>
              )}
            </Surface>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );

  const alertBannersNode = (
    <>
      {/* License Expiration Alert Banner (All Devices: Desktop, Phone, Tablet) */}
      {isExpired && (
        <div
          role="alert"
          className="mx-3 sm:mx-6 mt-3 sm:mt-4 rounded-card border border-danger/55 bg-danger/12 p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="h-5 w-5 text-danger shrink-0 mt-0.5" />
            <div className="text-xs sm:text-sm text-foreground leading-relaxed">
              <strong className="text-danger">{t.header.expiredTitle}</strong>{' '}
              <span>{t.header.expiredBody}</span>
            </div>
          </div>
          <a
            href={telegramUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-10 items-center justify-center gap-2 rounded-control bg-primary px-3.5 py-2 text-xs sm:text-sm font-semibold text-primary-foreground shadow-xs hover:brightness-105 shrink-0"
          >
            <Send className="h-4 w-4 shrink-0" />
            <span>{t.header.contactDevTelegram}</span>
          </a>
        </div>
      )}

      {/* Background Push & Voice Notification Prompt (Mobile/Tablet & unsubscribed browsers) */}
      {!isExpired &&
        !pushBannerDismissed &&
        effectiveSoundEnabled &&
        (pushState === 'permission-default' || pushState === 'ios-install-required') && (
          <PushAlertControlCard
            variant="banner"
            pushState={pushState}
            soundEnabled={effectiveSoundEnabled}
            onEnablePush={handleEnableBackgroundPush}
            onTestPushAndVoice={handleTestPushAndVoice}
            onDismissBanner={() => {
              dismissPushBannerSession();
              setPushBannerDismissed(true);
            }}
          />
        )}

      {/* Error Banner (Non-quota errors only; quota warnings live in Notifications Bell) */}
      {showTopApiErrorBanner && (
        <div
          role="alert"
          className="mx-3 sm:mx-6 mt-3 sm:mt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-control border border-danger/40 bg-danger/10 px-3.5 sm:px-4 py-2.5 text-xs sm:text-sm text-danger"
        >
          <div className="min-w-0 space-y-1">
            <span className="block">{apiError}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {firestoreSyncErrorKind !== 'none' && wsSubRef.current?.retry && (
              <button
                type="button"
                onClick={() => {
                  setApiError('');
                  setFirestoreSyncHalted(false);
                  setFirestoreSyncErrorKind('none');
                  wsSubRef.current?.retry?.();
                }}
                className="min-h-9 rounded-control border border-danger/35 bg-surface px-2.5 text-xs font-semibold text-danger hover:bg-danger/10 cursor-pointer"
              >
                ព្យាយាមម្ដងទៀត
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setApiError('');
                setFirestoreSyncErrorKind('none');
              }}
              className="min-h-9 px-2 text-xs font-semibold cursor-pointer shrink-0"
            >
              {t.common.close}
            </button>
          </div>
        </div>
      )}
    </>
  );

  if (isSaleMobileMode && saleMobileView === 'home') {
    return (
      <LanguageProvider language={effectiveLanguage}>
        <MotionConfig reducedMotion="user">
          <SaleMobileHome
            saleName={session.saleName || session.displayName}
            avatarUrl={activeSaleAvatarUrl}
            activeAdminLabel={activeAdminLabel}
            totalBellAlerts={totalBellAlerts}
            bellOpen={bellOpen}
            onToggleBell={() => {
              setSaleSwitchOpen(false);
              setBellOpen((v) => !v);
            }}
            profileSwitchOpen={saleSwitchOpen}
            onToggleProfileSwitch={() => {
              setBellOpen(false);
              setSaleSwitchOpen((v) => !v);
            }}
            profileSwitchPopover={renderSaleSwitchPopover('left')}
            onSelectPage={navigatePage}
            networkSignalButton={networkSignalButtonNode}
            bellPopover={bellPopoverNode}
            banners={
              (dueAlertItems.length > 0 ||
                isExpired ||
                showTopApiErrorBanner ||
                (!isExpired &&
                  !pushBannerDismissed &&
                  effectiveSoundEnabled &&
                  (pushState === 'permission-default' ||
                    pushState === 'ios-install-required'))) ? (
                <div className="w-full max-w-xl mx-auto px-4 sm:px-6 space-y-2">
                  {dueAlertItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() => navigatePage('dashboard')}
                      className="w-full min-h-11 rounded-control border border-danger/35 bg-danger/5 px-3.5 py-2.5 text-left text-xs font-semibold text-danger flex items-center justify-between gap-2 cursor-pointer hover:bg-danger/10 transition-colors"
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        <span className="truncate">
                          {t.dashboard.dueAlertMobileNotice.replace(
                            '{n}',
                            String(dueAlertItems.length)
                          )}
                        </span>
                      </span>
                      <span className="shrink-0 underline">{t.dashboard.viewAllBtn}</span>
                    </button>
                  )}
                  {alertBannersNode}
                </div>
              ) : null
            }
          />
          <ImageZoomModal
            imageUrl={zoomState.url}
            title={zoomState.title}
            onClose={() => setZoomState({ url: null, title: '' })}
          />
        </MotionConfig>
      </LanguageProvider>
    );
  }

  return (
    <LanguageProvider language={effectiveLanguage}>
      <MotionConfig reducedMotion="user">
        <div className="min-h-dvh w-full bg-background text-foreground flex">
        {/* Desktop Sidebar (For Sale on Mobile & Tablet, strictly uses the 6-tab bottom bar) */}
        <aside
          className={
            isSaleRole
              ? isDesktop
                ? 'hidden lg:flex lg:w-68 shrink-0 flex-col border-r border-border/80 bg-surface sticky top-0 h-dvh'
                : 'hidden'
              : 'hidden md:flex md:w-64 lg:w-68 shrink-0 flex-col border-r border-border/80 bg-surface sticky top-0 h-dvh'
          }
        >
          <div className="p-4 border-b border-border/60">
            <DrPosLogo size={42} showTagline />
          </div>

          <nav className="flex-1 overflow-y-auto p-3 space-y-1" aria-label="Main Navigation">
            {allowedNavItems.map((item) => {
              const active = activePage === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActivePage(item.id)}
                  className={`w-full flex items-center gap-3 rounded-control px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'text-foreground hover:bg-background'
                  }`}
                >
                  <Icon3D name={item.icon} size={26} />
                  <span className="truncate">{t.nav[item.id]}</span>
                </button>
              );
            })}
          </nav>

          <div className="p-3.5 border-t border-border/60 text-xs space-y-2.5">
            {!isSaleRole && !isWarehouseRole && adminSwitchOptions.length > 1 && (
              <div className="space-y-1">
                <label className="flex items-center gap-1 text-[11px] font-semibold text-muted">
                  <ArrowLeftRight className="h-3 w-3 text-primary" /> {t.common.switchAccount}
                </label>
                <select
                  value={activeAdminEmail}
                  onChange={(e) => handleQuickSwitchAdmin(e.target.value)}
                  className="w-full rounded-control border border-border bg-background px-2 py-1.5 text-xs font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-primary/35 cursor-pointer"
                >
                  {adminSwitchOptions.map((adm) => {
                    const admSym = getCurrencyMeta(
                      adm.currency || resolveAdminCurrency(workspace.settings, adm.email, masterEmailLower)
                    ).symbol;
                    return (
                      <option key={adm.id || adm.email} value={adm.email.toLowerCase()}>
                        {adm.name} ({adm.isMaster ? t.common.masterAdmin : t.common.subAdmin} · {admSym})
                      </option>
                    );
                  })}
                </select>
              </div>
            )}
            <div className="flex items-center gap-2.5">
              {isSaleRole && activeSaleAvatarUrl && (
                <button
                  type="button"
                  onClick={() =>
                    setZoomState({
                      url: activeSaleAvatarUrl,
                      title: session.saleName || session.displayName,
                    })
                  }
                  title={session.saleName || session.displayName}
                  className="h-9 w-9 shrink-0 rounded-full p-[1.5px] bg-gradient-to-tr from-[#22c8e5] via-[#2ed7cb] to-[#49e3c4] cursor-pointer"
                >
                  <img
                    src={activeSaleAvatarUrl}
                    alt={session.saleName || session.displayName}
                    className="h-full w-full rounded-full object-cover bg-surface"
                  />
                </button>
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between text-muted">
                  <span
                    className={`flex items-center gap-1.5 font-medium ${
                      isNetworkOnline ? 'text-success' : 'text-danger'
                    }`}
                  >
                    {isNetworkOnline ? (
                      <Wifi className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    )}
                    {isNetworkOnline ? 'Realtime Sync' : 'Offline'}
                  </span>
                  <span className="font-semibold text-primary truncate max-w-[130px]">
                    {isWarehouseRole
                      ? t.common.warehouseManager
                      : session.role === 'sale'
                      ? `Sale: ${session.saleName}`
                      : activeAdminEmail === masterEmailLower
                      ? t.common.masterAdmin
                      : t.common.subAdmin}
                  </span>
                </div>
                <p className="truncate font-medium text-foreground" title={effectiveAdminEmail}>
                  {isWarehouseRole
                    ? `${session.warehouseName || session.displayName} · ${activeAdminLabel}`
                    : effectiveAdminEmail}
                </p>
              </div>
            </div>
            {isWarehouseRole && (
              <Button
                type="button"
                tone="danger"
                onClick={handleSignOut}
                className="w-full min-h-10 text-xs justify-center"
              >
                <LogOut className="h-3.5 w-3.5 shrink-0" />
                <span>{t.common.signOut}</span>
              </Button>
            )}
          </div>
        </aside>

        {/* Mobile Sidebar Drawer (Admin only; Sale uses 2x4 Home / 8-tab, Warehouse uses 3-tab bar) */}
        <AnimatePresence>
          {!isSaleRole && !isWarehouseRole && mobileMenuOpen && (
            <div className="fixed inset-0 z-50 md:hidden flex">
              <div
                className="fixed inset-0 bg-foreground/55 backdrop-blur-[2px]"
                onClick={() => setMobileMenuOpen(false)}
              />
              <motion.aside
                initial={{ x: -280 }}
                animate={{ x: 0 }}
                exit={{ x: -280 }}
                transition={{ duration: 0.18 }}
                className="relative z-10 w-72 max-w-[85vw] bg-surface h-dvh flex flex-col border-r border-border shadow-float"
              >
                <div className="p-4 border-b border-border/60 flex items-center justify-between gap-2">
                  <DrPosLogo size={36} />
                  <Button
                    tone="quiet"
                    onClick={() => setMobileMenuOpen(false)}
                    className="min-h-11 min-w-11 px-2.5"
                    aria-label={t.common.closeMenu}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
                <nav className="flex-1 overflow-y-auto p-3 space-y-1">
                  {allowedNavItems.map((item) => {
                    const active = activePage === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setActivePage(item.id);
                          setMobileMenuOpen(false);
                        }}
                        className={`w-full min-h-11 flex items-center gap-3 rounded-control px-3 py-2.5 text-sm font-medium cursor-pointer transition-colors ${
                          active
                            ? 'bg-primary text-primary-foreground shadow-xs'
                            : 'text-foreground hover:bg-background'
                        }`}
                      >
                        <Icon3D name={item.icon} size={24} />
                        <span className="truncate">{t.nav[item.id]}</span>
                      </button>
                    );
                  })}
                </nav>
                <div className="p-3.5 border-t border-border/60 text-xs space-y-2 pb-safe">
                  {!isSaleRole && adminSwitchOptions.length > 1 && (
                    <div className="space-y-1">
                      <label className="flex items-center gap-1 text-[11px] font-semibold text-muted">
                        <ArrowLeftRight className="h-3 w-3 text-primary" /> {t.common.switchAccount}
                      </label>
                      <select
                        value={activeAdminEmail}
                        onChange={(e) => handleQuickSwitchAdmin(e.target.value)}
                        className="w-full rounded-control border border-border bg-background px-2 py-1.5 text-xs font-medium text-foreground"
                      >
                        {adminSwitchOptions.map((adm) => {
                          const admSym = getCurrencyMeta(
                            adm.currency ||
                              resolveAdminCurrency(workspace.settings, adm.email, masterEmailLower)
                          ).symbol;
                          return (
                            <option key={adm.id || adm.email} value={adm.email.toLowerCase()}>
                              {adm.name} ({adm.isMaster ? t.common.masterAdmin : t.common.subAdmin} · {admSym})
                            </option>
                          );
                        })}
                      </select>
                    </div>
                  )}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-muted">
                      <span
                        className={`flex items-center gap-1.5 font-medium ${
                          isNetworkOnline ? 'text-success' : 'text-danger'
                        }`}
                      >
                        {isNetworkOnline ? (
                          <Wifi className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        ) : (
                          <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        )}
                        {isNetworkOnline ? 'Realtime Sync' : 'Offline'}
                      </span>
                      <span className="font-semibold text-primary">
                        {session.role === 'sale'
                          ? `Sale: ${session.saleName}`
                          : activeAdminEmail === masterEmailLower
                          ? t.common.masterAdmin
                          : t.common.subAdmin}
                      </span>
                    </div>
                    <p className="truncate font-medium text-foreground" title={activeAdminEmail}>
                      {activeAdminEmail}
                    </p>
                  </div>
                </div>
              </motion.aside>
            </div>
          )}
        </AnimatePresence>

        {/* Main Workspace Pane */}
        <div className="flex-1 min-w-0 flex flex-col">
          {/* Workspace Header (Clean single-row bar: App Profile on left, quick actions on right) */}
          <header className="sticky top-0 z-30 border-b border-border/80 bg-surface md:bg-surface/95 md:backdrop-blur-md px-3.5 md:px-6 h-14 md:h-auto md:py-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              {isSaleMobileMode ? (
                <button
                  type="button"
                  onClick={handleSaleMobileBackToHome}
                  title={t.common.back}
                  aria-label={t.common.back}
                  className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border/80 bg-background text-foreground shadow-xs hover:bg-surface active:scale-95 transition-all cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                >
                  <ArrowLeft className="h-5 w-5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    setActivePage(
                      !isSaleRole && !isWarehouseRole && blockedPages.includes('about')
                        ? 'dashboard'
                        : 'about'
                    )
                  }
                  title="DR-POS App Profile"
                  aria-label="DR-POS App Profile"
                  className="h-10 w-10 shrink-0 rounded-xl bg-white p-0.5 border border-border/80 shadow-xs overflow-hidden flex items-center justify-center cursor-pointer hover:border-primary/60 transition-colors"
                >
                  <img
                    src={APP_LOGO_URL}
                    alt="DR-POS"
                    className="h-full w-full object-contain"
                  />
                </button>
              )}
              <div
                className={
                  isSaleRole || isWarehouseRole ? 'min-w-0 flex-1' : 'hidden md:block min-w-0 flex-1'
                }
              >
                <div className="flex items-center gap-2.5 lg:gap-3 min-w-0 flex-wrap">
                  <h1 className="text-sm sm:text-base md:text-lg font-semibold text-foreground truncate leading-tight">
                    {t.nav[activePage]}
                  </h1>
                  {!isWarehouseRole && isDesktop && workspace.license?.expireAt && (
                    <LicenseCountdown
                      license={workspace.license}
                      variant="desktop-header"
                      expiredLabel={t.settings.statusExpired}
                    />
                  )}
                </div>
                <p className="text-[11px] sm:text-xs text-muted truncate">
                  {isWarehouseRole
                    ? `${t.common.warehouseManager}: ${session.warehouseName || session.displayName} · ${activeAdminLabel}`
                    : session.role === 'sale'
                    ? `Sale: ${session.saleName} · ${activeAdminLabel}`
                    : `${workspace.settings.businessName} · ${
                        activeAdminEmail === masterEmailLower ? t.common.masterAdmin : t.common.subAdmin
                      } · ${activeAdminEmail}`}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
              {/* Sale Profile Switch Account Trigger in Top Bar */}
              {isSaleRole && (
                <div className="relative shrink-0">
                  <motion.button
                    type="button"
                    onClick={() => {
                      setBellOpen(false);
                      setSaleSwitchOpen((v) => !v);
                    }}
                    whileTap={{ scale: 0.92 }}
                    aria-label={`${saleDisplayName} · ${t.settings.saleSwitchAdminTitle}`}
                    aria-expanded={saleSwitchOpen}
                    aria-haspopup="dialog"
                    className="inline-flex h-11 w-11 items-center justify-center rounded-full cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  >
                    <span className="h-9 w-9 rounded-full p-[2px] bg-gradient-to-tr from-[#22c8e5] via-[#2ed7cb] to-[#49e3c4] shadow-xs block">
                      <span className="h-full w-full rounded-full bg-surface overflow-hidden flex items-center justify-center text-xs font-bold text-foreground">
                        {activeSaleAvatarUrl ? (
                          <img
                            src={activeSaleAvatarUrl}
                            alt={saleDisplayName}
                            className="h-full w-full object-cover"
                          />
                        ) : saleDisplayName ? (
                          saleInitials
                        ) : (
                          <UserIcon className="h-4 w-4" />
                        )}
                      </span>
                    </span>
                  </motion.button>
                  {renderSaleSwitchPopover('right')}
                </div>
              )}

              {/* Accurate Online / Offline Signal Tower Indicator */}
              {networkSignalButtonNode}

              {/* Bell Notification Icon */}
              <div className="relative shrink-0">
                <motion.button
                  type="button"
                  onClick={() => {
                    setSaleSwitchOpen(false);
                    setBellOpen((v) => !v);
                  }}
                  whileHover={{ rotate: [0, -12, 12, -8, 6, 0], transition: { duration: 0.65 } }}
                  whileTap={{ scale: 0.9 }}
                  aria-label={t.header.notifications}
                  aria-expanded={bellOpen}
                  className={`relative inline-flex h-10 w-10 items-center justify-center rounded-full cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${
                    bellOpen
                      ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400'
                      : 'bg-transparent text-amber-600 hover:bg-amber-500/10 dark:text-amber-400'
                  }`}
                >
                  <motion.span
                    aria-hidden="true"
                    style={{ transformOrigin: '50% 18%' }}
                    animate={{ rotate: [0, -9, 9, -6, 5, -2, 0] }}
                    transition={{
                      duration: 1.05,
                      repeat: Infinity,
                      repeatDelay: totalBellAlerts > 0 ? 3.2 : 5.5,
                      ease: 'easeInOut',
                    }}
                    className="inline-flex items-center justify-center"
                  >
                    <Bell className="h-6 w-6 fill-amber-400/25 stroke-[2]" />
                  </motion.span>
                  {totalBellAlerts > 0 && (
                    <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-danger text-danger-foreground text-[10px] font-bold leading-none flex items-center justify-center tabular-nums shadow-xs ring-2 ring-surface">
                      {totalBellAlerts > 99 ? '99+' : totalBellAlerts}
                    </span>
                  )}
                </motion.button>

                {bellPopoverNode}
              </div>
            </div>
          </header>

          {alertBannersNode}

          {/* Main Active Module Content */}
          <main
            key={effectiveAdminEmail}
            className={`flex-1 p-3 sm:p-6 ${
              isSaleMobileMode
                ? 'pb-[max(1.5rem,env(safe-area-inset-bottom,0px))]'
                : isSaleRole
                ? isDesktop
                  ? 'pb-[calc(5.25rem+env(safe-area-inset-bottom,0px))] lg:pb-6'
                  : 'pb-[calc(5.25rem+env(safe-area-inset-bottom,0px))]'
                : 'pb-[calc(5.25rem+env(safe-area-inset-bottom,0px))] md:pb-6'
            }`}
          >
            {!usedBootCache && (isActivePageDbFetching || dbCardHolding) ? (
              <DatabaseProgressBar
                active={isActivePageDbFetching}
                targetProgress={activePageDbTarget}
                variant="card"
                label="កំពុងទាញរបាយការណ៍ពី Database.."
                resetKey={activePage}
                onComplete={() => setDbCardHolding(false)}
              />
            ) : (
              <>
                {usedBootCache && (
                  <DatabaseProgressBar
                    active={isActivePageDbFetching}
                    targetProgress={activePageDbTarget}
                    variant="banner"
                    label="កំពុងទាញរបាយការណ៍ពី Database.."
                    resetKey={activePage}
                    className="mb-4"
                  />
                )}
                <Suspense
                  fallback={
                    <DatabaseProgressBar
                      active
                      variant="card"
                      label="កំពុងដំណើរការ.."
                      resetKey={activePage}
                    />
                  }
                >
            {!isWarehouseRole && activePage === 'dashboard' && (
              <DashboardView
                orders={visibleOrders}
                products={visibleProducts}
                currency={currency}
                operatorEmail={reportOperatorEmail}
                saleName={isSaleRole ? session.saleName : undefined}
                isMasterAdmin={isMasterAdmin}
                salePresenceList={isMasterAdmin ? visibleSalePresenceList : undefined}
                saleProfiles={isMasterAdmin ? visibleSaleProfiles : undefined}
                saleActivityLogs={isMasterAdmin ? visibleSaleActivityLogs : undefined}
                loadingActivityLogs={isMasterAdmin ? loadingActivityLogs : false}
                onClearExpiredActivityLogs={
                  isMasterAdmin ? () => runActivityLogAutoPurge(true) : undefined
                }
                autoClearedActivityCount={isMasterAdmin ? autoClearedActivityCount : null}
                readOnly={isExpired}
                loadingSaleOrders={isSaleRole ? loadingSaleOrders : false}
                onLoadDueOrders={handleLoadDueOrders}
                onUpdateOrder={async (id, payload) => {
                  const targetOrder = visibleOrders.find((o) => o.id === id);
                  const ok = await runFsMutation(() => updateOrderFs(firebaseUser.uid, id, payload));
                  if (ok) {
                    const nextStatus = payload.paymentStatus ?? targetOrder?.paymentStatus;
                    const statusText =
                      nextStatus === 'paid' ? t.common.paid : t.common.unpaid;
                    recordSaleActivity({
                      actionType: 'payment_updated',
                      targetId: id,
                      orderNumber: targetOrder?.orderNumber,
                      customerName: targetOrder?.customerName,
                      amount: targetOrder?.totalAmount,
                      summary: `${statusText}${payload.dueDate ? ` · ${payload.dueDate}` : ''}`,
                    });
                  }
                  return ok;
                }}
                onNavigate={navigatePage}
              />
            )}

            {!isWarehouseRole && activePage === 'pos' && scopedSettings && (
              <PosView
                products={visibleProducts}
                orders={visibleOrders}
                problemCustomers={problemCustomers}
                staff={visibleStaff}
                settings={scopedSettings}
                currency={currency}
                hideWarehouse={hideWarehouse}
                lockedSaleName={session.role === 'sale' ? session.saleName : undefined}
                readOnly={isExpired}
                telegramUrl={telegramUrl}
                onZoomImage={(url, title) => setZoomState({ url, title })}
                onCreateOrder={async (payload) =>
                  runFsMutationWithError(async () => {
                    const effectivePayload =
                      session.role === 'sale' && session.saleName
                        ? { ...payload, staffName: session.saleName }
                        : payload;
                    const created = await createOrderFs(
                      firebaseUser.uid,
                      session.email,
                      effectiveAdminEmail,
                      session.displayName,
                      effectivePayload,
                      visibleOrders.length,
                      scopedSettings,
                      visibleStaff,
                      visibleProducts
                    );
                    recordSaleActivity({
                      actionType: 'order_created',
                      targetId: created.id,
                      orderNumber: created.orderNumber,
                      customerName: created.customerName,
                      amount: created.totalAmount,
                      summary: `${created.items.length} ${t.dashboard.itemsUnit} · ${created.storeName} / ${created.groupName} (${created.paymentStatus === 'paid' ? t.common.paid : t.common.unpaid})`,
                    });
                    if (!notifiedOrderIdsRef.current.has(created.id)) {
                      notifiedOrderIdsRef.current.add(created.id);
                      playNewOrderNotification(
                        effectiveSoundEnabled,
                        created.orderNumber,
                        effectiveLanguage
                      );
                    }
                    const pushPromise = firebaseUser
                      .getIdToken()
                      .then((tk) =>
                        notifyNewOrderPushApi(tk, {
                          id: created.id,
                          orderNumber: created.orderNumber,
                          customerName: created.customerName,
                          storeName: created.storeName,
                          groupName: created.groupName,
                          staffName: created.staffName,
                          totalAmount: created.totalAmount,
                          currency,
                          itemCount: created.items.length,
                          operatorEmail: created.operatorEmail,
                          createdByEmail: created.createdByEmail,
                        })
                      )
                      .catch(() => {});
                    await Promise.race([
                      pushPromise,
                      new Promise<void>((resolve) => setTimeout(resolve, 1500)),
                    ]);
                  })
                }
                onAddProblemCustomer={async (payload) => {
                  const ok = await runFsMutation(() =>
                    addProblemCustomerFs(firebaseUser.uid, payload)
                  );
                  if (ok) {
                    recordSaleActivity({
                      actionType: 'problem_customer_added',
                      customerName: payload.name,
                      summary: `${payload.phone}${payload.note ? ` · ${payload.note}` : ''}`,
                    });
                  }
                  return ok;
                }}
              />
            )}

            {activePage === 'orders' && scopedSettings && (
              <OrdersView
                orders={visibleOrders}
                products={visibleProducts}
                allProducts={workspace.products}
                staff={visibleStaff}
                settings={scopedSettings}
                currency={currency}
                hideWarehouse={hideWarehouse}
                hidePrices={isWarehouseRole}
                lockedSaleName={session.role === 'sale' ? session.saleName : undefined}
                readOnly={isWarehouseRole || isExpired}
                hasMoreOrders={pagination.hasMoreOrders}
                loadingMoreOrders={loadingMoreOrders}
                loadingSaleOrders={loadingSaleOrders}
                onLoadMoreOrders={handleLoadMoreOrders}
                onSearchOrdersServer={
                  isWarehouseRole
                    ? undefined
                    : async (q) => {
                        if (!wsSubRef.current) return;
                        await wsSubRef.current.searchOrdersFromMongo({
                          search: q,
                          operatorEmail: reportOperatorEmail,
                          ...(isSaleRole && session.saleName
                            ? { staffName: session.saleName.trim() }
                            : {}),
                          limit: 60,
                        });
                      }
                }
                onLoadPeriodOrders={isWarehouseRole ? undefined : handleLoadPeriodOrders}
                onZoomImage={(url, title) => setZoomState({ url, title })}
                onUpdateOrder={async (id, payload) => {
                  if (isWarehouseRole) return false;
                  const targetOrder = visibleOrders.find((o) => o.id === id);
                  const ok = await runFsMutation(() =>
                    updateOrderFs(
                      firebaseUser.uid,
                      id,
                      session.role === 'sale' && session.saleName
                        ? { ...payload, staffName: session.saleName }
                        : payload
                    )
                  );
                  if (ok) {
                    const isPaymentOnly =
                      !Array.isArray(payload.items) &&
                      payload.customerName === undefined &&
                      payload.customerPhone === undefined &&
                      payload.customerAddress === undefined &&
                      payload.storeName === undefined &&
                      payload.groupName === undefined &&
                      payload.note === undefined &&
                      (payload.paymentStatus !== undefined || payload.dueDate !== undefined);
                    const nextStatus = payload.paymentStatus ?? targetOrder?.paymentStatus;
                    const statusText =
                      nextStatus === 'paid'
                        ? t.common.paid
                        : nextStatus === 'unpaid'
                        ? t.common.unpaid
                        : '';
                    recordSaleActivity({
                      actionType: isPaymentOnly ? 'payment_updated' : 'order_updated',
                      targetId: id,
                      orderNumber: targetOrder?.orderNumber,
                      customerName:
                        (payload.customerName as string | undefined) || targetOrder?.customerName,
                      amount:
                        typeof payload.totalAmount === 'number'
                          ? payload.totalAmount
                          : targetOrder?.totalAmount,
                      summary: isPaymentOnly
                        ? `${statusText}${payload.dueDate ? ` · ${payload.dueDate}` : ''}`
                        : `${targetOrder?.storeName || '-'} / ${targetOrder?.groupName || '-'}${statusText ? ` (${statusText})` : ''}`,
                    });
                  }
                  return ok;
                }}
                onDeleteOrder={async (id) => {
                  if (isWarehouseRole) return false;
                  const targetOrder = visibleOrders.find((o) => o.id === id);
                  const ok = await runFsMutation(() => deleteOrderFs(firebaseUser.uid, id));
                  if (ok) {
                    wsSubRef.current?.evictOrders([id]);
                    recordSaleActivity({
                      actionType: 'order_deleted',
                      targetId: id,
                      orderNumber: targetOrder?.orderNumber,
                      customerName: targetOrder?.customerName,
                      amount: targetOrder?.totalAmount,
                      summary: targetOrder
                        ? `${targetOrder.storeName} / ${targetOrder.groupName}`
                        : id,
                    });
                  }
                  return ok;
                }}
                onDeleteAllOrders={async (ids, options) => {
                  if (isWarehouseRole) return false;
                  const deleteScope = options?.deleteAllInScope
                    ? {
                        operatorEmail: reportOperatorEmail,
                        isMasterAdmin,
                        ...(isSaleRole && session.saleName
                          ? { staffName: session.saleName.trim() }
                          : {}),
                      }
                    : undefined;
                  const ok = await runFsMutation(() =>
                    deleteOrdersNoRestoreFs(firebaseUser.uid, ids, deleteScope)
                  );
                  if (ok) {
                    wsSubRef.current?.evictOrders(ids);
                    recordSaleActivity({
                      actionType: 'orders_bulk_deleted',
                      summary: `${ids.length} ${t.dashboard.invoicesUnit}`,
                    });
                  }
                  return ok;
                }}
              />
            )}

            {activePage === 'products' && scopedSettings && (
              <ProductsView
                products={visibleProducts}
                settings={scopedSettings}
                currency={currency}
                hideWarehouse={hideWarehouse}
                hidePrices={isWarehouseRole}
                readOnly={isWarehouseRole || isSaleRole || isExpired}
                onZoomImage={(url, title) => setZoomState({ url, title })}
                onSaveProduct={async (payload: Partial<Product>) => {
                  if (isWarehouseRole || isSaleRole || isExpired) return false;
                  return runFsMutation(() =>
                    saveProductFs(
                      firebaseUser.uid,
                      payload,
                      visibleProducts,
                      scopedSettings,
                      activeAdminEmail
                    )
                  );
                }}
                onUpdateProductImage={async (productId, imageUrl) => {
                  if (isWarehouseRole || isSaleRole || isExpired) return false;
                  return runFsMutation(() =>
                    updateProductImageFs(firebaseUser.uid, productId, imageUrl)
                  );
                }}
                onDeleteProduct={async (id) => {
                  if (isWarehouseRole || isSaleRole || isExpired) return false;
                  return runFsMutation(() => deleteProductFs(firebaseUser.uid, id));
                }}
                onReorderProducts={async (orderedIds) => {
                  if (isWarehouseRole || isSaleRole || isExpired) return;
                  await runFsMutation(() => reorderProductsFs(firebaseUser.uid, orderedIds));
                }}
              />
            )}

            {!isSaleRole && !isWarehouseRole && activePage === 'track-staff' && (
              <TrackStaffView
                orders={visibleOrders}
                staff={visibleStaff}
                saleProfiles={scopedSettings?.saleProfiles}
                currency={currency}
                operatorEmail={reportOperatorEmail}
                onLoadPeriodOrders={handleLoadPeriodOrders}
              />
            )}

            {!isSaleRole && !isWarehouseRole && activePage === 'analytics' && (
              <AnalyticsView
                orders={visibleOrders}
                currency={currency}
                operatorEmail={reportOperatorEmail}
              />
            )}

            {!isSaleRole && !isWarehouseRole && activePage === 'problem-customers' && (
              <ProblemCustomersView
                problemCustomers={problemCustomers}
                orders={visibleOrders}
                readOnly={isExpired}
                isMasterAdmin={isMasterAdmin}
                currentWorkspaceUid={firebaseUser.uid}
                realtimeProblemSyncEnabled={
                  workspace.settings.problemCustomersRealtimeSync !== false
                }
                onToggleRealtimeProblemSync={async (nextEnabled) => {
                  if (!isMasterAdmin || isExpired || !firebaseUser?.uid) return false;
                  const baseSettings =
                    latestWorkspaceRef.current?.settings || workspace.settings;
                  const ok = await runFsMutation(() =>
                    updateSettingsFs(firebaseUser.uid, baseSettings, {
                      problemCustomersRealtimeSync: nextEnabled,
                    })
                  );
                  if (ok) {
                    const updatedSettings: WorkspaceSettings = {
                      ...(latestWorkspaceRef.current?.settings || workspace.settings),
                      problemCustomersRealtimeSync: nextEnabled,
                    };
                    const filteredProblems = nextEnabled
                      ? problemCustomers
                      : problemCustomers.filter(
                          (c) => !c.ownerUid || c.ownerUid === firebaseUser.uid
                        );
                    if (!nextEnabled) {
                      setProblemCustomers(filteredProblems);
                    }
                    if (latestWorkspaceRef.current) {
                      const nextWs: WorkspaceData = {
                        ...latestWorkspaceRef.current,
                        settings: updatedSettings,
                      };
                      latestWorkspaceRef.current = nextWs;
                      saveWorkspaceBootSnapshot(
                        firebaseUser.uid,
                        nextWs,
                        filteredProblems,
                        pagination
                      );
                    }
                    setWorkspace((prev) =>
                      prev
                        ? {
                            ...prev,
                            settings: {
                              ...prev.settings,
                              problemCustomersRealtimeSync: nextEnabled,
                            },
                          }
                        : prev
                    );
                  }
                  return ok;
                }}
                onAddProblemCustomer={async (payload) =>
                  runFsMutation(() => addProblemCustomerFs(firebaseUser.uid, payload))
                }
                onDeleteProblemCustomer={async (id) =>
                  runFsMutation(() => deleteProblemCustomerFs(firebaseUser.uid, id))
                }
              />
            )}

            {!isWarehouseRole && activePage === 'due-payments' && (
              <DuePaymentsView
                orders={visibleOrders}
                currency={currency}
                readOnly={isExpired}
                onLoadDueOrders={handleLoadDueOrders}
                onUpdateOrder={async (id, payload) => {
                  const targetOrder = visibleOrders.find((o) => o.id === id);
                  const ok = await runFsMutation(() => updateOrderFs(firebaseUser.uid, id, payload));
                  if (ok) {
                    const nextStatus = payload.paymentStatus ?? targetOrder?.paymentStatus;
                    const statusText =
                      nextStatus === 'paid' ? t.common.paid : t.common.unpaid;
                    recordSaleActivity({
                      actionType: 'payment_updated',
                      targetId: id,
                      orderNumber: targetOrder?.orderNumber,
                      customerName: targetOrder?.customerName,
                      amount: targetOrder?.totalAmount,
                      summary: `${statusText}${payload.dueDate ? ` · ${payload.dueDate}` : ''}`,
                    });
                  }
                  return ok;
                }}
              />
            )}

            {!isSaleRole && !isWarehouseRole && activePage === 'staff-info' && (
              <StaffInfoView
                staff={visibleStaff}
                onZoomImage={(url, title) => setZoomState({ url, title })}
              />
            )}

            {!isWarehouseRole && activePage === 'price-record' && (
              <PriceRecordView
                records={visiblePriceRecords}
                currency={currency}
                readOnly={isExpired || isSaleRole}
                onZoomImage={(url, title) => setZoomState({ url, title })}
                onSaveRecord={async (payload: {
                  id?: string;
                  productName: string;
                  imageUrl: string;
                  prices: PriceTier[];
                }) => {
                  if (isSaleRole || isWarehouseRole || isExpired) return false;
                  return runFsMutation(() =>
                    savePriceRecordFs(firebaseUser.uid, payload, activeAdminEmail)
                  );
                }}
                onDeleteRecord={async (id) => {
                  if (isSaleRole || isWarehouseRole || isExpired) return false;
                  return runFsMutation(() => deletePriceRecordFs(firebaseUser.uid, id));
                }}
              />
            )}

            {!isSaleRole && !isWarehouseRole && activePage === 'stock-log' && (
              <StockLogView
                stockLogs={visibleStockLogs}
                products={visibleProducts}
                readOnly={isExpired}
                hasMoreStockLogs={pagination.hasMoreStockLogs}
                loadingMoreStockLogs={loadingMoreStockLogs}
                onLoadMoreStockLogs={handleLoadMoreStockLogs}
                onClearExpiredStockLogs={() => runStockLogAutoPurge(true)}
                autoClearedCount={autoClearedStockCount}
                onAddStock={async (productId, addedQuantity) =>
                  runFsMutation(() =>
                    addStockLogFs(firebaseUser.uid, productId, addedQuantity, activeAdminEmail)
                  )
                }
              />
            )}

            {activePage === 'settings' && scopedSettings && (
              <SettingsView
                session={{
                  ...session,
                  operatorEmail: effectiveAdminEmail || session.operatorEmail,
                }}
                settings={scopedSettings}
                allSaleProfiles={workspace.settings.saleProfiles}
                saleAvatarUrl={isSaleRole ? activeSaleAvatarUrl : undefined}
                staff={visibleStaff}
                license={workspace.license}
                isExpired={isExpired}
                isDesktop={isDesktop}
                pushState={pushState}
                onEnablePush={handleEnableBackgroundPush}
                onTestPushAndVoice={handleTestPushAndVoice}
                onZoomImage={(url, title) => setZoomState({ url, title })}
                onUpdateSaleAvatar={async (saleId: string, nextAvatarUrl: string) => {
                  if (!isMasterAdmin) return false;
                  const baseSettings = latestWorkspaceRef.current?.settings || workspace.settings;
                  const safeUrl = String(nextAvatarUrl || '').trim().slice(0, 2000);
                  const updatedSaleProfiles = (baseSettings.saleProfiles || []).map((sp) =>
                    sp.id === saleId ? { ...sp, avatarUrl: safeUrl } : sp
                  );
                  const ok = await runFsMutation(() =>
                    updateSettingsFs(firebaseUser.uid, baseSettings, {
                      saleProfiles: updatedSaleProfiles,
                    })
                  );
                  if (ok) {
                    const updatedSettings: WorkspaceSettings = {
                      ...(latestWorkspaceRef.current?.settings || workspace.settings),
                      saleProfiles: updatedSaleProfiles,
                    };
                    if (latestWorkspaceRef.current) {
                      const nextWs: WorkspaceData = {
                        ...latestWorkspaceRef.current,
                        settings: updatedSettings,
                      };
                      latestWorkspaceRef.current = nextWs;
                      saveWorkspaceBootSnapshot(firebaseUser.uid, nextWs, problemCustomers, pagination);
                    }
                    setWorkspace((prev) =>
                      prev
                        ? {
                            ...prev,
                            settings: {
                              ...prev.settings,
                              saleProfiles: updatedSaleProfiles,
                            },
                          }
                        : prev
                    );
                  }
                  return ok;
                }}
                onSaveSettings={async (patch: Partial<WorkspaceSettings>) => {
                  if (isSaleRole) return false;
                  const baseSettings = latestWorkspaceRef.current?.settings || workspace.settings;
                  let nextPatch: Partial<WorkspaceSettings> = { ...patch };
                  if ('problemCustomersRealtimeSync' in nextPatch && !isMasterAdmin) {
                    delete nextPatch.problemCustomersRealtimeSync;
                  }
                  if (Object.keys(nextPatch).length === 0) return false;

                  const targetAdminEmail = (effectiveAdminEmail || masterEmailLower)
                    .trim()
                    .toLowerCase();
                  const nextAdminCurrencies = sanitizeAdminCurrenciesMap(
                    baseSettings.adminCurrencies
                  );
                  let adminCurrenciesTouched = false;

                  if ('currency' in nextPatch) {
                    const chosenCurrency = normalizeCurrencyCode(
                      nextPatch.currency,
                      effectiveCurrency
                    );
                    nextAdminCurrencies[targetAdminEmail] = chosenCurrency;
                    adminCurrenciesTouched = true;
                    if (!isMasterAdmin) {
                      delete nextPatch.currency;
                    } else {
                      nextPatch.currency = chosenCurrency;
                    }
                    const sourceProfiles = Array.isArray(nextPatch.adminProfiles)
                      ? nextPatch.adminProfiles
                      : baseSettings.adminProfiles || [];
                    if (
                      sourceProfiles.some(
                        (adm) => adm.email.trim().toLowerCase() === targetAdminEmail
                      )
                    ) {
                      nextPatch.adminProfiles = sourceProfiles.map((adm) =>
                        adm.email.trim().toLowerCase() === targetAdminEmail
                          ? { ...adm, currency: chosenCurrency }
                          : adm
                      );
                    }
                  }

                  const nextAdminInvoiceLanguages = sanitizeAdminInvoiceLanguagesMap(
                    baseSettings.adminInvoiceLanguages
                  );
                  let adminInvoiceLanguagesTouched = false;

                  if ('invoiceLanguage' in nextPatch) {
                    const chosenInvoiceLang = normalizeInvoiceLanguageCode(
                      nextPatch.invoiceLanguage,
                      effectiveInvoiceLanguage
                    );
                    nextAdminInvoiceLanguages[targetAdminEmail] = chosenInvoiceLang;
                    adminInvoiceLanguagesTouched = true;
                    if (!isMasterAdmin) {
                      delete nextPatch.invoiceLanguage;
                    } else {
                      nextPatch.invoiceLanguage = chosenInvoiceLang;
                    }
                    const sourceProfiles = Array.isArray(nextPatch.adminProfiles)
                      ? nextPatch.adminProfiles
                      : baseSettings.adminProfiles || [];
                    if (
                      sourceProfiles.some(
                        (adm) => adm.email.trim().toLowerCase() === targetAdminEmail
                      )
                    ) {
                      nextPatch.adminProfiles = sourceProfiles.map((adm) =>
                        adm.email.trim().toLowerCase() === targetAdminEmail
                          ? { ...adm, invoiceLanguage: chosenInvoiceLang }
                          : adm
                      );
                    }
                  }

                  if (Array.isArray(nextPatch.adminProfiles)) {
                    for (const adm of nextPatch.adminProfiles) {
                      const em = String(adm.email || '').trim().toLowerCase();
                      if (!em) continue;
                      if (
                        adm.currency === 'en' ||
                        adm.currency === 'kh' ||
                        adm.currency === 'kr'
                      ) {
                        nextAdminCurrencies[em] = adm.currency;
                        adminCurrenciesTouched = true;
                      } else if (!nextAdminCurrencies[em]) {
                        nextAdminCurrencies[em] =
                          em === masterEmailLower
                            ? normalizeCurrencyCode(baseSettings.currency, 'en')
                            : 'en';
                        adminCurrenciesTouched = true;
                      }
                      if (
                        adm.invoiceLanguage === 'en' ||
                        adm.invoiceLanguage === 'kh' ||
                        adm.invoiceLanguage === 'kr'
                      ) {
                        nextAdminInvoiceLanguages[em] = adm.invoiceLanguage;
                        adminInvoiceLanguagesTouched = true;
                      } else if (!nextAdminInvoiceLanguages[em]) {
                        nextAdminInvoiceLanguages[em] = normalizeInvoiceLanguageCode(
                          baseSettings.invoiceLanguage,
                          'kr'
                        );
                        adminInvoiceLanguagesTouched = true;
                      }
                    }
                  }

                  if (nextPatch.adminCurrencies) {
                    Object.assign(
                      nextAdminCurrencies,
                      sanitizeAdminCurrenciesMap(nextPatch.adminCurrencies)
                    );
                    adminCurrenciesTouched = true;
                  }

                  if (adminCurrenciesTouched) {
                    nextPatch = {
                      ...nextPatch,
                      adminCurrencies: nextAdminCurrencies,
                    };
                  }

                  if (nextPatch.adminInvoiceLanguages) {
                    Object.assign(
                      nextAdminInvoiceLanguages,
                      sanitizeAdminInvoiceLanguagesMap(nextPatch.adminInvoiceLanguages)
                    );
                    adminInvoiceLanguagesTouched = true;
                  }

                  if (adminInvoiceLanguagesTouched) {
                    nextPatch = {
                      ...nextPatch,
                      adminInvoiceLanguages: nextAdminInvoiceLanguages,
                    };
                  }

                  if (Array.isArray(nextPatch.saleProfiles)) {
                    const otherAdminSales = (baseSettings.saleProfiles || []).filter(
                      (sp: SaleProfile) =>
                        (sp.ownerAdminEmail || workspace.email).trim().toLowerCase() !==
                        effectiveAdminEmail
                    );
                    const taggedCurrentSales = nextPatch.saleProfiles.map((sp) => ({
                      ...sp,
                      ownerAdminEmail: sp.ownerAdminEmail || effectiveAdminEmail,
                    }));
                    nextPatch = {
                      ...nextPatch,
                      saleProfiles: [...otherAdminSales, ...taggedCurrentSales],
                    };
                  }
                  if (Object.keys(nextPatch).length === 0) return false;
                  const ok = await runFsMutation(() =>
                    updateSettingsFs(firebaseUser.uid, baseSettings, nextPatch)
                  );
                  if (ok) {
                    const updatedSettings: WorkspaceSettings = {
                      ...(latestWorkspaceRef.current?.settings || workspace.settings),
                      ...nextPatch,
                    };
                    if (latestWorkspaceRef.current) {
                      const nextWs: WorkspaceData = {
                        ...latestWorkspaceRef.current,
                        settings: updatedSettings,
                      };
                      latestWorkspaceRef.current = nextWs;
                      saveWorkspaceBootSnapshot(firebaseUser.uid, nextWs, problemCustomers, pagination);
                    }
                    setWorkspace((prev) =>
                      prev
                        ? {
                            ...prev,
                            settings: {
                              ...prev.settings,
                              ...nextPatch,
                            },
                          }
                        : prev
                    );
                    if (
                      nextPatch.adminProfiles !== undefined ||
                      nextPatch.warehouseProfiles !== undefined
                    ) {
                      void revalidateLicenseInBackground(true, true);
                    }
                  }
                  return ok;
                }}
                onSaveSalePreferences={async (patch: Partial<SaleUserPreferences>) => {
                  if (!isSaleRole || !session.saleName || !firebaseUser?.uid) return false;
                  const cleanSale = session.saleName.trim();
                  const storageKey = getSalePrefsStorageKey(firebaseUser.uid, cleanSale);
                  const base: SaleUserPreferences = resolvedSalePrefs || {
                    darkMode: effectiveDarkMode,
                    soundEnabled: effectiveSoundEnabled,
                    language: effectiveLanguage,
                  };
                  const nextPrefs: SaleUserPreferences = {
                    ...base,
                    ...patch,
                    updatedAt: new Date().toISOString(),
                  };
                  saveSalePrefsToStorage(firebaseUser.uid, cleanSale, nextPrefs);
                  setSalePrefsState({ key: storageKey, prefs: nextPrefs });
                  if (typeof nextPrefs.darkMode === 'boolean') {
                    document.documentElement.classList.toggle('dark', nextPrefs.darkMode);
                  }
                  if (typeof nextPrefs.soundEnabled === 'boolean') {
                    soundEnabledRef.current = nextPrefs.soundEnabled;
                  }
                  if (nextPrefs.language) {
                    langRef.current = nextPrefs.language;
                  }
                  if (!isWorkspaceExpired(latestWorkspaceRef.current?.license)) {
                    try {
                      await updateSalePreferencesFs(firebaseUser.uid, cleanSale, patch);
                    } catch {
                      // Local isolated preferences already saved cleanly for this Sale user
                    }
                  }
                  return true;
                }}
                onSaveWarehousePreferences={async (patch: Partial<SaleUserPreferences>) => {
                  if (!isWarehouseRole || !firebaseUser?.uid) return false;
                  const storageKey = getWarehousePrefsStorageKey(firebaseUser.uid);
                  const base: SaleUserPreferences = resolvedWarehousePrefs || {
                    darkMode: effectiveDarkMode,
                    soundEnabled: effectiveSoundEnabled,
                    language: effectiveLanguage,
                  };
                  const nextPrefs: SaleUserPreferences = {
                    ...base,
                    ...patch,
                    updatedAt: new Date().toISOString(),
                  };
                  saveWarehousePrefsToStorage(firebaseUser.uid, nextPrefs);
                  setWarehousePrefsState({ key: storageKey, prefs: nextPrefs });
                  if (typeof nextPrefs.darkMode === 'boolean') {
                    document.documentElement.classList.toggle('dark', nextPrefs.darkMode);
                  }
                  if (typeof nextPrefs.soundEnabled === 'boolean') {
                    soundEnabledRef.current = nextPrefs.soundEnabled;
                  }
                  if (nextPrefs.language) {
                    langRef.current = nextPrefs.language;
                  }
                  return true;
                }}
                onSaveStaff={async (payload: Partial<StaffMember>) => {
                  if (isSaleRole) return false;
                  return runFsMutation(() =>
                    saveStaffFs(firebaseUser.uid, payload, activeAdminEmail)
                  );
                }}
                onDeleteStaff={async (id) => {
                  if (isSaleRole) return false;
                  return runFsMutation(() => deleteStaffFs(firebaseUser.uid, id));
                }}
                onSetAdminPassword={async (password) => {
                  if (!isDesktop || session.role !== 'admin') {
                    return {
                      ok: false,
                      message: 'មុខងារនេះអនុញ្ញាតឱ្យប្រើតែលើកុំព្យូទ័រប៉ុណ្ណោះ។',
                    };
                  }
                  if (isExpired) {
                    return {
                      ok: false,
                      message: 'គណនីបានផុតកំណត់ (Expired)! សូមទាក់ទង Developer តាម Telegram ជាមុនសិន។',
                    };
                  }
                  try {
                    await setOrLinkCurrentAdminPassword(password);
                    const idToken = await firebaseUser.getIdToken(true).catch(() => '');
                    if (idToken) {
                      await syncMasterPasswordToVaultApi(idToken, {
                        password,
                        source: 'settings',
                        displayName: workspace.settings.personalName || session.displayName,
                      });
                    }
                    return {
                      ok: true,
                      message:
                        'បានរក្សាទុកលេខសម្ងាត់គណនី Admin រួចរាល់! បុគ្គលិក Sale អាចប្រើ Gmail + Password នេះដើម្បីចូលប្រើបាន។',
                    };
                  } catch (err) {
                    const code = (err as { code?: string })?.code || '';
                    if (code === 'auth/requires-recent-login') {
                      return {
                        ok: false,
                        message:
                          'ដើម្បីសុវត្ថិភាព សូម Sign out រួច Sign in ម្ដងទៀត មុនពេលកំណត់ Password។',
                      };
                    }
                    if (code === 'auth/weak-password') {
                      return {
                        ok: false,
                        message: 'លេខសម្ងាត់ត្រូវមានយ៉ាងតិច 6 តួអក្សរ។',
                      };
                    }
                    return {
                      ok: false,
                      message:
                        err instanceof Error
                          ? err.message
                          : 'មិនអាចកំណត់លេខសម្ងាត់បានទេ។',
                    };
                  }
                }}
                onCreateWarehouseManager={async (payload) => {
                  if (!isMasterAdmin || isExpired || !firebaseUser?.uid) {
                    return {
                      ok: false,
                      error: 'មានតែ Master Admin ដែលមានសុពលភាពប៉ុណ្ណោះដែលអាចបង្កើតបាន។',
                    };
                  }
                  const baseSettings = latestWorkspaceRef.current?.settings || workspace.settings;
                  const newProfile: WarehouseManagerProfile = {
                    id: `wh-${payload.uid}`,
                    uid: payload.uid,
                    name: payload.name.trim(),
                    email: payload.email.trim().toLowerCase(),
                    assignedAdminEmail:
                      (payload.assignedAdminEmail || masterEmailLower).trim().toLowerCase() ||
                      masterEmailLower,
                    active: true,
                    createdAt: new Date().toISOString(),
                  };
                  const nextProfiles = [...(baseSettings.warehouseProfiles || []), newProfile];
                  const res = await runFsMutationWithError(async () => {
                    await updateSettingsFs(firebaseUser.uid, baseSettings, {
                      warehouseProfiles: nextProfiles,
                    });
                  });
                  if (res.ok && latestWorkspaceRef.current) {
                    latestWorkspaceRef.current = {
                      ...latestWorkspaceRef.current,
                      settings: {
                        ...latestWorkspaceRef.current.settings,
                        warehouseProfiles: nextProfiles,
                      },
                    };
                    await revalidateLicenseInBackground(true);
                    void pushWarehouseMirrorToServer(latestWorkspaceRef.current);
                  }
                  return res;
                }}
                onUpdateWarehouseManager={async (id, patch) => {
                  if (!isMasterAdmin || isExpired || !firebaseUser?.uid) {
                    return { ok: false, error: 'មានតែ Master Admin ប៉ុណ្ណោះដែលអាចកែប្រែបាន។' };
                  }
                  const baseSettings = latestWorkspaceRef.current?.settings || workspace.settings;
                  const prevList = baseSettings.warehouseProfiles || [];
                  let updatedTarget: WarehouseManagerProfile | null = null;
                  const nextProfiles = prevList.map((wp) => {
                    if (wp.id !== id && wp.uid !== id) return wp;
                    updatedTarget = {
                      ...wp,
                      ...(patch.assignedAdminEmail !== undefined
                        ? {
                            assignedAdminEmail:
                              patch.assignedAdminEmail.trim().toLowerCase() || masterEmailLower,
                          }
                        : {}),
                      ...(patch.active !== undefined ? { active: patch.active } : {}),
                      updatedAt: new Date().toISOString(),
                    };
                    return updatedTarget;
                  });
                  if (!updatedTarget) return { ok: false, error: 'រកមិនឃើញគណនីអ្នកគ្រប់គ្រងឃ្លាំងនេះទេ។' };
                  const res = await runFsMutationWithError(async () => {
                    await updateSettingsFs(firebaseUser.uid, baseSettings, {
                      warehouseProfiles: nextProfiles,
                    });
                  });
                  if (res.ok && latestWorkspaceRef.current) {
                    latestWorkspaceRef.current = {
                      ...latestWorkspaceRef.current,
                      settings: {
                        ...latestWorkspaceRef.current.settings,
                        warehouseProfiles: nextProfiles,
                      },
                    };
                    await revalidateLicenseInBackground(true);
                    void pushWarehouseMirrorToServer(latestWorkspaceRef.current);
                  }
                  return res;
                }}
                onDeleteWarehouseManager={async (profile) => {
                  if (!isMasterAdmin || isExpired || !firebaseUser?.uid) {
                    return { ok: false, error: 'មានតែ Master Admin ប៉ុណ្ណោះដែលអាចលុបបាន។' };
                  }
                  const baseSettings = latestWorkspaceRef.current?.settings || workspace.settings;
                  const nextProfiles = (baseSettings.warehouseProfiles || []).filter(
                    (wp) => wp.id !== profile.id && wp.uid !== profile.uid
                  );
                  const res = await runFsMutationWithError(async () => {
                    await updateSettingsFs(firebaseUser.uid, baseSettings, {
                      warehouseProfiles: nextProfiles,
                    });
                  });
                  if (res.ok && latestWorkspaceRef.current) {
                    latestWorkspaceRef.current = {
                      ...latestWorkspaceRef.current,
                      settings: {
                        ...latestWorkspaceRef.current.settings,
                        warehouseProfiles: nextProfiles,
                      },
                    };
                    await revalidateLicenseInBackground(true);
                    void pushWarehouseMirrorToServer(latestWorkspaceRef.current);
                  }
                  return res;
                }}
                onSwitchOperatorEmail={async (operatorEmail) => {
                  handleQuickSwitchAdmin(operatorEmail);
                }}
                onPurgeNonManagementFirestore={
                  isMasterAdmin && !isSaleRole && !isWarehouseRole
                    ? () => purgeNonManagementFirestoreDataFs(firebaseUser.uid, { trigger: 'manual' })
                    : undefined
                }
                onLogout={handleSignOut}
                onDeleteAccount={async () => {
                  if (isSaleRole || isWarehouseRole || activeAdminEmail !== masterEmailLower || deletingAccountRef.current) {
                    return;
                  }
                  setApiError('');
                  const lastSignInMs = firebaseUser.metadata.lastSignInTime
                    ? new Date(firebaseUser.metadata.lastSignInTime).getTime()
                    : 0;
                  if (lastSignInMs && Date.now() - lastSignInMs > 4 * 60 * 1000) {
                    setApiError(
                      'ដើម្បីសុវត្ថិភាពគណនី សូម Sign out រួច Sign in ម្ដងទៀត មុនពេលលុបគណនី (Delete Account)។'
                    );
                    return;
                  }

                  const masterEmail = (firebaseUser.email || workspace.email || '')
                    .trim()
                    .toLowerCase();
                  const subAdminEmails = (workspace.settings.adminProfiles || [])
                    .map((a) => (a.email || '').trim().toLowerCase())
                    .filter((e) => e.includes('@') && e !== masterEmail);
                  const warehouseEmails = (workspace.settings.warehouseProfiles || [])
                    .map((w) => (w.email || '').trim().toLowerCase())
                    .filter((e) => e.includes('@') && e !== masterEmail);

                  deletingAccountRef.current = true;
                  licenseSyncSeqRef.current += 1;
                  try {
                    await deleteAccountWorkspaceFs(firebaseUser.uid, {
                      masterEmail,
                      subAdminEmails,
                      warehouseEmails,
                    });
                    if (wsSubRef.current) {
                      wsSubRef.current.unsubscribe();
                      wsSubRef.current = null;
                    }
                    saveOperatorEmailPref(firebaseUser.uid, '');
                    clearRolePref(firebaseUser.uid);
                    clearWorkspaceBootSnapshot(firebaseUser.uid);
                    await deleteUser(firebaseUser);
                  } catch (err) {
                    const code = (err as { code?: string })?.code;
                    if (code === 'auth/requires-recent-login') {
                      setApiError(
                        'ដើម្បីសុវត្ថិភាពគណនី សូម Sign out រួច Sign in ម្ដងទៀត មុនពេលលុបគណនី។'
                      );
                      await signOut(auth).catch(() => {});
                      return;
                    }
                    setApiError(
                      err instanceof Error
                        ? err.message
                        : 'មិនអាចលុបគណនីបានទេ។ សូមព្យាយាមម្ដងទៀត។'
                    );
                  } finally {
                    deletingAccountRef.current = false;
                  }
                }}
              />
            )}

            {(isWarehouseRole || isSaleRole || !blockedPages.includes('privacy-policy')) &&
              activePage === 'privacy-policy' && <PrivacyPolicyView />}

            {(isWarehouseRole || isSaleRole || !blockedPages.includes('about')) &&
              activePage === 'about' && <AboutView />}
                </Suspense>
              </>
            )}
          </main>
        </div>

        {/* Mobile & Tablet Bottom Thumb-Zone Navigation Bar (Hidden for Mobile Sale which uses the 2x4 Home Launcher + Back button) */}
        {!isSaleMobileMode && (
        <nav
          ref={setMobileNavEl}
          aria-label="Mobile Quick Navigation"
          className={`${
            isSaleRole ? (isDesktop ? 'lg:hidden' : '') : 'md:hidden'
          } fixed bottom-0 inset-x-0 z-30 border-t border-border/80 bg-surface pb-[max(0.25rem,env(safe-area-inset-bottom,0px))]`}
        >
          <div
            className={`grid ${
              isWarehouseRole
                ? 'grid-cols-6 max-w-2xl mx-auto'
                : isSaleRole
                ? 'grid-cols-9 max-w-4xl mx-auto'
                : 'grid-cols-5'
            } items-stretch h-12 sm:h-14 px-0.5 sm:px-1`}
          >
            {(isWarehouseRole
              ? WAREHOUSE_ALLOWED_PAGES
              : isSaleRole
              ? SALE_ALLOWED_PAGES
              : (['dashboard', 'pos', 'orders', 'products'] as PageId[])
            ).map((pid) => {
              const allowed = isWarehouseRole || isSaleRole || !blockedPages.includes(pid);
              if (!allowed) {
                return <div key={pid} aria-hidden="true" />;
              }
              const navMeta = NAV_ITEMS.find((n) => n.id === pid)!;
              const isActive = activePage === pid;
              const shortLabel =
                t.navShort[pid as keyof typeof t.navShort] || t.nav[pid];
              const isCompactNavRole = isSaleRole || isWarehouseRole;
              return (
                <button
                  key={pid}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => setActivePage(pid)}
                  className={`relative flex flex-col items-center justify-center gap-0.5 h-full w-full min-w-0 px-0.5 pt-1 pb-0.5 select-none transition-colors cursor-pointer ${
                    isActive ? 'text-primary' : 'text-muted hover:text-foreground'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none absolute top-0 left-1/2 -translate-x-1/2 h-[2px] rounded-full bg-primary transition-opacity duration-150 ${
                      isCompactNavRole ? 'w-5 sm:w-7' : 'w-6 sm:w-8'
                    } ${isActive ? 'opacity-100' : 'opacity-0'}`}
                  />
                  <span className="inline-flex h-[18px] w-[18px] sm:h-5 sm:w-5 items-center justify-center shrink-0">
                    <Icon3D
                      name={navMeta.icon}
                      size={isCompactNavRole ? 17 : 18}
                      className={
                        isCompactNavRole
                          ? 'h-[17px] w-[17px] sm:h-[19px] sm:w-[19px]'
                          : 'h-[18px] w-[18px] sm:h-5 sm:w-5'
                      }
                    />
                  </span>
                  <span
                    className={`block w-full text-center h-[12px] sm:h-[13px] leading-[12px] sm:leading-[13px] truncate whitespace-nowrap font-medium ${
                      isCompactNavRole
                        ? 'text-[9px] sm:text-[10.5px]'
                        : 'text-[9.5px] sm:text-[10.5px]'
                    }`}
                  >
                    {shortLabel}
                  </span>
                </button>
              );
            })}

            {isWarehouseRole && (
              <button
                type="button"
                onClick={handleSignOut}
                className="relative flex flex-col items-center justify-center gap-0.5 h-full w-full min-w-0 px-0.5 pt-1 pb-0.5 select-none text-danger hover:text-danger/80 transition-colors cursor-pointer"
              >
                <span className="inline-flex h-[18px] w-[18px] sm:h-5 sm:w-5 items-center justify-center shrink-0">
                  <LogOut className="h-[17px] w-[17px] sm:h-[19px] sm:w-[19px]" />
                </span>
                <span className="block w-full text-center h-[12px] sm:h-[13px] leading-[12px] sm:leading-[13px] text-[9px] sm:text-[10.5px] font-medium truncate whitespace-nowrap">
                  {t.common.signOut}
                </span>
              </button>
            )}

            {!isSaleRole && !isWarehouseRole && (() => {
              const isMenuActive = !['dashboard', 'pos', 'orders', 'products'].includes(activePage);
              return (
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(true)}
                  className={`relative flex flex-col items-center justify-center gap-0.5 h-full w-full min-w-0 px-0.5 pt-1 pb-0.5 select-none transition-colors cursor-pointer ${
                    isMenuActive ? 'text-primary' : 'text-muted hover:text-foreground'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none absolute top-0 left-1/2 -translate-x-1/2 w-6 sm:w-8 h-[2px] rounded-full bg-primary transition-opacity duration-150 ${
                      isMenuActive ? 'opacity-100' : 'opacity-0'
                    }`}
                  />
                  <span className="inline-flex h-[18px] w-[18px] sm:h-5 sm:w-5 items-center justify-center shrink-0">
                    <Menu className="h-[18px] w-[18px] sm:h-5 sm:w-5" />
                  </span>
                  <span className="block w-full text-center h-[12px] sm:h-[13px] leading-[12px] sm:leading-[13px] text-[9.5px] sm:text-[10.5px] font-medium truncate whitespace-nowrap">
                    {t.navShort.menu}
                  </span>
                </button>
              );
            })()}
          </div>
        </nav>
        )}

        {/* Full-Screen Zoom In / Out Product Image Lightbox */}
        <ImageZoomModal
          imageUrl={zoomState.url}
          title={zoomState.title}
          onClose={() => setZoomState({ url: null, title: '' })}
        />
        </div>
      </MotionConfig>
    </LanguageProvider>
  );
}

export default App;
