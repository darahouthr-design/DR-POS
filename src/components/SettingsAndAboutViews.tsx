import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Moon,
  Sun,
  Plus,
  Trash2,
  Upload,
  LogOut,
  Shield,
  UserX,
  UserPlus,
  Users,
  KeyRound,
  CheckCircle2,
  AlertTriangle,
  ArrowLeftRight,
  CalendarClock,
  Send,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  Camera,
  ChevronRight,
  Eye,
  EyeOff,
  Loader2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { createOrRecoverWarehouseAuthUser } from '../firebase';
import { WAREHOUSE_MANAGER_DUPLICATE_GMAIL_ERROR } from '../utils/authPrefs';
import {
  checkEmailAuthGate,
  DEFAULT_TELEGRAM_URL,
  getLicenseRemainingSummary,
} from '../services/developerLicense';
import { CambodiaFlagAnimated, DrPosLogo, Icon3D } from './Icon3D';
import { LicenseCountdown } from './LicenseCountdown';
import { PushAlertControlCard } from './PushAlertControlCard';
import { Button, Field, ProductImage, Surface, inputClass } from './ui';
import posVersionManifest from '../posVersion.json';
import type { PushUiState } from '../services/pushNotificationsClient';
import type { FirestorePurgeResult } from '../services/firestoreWorkspace';
import {
  cleanSaleNameDisplay,
  getCurrencyMeta,
  normalizeSaleKey,
  resolveAdminCurrency,
  resolveAdminInvoiceLanguage,
  uploadImageToCloudinary,
  uploadProductPhotoUrl,
} from '../utils/helpers';
import { useI18n } from '../utils/i18nContext';
import type {
  AdminProfile,
  AuthSession,
  CurrencyCode,
  LanguageCode,
  PageId,
  SaleProfile,
  SaleUserPreferences,
  StaffMember,
  UserAccessRule,
  WarehouseManagerProfile,
  WorkspaceLicense,
  WorkspaceSettings,
} from '../types';

const BLOCKABLE_PAGE_IDS: PageId[] = [
  'dashboard',
  'pos',
  'orders',
  'products',
  'track-staff',
  'analytics',
  'problem-customers',
  'due-payments',
  'staff-info',
  'price-record',
  'stock-log',
  'privacy-policy',
  'about',
];

interface SettingsViewProps {
  session: AuthSession;
  settings: WorkspaceSettings;
  allSaleProfiles?: SaleProfile[];
  saleAvatarUrl?: string;
  staff: StaffMember[];
  license?: WorkspaceLicense;
  isExpired?: boolean;
  isDesktop: boolean;
  onSaveSettings: (next: Partial<WorkspaceSettings>) => Promise<boolean | void> | void;
  onUpdateSaleAvatar?: (saleId: string, avatarUrl: string) => Promise<boolean>;
  onSaveSalePreferences?: (next: Partial<SaleUserPreferences>) => Promise<boolean | void> | void;
  onSaveWarehousePreferences?: (next: Partial<SaleUserPreferences>) => Promise<boolean | void> | void;
  onSaveStaff: (payload: Partial<StaffMember>) => Promise<boolean>;
  onDeleteStaff: (id: string) => Promise<boolean>;
  onSetAdminPassword: (password: string) => Promise<{ ok: boolean; message: string }>;
  onCreateWarehouseManager?: (payload: {
    uid: string;
    name: string;
    email: string;
    assignedAdminEmail: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onUpdateWarehouseManager?: (
    id: string,
    patch: { assignedAdminEmail?: string; active?: boolean }
  ) => Promise<{ ok: boolean; error?: string }>;
  onDeleteWarehouseManager?: (
    profile: WarehouseManagerProfile
  ) => Promise<{ ok: boolean; error?: string }>;
  onSwitchOperatorEmail: (email: string) => Promise<void>;
  onLogout: () => Promise<void>;
  onDeleteAccount: () => Promise<void>;
  onZoomImage: (url: string, title: string) => void;
  pushState?: PushUiState;
  onEnablePush?: () => Promise<void>;
  onTestPushAndVoice?: () => Promise<{ ok: boolean; error?: string }>;
  onPurgeNonManagementFirestore?: () => Promise<FirestorePurgeResult>;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  session,
  settings,
  allSaleProfiles,
  saleAvatarUrl,
  staff,
  license,
  isExpired = false,
  isDesktop,
  onSaveSettings,
  onUpdateSaleAvatar,
  onSaveSalePreferences,
  onSaveWarehousePreferences,
  onSaveStaff,
  onDeleteStaff,
  onSetAdminPassword,
  onCreateWarehouseManager,
  onUpdateWarehouseManager,
  onDeleteWarehouseManager,
  onSwitchOperatorEmail,
  onLogout,
  onDeleteAccount,
  onZoomImage,
  pushState = 'permission-default',
  onEnablePush,
  onTestPushAndVoice,
  onPurgeNonManagementFirestore,
}) => {
  const { t } = useI18n();
  const isAdminRole = session.role === 'admin';
  const canManageAdmins = isAdminRole;

  // 1. Personal Info
  const [personalName, setPersonalName] = useState(settings.personalName);
  const [personalPhone, setPersonalPhone] = useState(settings.personalPhone);
  const [businessName, setBusinessName] = useState(settings.businessName);

  // Sub-Admin Creation (Workspace Switch Account ONLY — No external Firebase Auth)
  const [newAdminName, setNewAdminName] = useState('');
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [newAdminCurrency, setNewAdminCurrency] = useState<CurrencyCode>('en');
  const [creatingAdminBusy, setCreatingAdminBusy] = useState(false);
  const [adminActionFeedback, setAdminActionFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [togglingSaleAdminEmail, setTogglingSaleAdminEmail] = useState<string | null>(null);

  // Warehouse Manager Creation & Assignment (Desktop Master Admin ONLY)
  const [whName, setWhName] = useState('');
  const [whEmail, setWhEmail] = useState('');
  const [whPassword, setWhPassword] = useState('');
  const [whConfirmPassword, setWhConfirmPassword] = useState('');
  const [showWhPw, setShowWhPw] = useState(false);
  const [showWhConfirmPw, setShowWhConfirmPw] = useState(false);
  const [whAssignedAdminEmail, setWhAssignedAdminEmail] = useState('');
  const [creatingWhBusy, setCreatingWhBusy] = useState(false);
  const [whActionBusyId, setWhActionBusyId] = useState<string | null>(null);
  const [whFeedback, setWhFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Set / Link Password for current Admin (useful when signed in via Google Popup)
  const [saleLoginPw, setSaleLoginPw] = useState('');
  const [saleLoginPwConfirm, setSaleLoginPwConfirm] = useState('');
  const [settingPwBusy, setSettingPwBusy] = useState(false);
  const [pwFeedback, setPwFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Sale Profiles Management
  const [newSaleName, setNewSaleName] = useState('');
  const [newSalePhone, setNewSalePhone] = useState('');
  const [uploadingSaleAvatarId, setUploadingSaleAvatarId] = useState<string | null>(null);
  const [saleFeedback, setSaleFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // 5. User Access Control
  const [targetRuleEmail, setTargetRuleEmail] = useState(
    settings.accessRules[0]?.email || session.operatorEmail || session.email
  );
  const [newRuleEmailInput, setNewRuleEmailInput] = useState('');
  const [activeOperatorInput, setActiveOperatorInput] = useState(session.operatorEmail || session.email);

  // 6. Master Lists Inputs
  const [newWarehouse, setNewWarehouse] = useState('');
  const [newStore, setNewStore] = useState('');
  const [newGroup, setNewGroup] = useState('');
  const [newCategory, setNewCategory] = useState('');

  // Staff Form
  const [editingStaffId, setEditingStaffId] = useState<string | null>(null);
  const [staffName, setStaffName] = useState('');
  const [staffPhoto, setStaffPhoto] = useState('');
  const [staffPosition, setStaffPosition] = useState('');
  const [staffPhone, setStaffPhone] = useState('');
  const [staffAddress, setStaffAddress] = useState('');
  const [uploadingStaffPhoto, setUploadingStaffPhoto] = useState(false);

  // Delete Account Dialog & Firestore Non-Mgmt Cleanup Dialog
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmPurgeFsOpen, setConfirmPurgeFsOpen] = useState(false);
  const [purgingFsBusy, setPurgingFsBusy] = useState(false);
  const [purgeFsFeedback, setPurgeFsFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Active Form Cart Pop-Up Modal
  type SettingsModalId =
    | 'sub-admin'
    | 'warehouse-managers'
    | 'sale-profiles'
    | 'personal-general'
    | 'access-control'
    | 'warehouses'
    | 'stores'
    | 'groups'
    | 'categories'
    | 'staff';
  const [activeModal, setActiveModal] = useState<SettingsModalId | null>(null);
  const [personalSavedFeedback, setPersonalSavedFeedback] = useState(false);
  const [invoiceLangSavedFeedback, setInvoiceLangSavedFeedback] = useState(false);

  useEffect(() => {
    if (!activeModal || confirmDeleteOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setActiveModal(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeModal, confirmDeleteOpen]);

  const normalizedTargetEmail = targetRuleEmail.trim().toLowerCase();
  const currentRule: UserAccessRule = settings.accessRules.find(
    (r) => r.email.toLowerCase() === normalizedTargetEmail
  ) || {
    email: normalizedTargetEmail,
    hideOtherUsersSales: false,
    hideWarehouseReports: false,
    blockedPages: [],
  };

  const updateAccessRule = async (patch: Partial<UserAccessRule>) => {
    if (!normalizedTargetEmail) return;
    const updatedRule: UserAccessRule = {
      ...currentRule,
      ...patch,
      email: normalizedTargetEmail,
    };
    const exists = settings.accessRules.some(
      (r) => r.email.toLowerCase() === normalizedTargetEmail
    );
    const nextRules = exists
      ? settings.accessRules.map((r) =>
          r.email.toLowerCase() === normalizedTargetEmail ? updatedRule : r
        )
      : [...settings.accessRules, updatedRule];

    await onSaveSettings({ accessRules: nextRules });
  };

  const toggleBlockedPage = async (pageId: PageId) => {
    const blocked = currentRule.blockedPages.includes(pageId)
      ? currentRule.blockedPages.filter((p) => p !== pageId)
      : [...currentRule.blockedPages, pageId];
    await updateAccessRule({ blockedPages: blocked });
  };

  const handleStaffPhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingStaffPhoto(true);
    try {
      const url = await uploadImageToCloudinary(file);
      setStaffPhoto(url);
    } finally {
      setUploadingStaffPhoto(false);
    }
  };

  const handleSaveStaffForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!staffName.trim()) return;
    const ok = await onSaveStaff({
      id: editingStaffId || undefined,
      name: staffName.trim(),
      photoUrl: staffPhoto,
      position: staffPosition.trim() || t.staffInfo.defaultPosition,
      phone: staffPhone.trim(),
      address: staffAddress.trim(),
    });
    if (ok) {
      setEditingStaffId(null);
      setStaffName('');
      setStaffPhoto('');
      setStaffPosition('');
      setStaffPhone('');
      setStaffAddress('');
    }
  };

  const handleCreateSubAdminSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageAdmins || isExpired) return;
    setAdminActionFeedback(null);

    const masterEmailNorm = session.email.trim().toLowerCase();
    const cleanEmail = newAdminEmail.trim().toLowerCase();
    const cleanName = newAdminName.trim() || cleanEmail.split('@')[0] || t.common.subAdmin;
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setAdminActionFeedback({
        type: 'error',
        message: t.settings.errInvalidSubAdminEmail,
      });
      return;
    }

    if (cleanEmail === masterEmailNorm) {
      setAdminActionFeedback({
        type: 'error',
        message: t.settings.errAlreadyMasterEmail,
      });
      return;
    }

    const existingAdmins = settings.adminProfiles || [];
    if (existingAdmins.some((a) => a.email.trim().toLowerCase() === cleanEmail)) {
      setAdminActionFeedback({
        type: 'error',
        message: t.settings.errSubAdminExists.replace('{email}', cleanEmail),
      });
      return;
    }

    const existingWarehouses = settings.warehouseProfiles || [];
    if (existingWarehouses.some((w) => w.email.trim().toLowerCase() === cleanEmail)) {
      setAdminActionFeedback({
        type: 'error',
        message: t.settings.errWarehouseGmailDuplicate,
      });
      return;
    }

    setCreatingAdminBusy(true);
    try {
      const gate = await checkEmailAuthGate(cleanEmail);
      if (gate.isRegisteredMaster) {
        setAdminActionFeedback({
          type: 'error',
          message: t.settings.errRegisteredMaster,
        });
        return;
      }
      if (gate.isWarehouseManager) {
        setAdminActionFeedback({
          type: 'error',
          message: t.settings.errWarehouseGmailDuplicate,
        });
        return;
      }
      if (
        gate.isSubAdmin &&
        gate.masterEmail &&
        gate.masterEmail.trim().toLowerCase() !== masterEmailNorm
      ) {
        setAdminActionFeedback({
          type: 'error',
          message: t.settings.errSubAdminExists.replace('{email}', cleanEmail),
        });
        return;
      }

      const masterCurrency = resolveAdminCurrency(settings, masterEmailNorm, masterEmailNorm);
      const masterInvoiceLang = resolveAdminInvoiceLanguage(
        settings,
        masterEmailNorm,
        masterEmailNorm
      );
      const normalizedByEmail = new Map<string, AdminProfile>();
      for (const adm of existingAdmins) {
        const em = String(adm?.email || '').trim().toLowerCase();
        if (!em || normalizedByEmail.has(em)) continue;
        const admCur = resolveAdminCurrency(settings, em, masterEmailNorm);
        const admInvLang = resolveAdminInvoiceLanguage(settings, em, masterEmailNorm);
        normalizedByEmail.set(em, {
          ...adm,
          email: em,
          isMaster: adm.isMaster || em === masterEmailNorm,
          currency: admCur,
          invoiceLanguage: admInvLang,
        });
      }
      if (!normalizedByEmail.has(masterEmailNorm)) {
        const masterEntry: AdminProfile = {
          id: `adm-master-${masterEmailNorm.replace(/[^a-z0-9]/gi, '').slice(0, 8)}`,
          name: settings.personalName || session.displayName || t.common.masterAdmin,
          email: masterEmailNorm,
          isMaster: true,
          currency: masterCurrency,
          invoiceLanguage: masterInvoiceLang,
          createdAt: session.createdAt || new Date().toISOString(),
        };
        const ordered = [masterEntry, ...Array.from(normalizedByEmail.values())];
        normalizedByEmail.clear();
        for (const entry of ordered) {
          normalizedByEmail.set(entry.email, entry);
        }
      }

      const nextAdmin: AdminProfile = {
        id: `adm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        name: cleanName,
        email: cleanEmail,
        isMaster: false,
        currency: newAdminCurrency,
        invoiceLanguage: masterInvoiceLang,
        createdAt: new Date().toISOString(),
      };
      normalizedByEmail.set(cleanEmail, nextAdmin);

      const nextAdminProfiles = Array.from(normalizedByEmail.values()).slice(0, 100);
      const savedRes = await onSaveSettings({
        adminProfiles: nextAdminProfiles,
        adminCurrencies: {
          ...(settings.adminCurrencies || {}),
          [masterEmailNorm]: masterCurrency,
          [cleanEmail]: newAdminCurrency,
        },
        adminInvoiceLanguages: {
          ...(settings.adminInvoiceLanguages || {}),
          [masterEmailNorm]: masterInvoiceLang,
          [cleanEmail]: masterInvoiceLang,
        },
      });
      if (savedRes === false) {
        setAdminActionFeedback({
          type: 'error',
          message:
            'មិនអាចរក្សាទុក Admin រងថ្មីបានទេ។ សូមពិនិត្យសុពលភាពគណនី ឬការតភ្ជាប់អ៊ីនធឺណិត រួចព្យាយាមម្ដងទៀត។',
        });
        return;
      }

      setNewAdminName('');
      setNewAdminEmail('');
      setNewAdminCurrency('en');
      setAdminActionFeedback({
        type: 'success',
        message: t.settings.subAdminCreatedMsg
          .replace('{name}', cleanName)
          .replace('{email}', cleanEmail),
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : 'មានបញ្ហាក្នុងការបង្កើត Admin រង។ សូមព្យាយាមម្ដងទៀត។';
      setAdminActionFeedback({
        type: 'error',
        message: msg,
      });
    } finally {
      setCreatingAdminBusy(false);
    }
  };

  const handleSetPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageAdmins || isExpired) return;
    setPwFeedback(null);
    if (!saleLoginPw || saleLoginPw.length < 6) {
      setPwFeedback({
        type: 'error',
        message: t.settings.errPasswordMin,
      });
      return;
    }
    if (saleLoginPw !== saleLoginPwConfirm) {
      setPwFeedback({
        type: 'error',
        message: t.settings.errPasswordMismatch,
      });
      return;
    }
    setSettingPwBusy(true);
    const res = await onSetAdminPassword(saleLoginPw);
    setSettingPwBusy(false);
    setPwFeedback({
      type: res.ok ? 'success' : 'error',
      message: res.message,
    });
    if (res.ok) {
      setSaleLoginPw('');
      setSaleLoginPwConfirm('');
    }
  };

  const addSaleProfile = async (
    nameInput: string,
    phoneInput = '',
    avatarUrlInput?: string
  ): Promise<boolean> => {
    if (isExpired) return false;
    setSaleFeedback(null);
    const cleanName = cleanSaleNameDisplay(nameInput);
    if (!cleanName) {
      setSaleFeedback({ type: 'error', message: t.settings.errSaleNameRequired });
      return false;
    }
    const cleanKey = normalizeSaleKey(cleanName);
    const currentSales = settings.saleProfiles || [];
    const globalSales = allSaleProfiles || currentSales;
    if (globalSales.some((s) => normalizeSaleKey(s.name) === cleanKey)) {
      setSaleFeedback({
        type: 'error',
        message: t.settings.errSaleNameExists.replace('{name}', cleanName),
      });
      return false;
    }
    const ownerAdminEmail = (session.operatorEmail || session.email).trim().toLowerCase();
    const cleanAvatar = String(avatarUrlInput || '').trim().slice(0, 2000);
    const nextSale: SaleProfile = {
      id: `sale-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName,
      active: true,
      phone: phoneInput.trim(),
      ...(cleanAvatar ? { avatarUrl: cleanAvatar } : {}),
      ownerAdminEmail,
      createdAt: new Date().toISOString(),
    };
    const saved = await onSaveSettings({ saleProfiles: [...currentSales, nextSale] });
    if (saved === false) {
      setSaleFeedback({
        type: 'error',
        message: 'មិនអាចរក្សាទុកឈ្មោះ Sale ទៅកាន់ Cloud Firestore បានទេ! សូមពិនិត្យការតភ្ជាប់ រួចព្យាយាមម្ដងទៀត។',
      });
      return false;
    }
    if (!staff.some((st) => normalizeSaleKey(st.name) === cleanKey)) {
      await onSaveStaff({
        name: cleanName,
        position: t.staffInfo.defaultPosition,
        phone: phoneInput.trim(),
        address: '',
        photoUrl: cleanAvatar,
      });
    }
    setSaleFeedback({
      type: 'success',
      message: t.settings.saleAddedMsg.replace('{name}', cleanName),
    });
    return true;
  };

  const saleProfilesList = settings.saleProfiles || [];
  const rawAdminProfiles = settings.adminProfiles || [];
  const masterEmailClean = session.email.trim().toLowerCase();
  const adminProfilesList: AdminProfile[] = rawAdminProfiles.some(
    (a) => a.email.trim().toLowerCase() === masterEmailClean
  )
    ? rawAdminProfiles.map((a) => ({
        ...a,
        isMaster: a.isMaster || a.email.trim().toLowerCase() === masterEmailClean,
        currency: resolveAdminCurrency(settings, a.email, masterEmailClean),
      }))
    : [
        {
          id: `adm-master`,
          name: settings.personalName || session.displayName || t.common.masterAdmin,
          email: masterEmailClean,
          isMaster: true,
          currency: resolveAdminCurrency(settings, masterEmailClean, masterEmailClean),
          createdAt: session.createdAt || new Date().toISOString(),
        },
        ...rawAdminProfiles.map((a) => ({
          ...a,
          currency: resolveAdminCurrency(settings, a.email, masterEmailClean),
        })),
      ];

  const activeOperatorClean = (session.operatorEmail || session.email).trim().toLowerCase();
  const isMasterAdmin = isAdminRole && activeOperatorClean === masterEmailClean;
  const canManageWarehouse = isDesktop && isMasterAdmin;
  const warehouseProfilesList = settings.warehouseProfiles || [];
  const defaultWhAssignEmail =
    adminProfilesList.find((a) => !a.isMaster && a.email.trim().toLowerCase() !== masterEmailClean)
      ?.email ||
    adminProfilesList[0]?.email ||
    masterEmailClean;

  const handleCreateWarehouseManagerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageWarehouse || isExpired) return;
    setWhFeedback(null);

    const cleanName = cleanSaleNameDisplay(whName);
    if (!cleanName) {
      setWhFeedback({ type: 'error', message: t.settings.errWarehouseNameRequired });
      return;
    }

    const cleanEmail = whEmail.trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setWhFeedback({ type: 'error', message: t.settings.errWarehouseGmailInvalid });
      return;
    }

    if (!whPassword || whPassword.length < 6) {
      setWhFeedback({ type: 'error', message: t.settings.errPasswordMin });
      return;
    }

    if (whPassword !== whConfirmPassword) {
      setWhFeedback({ type: 'error', message: t.settings.errPasswordMismatch });
      return;
    }

    if (
      cleanEmail === masterEmailClean ||
      adminProfilesList.some((a) => a.email.trim().toLowerCase() === cleanEmail) ||
      warehouseProfilesList.some((w) => w.email.trim().toLowerCase() === cleanEmail)
    ) {
      setWhFeedback({ type: 'error', message: t.settings.errWarehouseGmailDuplicate });
      return;
    }

    setCreatingWhBusy(true);
    try {
      const gate = await checkEmailAuthGate(cleanEmail);
      if (gate.isRegisteredMaster || gate.isSubAdmin || gate.isWarehouseManager) {
        setWhFeedback({ type: 'error', message: WAREHOUSE_MANAGER_DUPLICATE_GMAIL_ERROR });
        return;
      }

      const targetAssigned =
        (whAssignedAdminEmail || defaultWhAssignEmail).trim().toLowerCase() || masterEmailClean;

      const result = await createOrRecoverWarehouseAuthUser(
        cleanEmail,
        whPassword,
        cleanName,
        async (created) => {
          if (!onCreateWarehouseManager) {
            return {
              ok: false,
              error: 'មុខងារបង្កើតអ្នកគ្រប់គ្រងឃ្លាំងមិនទាន់រួចរាល់ទេ។',
            };
          }
          return onCreateWarehouseManager({
            uid: created.uid,
            name: cleanName,
            email: created.email,
            assignedAdminEmail: targetAssigned,
          });
        }
      );

      if (!result.ok) {
        setWhFeedback({
          type: 'error',
          message:
            result.error ||
            'មិនអាចរក្សាទុកអ្នកគ្រប់គ្រងឃ្លាំងទៅកាន់ Cloud Firestore បានទេ! សូមព្យាយាមម្ដងទៀត។',
        });
        return;
      }

      setWhName('');
      setWhEmail('');
      setWhPassword('');
      setWhConfirmPassword('');
      setWhFeedback({
        type: 'success',
        message: t.settings.warehouseCreatedMsg
          .replace('{name}', cleanName)
          .replace('{email}', result.email),
      });
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/email-already-in-use') {
        setWhFeedback({ type: 'error', message: WAREHOUSE_MANAGER_DUPLICATE_GMAIL_ERROR });
      } else if (code === 'auth/invalid-email') {
        setWhFeedback({ type: 'error', message: t.settings.errWarehouseGmailInvalid });
      } else if (code === 'auth/weak-password') {
        setWhFeedback({ type: 'error', message: t.settings.errPasswordMin });
      } else {
        setWhFeedback({
          type: 'error',
          message:
            err instanceof Error && err.message
              ? err.message
              : 'មិនអាចបង្កើតគណនីអ្នកគ្រប់គ្រងឃ្លាំងបានទេ! សូមព្យាយាមម្ដងទៀត។',
        });
      }
    } finally {
      setCreatingWhBusy(false);
    }
  };

  const saleVisibleAdminProfiles = adminProfilesList.filter(
    (adm) =>
      adm.isMaster ||
      adm.email.trim().toLowerCase() === masterEmailClean ||
      adm.hiddenFromSale !== true
  );

  const visibleAdminsForCurrentSession = isAdminRole
    ? adminProfilesList
    : saleVisibleAdminProfiles;

  const activeAdminEntry =
    visibleAdminsForCurrentSession.find(
      (a) => a.email.trim().toLowerCase() === activeOperatorClean
    ) || visibleAdminsForCurrentSession[0];

  const handleToggleSubAdminHiddenFromSale = async (adm: AdminProfile) => {
    if (!isMasterAdmin || isExpired) return;
    const targetEmail = adm.email.trim().toLowerCase();
    if (!targetEmail || targetEmail === masterEmailClean || adm.isMaster) return;
    setAdminActionFeedback(null);
    setTogglingSaleAdminEmail(targetEmail);
    try {
      const nextHidden = !adm.hiddenFromSale;
      const nextProfiles = adminProfilesList.map((item) => {
        if (item.email.trim().toLowerCase() !== targetEmail) return item;
        if (nextHidden) {
          return { ...item, hiddenFromSale: true };
        }
        const copy = { ...item };
        delete copy.hiddenFromSale;
        return copy;
      });
      const saved = await onSaveSettings({ adminProfiles: nextProfiles });
      if (saved === false) {
        setAdminActionFeedback({
          type: 'error',
          message: t.settings.errToggleSubAdminSale,
        });
      }
    } finally {
      setTogglingSaleAdminEmail(null);
    }
  };
  const licenseInfo = getLicenseRemainingSummary(license);
  const telegramUrl = license?.telegramUrl || DEFAULT_TELEGRAM_URL;

  const otherAdminSaleProfiles = isMasterAdmin
    ? (allSaleProfiles || []).filter(
        (sp) => (sp.ownerAdminEmail || masterEmailClean).trim().toLowerCase() !== masterEmailClean
      )
    : [];

  const handleMasterUploadSaleAvatar = async (sp: SaleProfile, file: File) => {
    if (!isMasterAdmin || isExpired || !onUpdateSaleAvatar) return;
    setSaleFeedback(null);
    setUploadingSaleAvatarId(sp.id);
    try {
      const uploadedUrl = await uploadProductPhotoUrl(file);
      const ok = await onUpdateSaleAvatar(sp.id, uploadedUrl);
      if (ok) {
        setSaleFeedback({
          type: 'success',
          message: `បានកំណត់រូបភាព Profile របស់ ${sp.name} រួចរាល់!`,
        });
      } else {
        setSaleFeedback({
          type: 'error',
          message: 'មិនអាចរក្សាទុករូបភាព Sale ទៅកាន់ Cloud Firestore បានទេ។',
        });
      }
    } catch {
      setSaleFeedback({
        type: 'error',
        message: 'មិនអាចផ្ទុកឡើងរូបភាពបានទេ! សូមពិនិត្យអ៊ីនធឺណិត រួចព្យាយាមម្ដងទៀត។',
      });
    } finally {
      setUploadingSaleAvatarId(null);
    }
  };

  const handleMasterClearSaleAvatar = async (sp: SaleProfile) => {
    if (!isMasterAdmin || isExpired || !onUpdateSaleAvatar) return;
    setSaleFeedback(null);
    setUploadingSaleAvatarId(sp.id);
    try {
      const ok = await onUpdateSaleAvatar(sp.id, '');
      if (ok) {
        setSaleFeedback({
          type: 'success',
          message: `បានលុបរូបភាព Profile របស់ ${sp.name} ចេញហើយ។`,
        });
      }
    } finally {
      setUploadingSaleAvatarId(null);
    }
  };

  const resolveSalePreviewAvatar = (sp: SaleProfile): string => {
    if (typeof sp.avatarUrl === 'string' && sp.avatarUrl.trim()) return sp.avatarUrl.trim();
    const match = staff.find((st) => normalizeSaleKey(st.name) === normalizeSaleKey(sp.name));
    return (match?.photoUrl || '').trim();
  };

  const unlinkedStaffForSale = staff.filter(
    (st) => !saleProfilesList.some((sp) => sp.name.trim().toLowerCase() === st.name.trim().toLowerCase())
  );

  // Restricted Clean Settings View for Warehouse Manager: ONLY Dark Mode, Notification Sound, and Language (strictly per-user)
  if (session.role === 'warehouse') {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-4 sm:space-y-6">
        <Surface className="p-4 sm:p-6 space-y-4">
          <div className="flex items-start gap-3 border-b border-border/60 pb-4">
            <div className="h-10 w-10 rounded-control bg-primary/10 border border-primary/25 text-primary flex items-center justify-center shrink-0">
              <SlidersHorizontal className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="text-sm sm:text-base font-semibold text-foreground leading-snug">
                {t.settings.salePersonalPrefsTitle}
              </h3>
              <p className="text-xs text-muted leading-relaxed">
                {t.settings.warehousePersonalPrefsNote}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 items-end">
            <Field label={t.settings.saleDarkModeLabel}>
              <Button
                type="button"
                tone={settings.darkMode ? 'primary' : 'quiet'}
                aria-pressed={Boolean(settings.darkMode)}
                onClick={() => onSaveWarehousePreferences?.({ darkMode: !settings.darkMode })}
                className="w-full h-11 px-3 text-xs sm:text-sm justify-center whitespace-nowrap"
              >
                {settings.darkMode ? (
                  <Moon className="h-4 w-4 shrink-0" />
                ) : (
                  <Sun className="h-4 w-4 shrink-0" />
                )}
                <span className="truncate">
                  {settings.darkMode ? t.settings.darkModeText : t.settings.lightModeText}
                </span>
              </Button>
            </Field>

            <Field label={t.settings.saleSoundLabel}>
              <Button
                type="button"
                tone={settings.soundEnabled ? 'primary' : 'quiet'}
                aria-pressed={Boolean(settings.soundEnabled)}
                onClick={() =>
                  onSaveWarehousePreferences?.({ soundEnabled: !settings.soundEnabled })
                }
                className="w-full h-11 px-3 text-xs sm:text-sm justify-center whitespace-nowrap"
              >
                {settings.soundEnabled ? (
                  <Volume2 className="h-4 w-4 shrink-0" />
                ) : (
                  <VolumeX className="h-4 w-4 shrink-0" />
                )}
                <span className="truncate">
                  {settings.soundEnabled ? t.settings.soundOn : t.settings.soundOff}
                </span>
              </Button>
            </Field>

            <Field label={t.settings.saleLanguageLabel} className="sm:col-span-2 lg:col-span-1">
              <select
                value={settings.language}
                onChange={(e) =>
                  onSaveWarehousePreferences?.({ language: e.target.value as LanguageCode })
                }
                className={inputClass}
              >
                <option value="kh">🇰🇭 ភាសាខ្មែរ</option>
                <option value="en">🇺🇸 English</option>
                <option value="kr">🇰🇷 한국어</option>
              </select>
            </Field>
          </div>

          {onEnablePush && onTestPushAndVoice && (
            <PushAlertControlCard
              variant="settings"
              pushState={pushState}
              soundEnabled={Boolean(settings.soundEnabled)}
              onEnablePush={onEnablePush}
              onTestPushAndVoice={onTestPushAndVoice}
            />
          )}
        </Surface>
      </div>
    );
  }

  // Restricted Clean Settings View for Sale (Mobile & Tablet: ONLY Switch Account (Admin) + Sign out, always keeping Sale's own name)
  if (!isAdminRole) {
    const cleanSaleAvatarUrl = String(saleAvatarUrl || '').trim();
    return (
      <div className="mx-auto w-full max-w-3xl space-y-4 sm:space-y-6">
        <Surface className="p-4 sm:p-6 space-y-4">
          <div className="flex items-center gap-3.5 border-b border-border/60 pb-4">
            {cleanSaleAvatarUrl ? (
              <button
                type="button"
                onClick={() =>
                  onZoomImage(cleanSaleAvatarUrl, session.saleName || session.displayName)
                }
                aria-label={session.saleName || session.displayName}
                className="h-12 w-12 shrink-0 rounded-full p-[2px] bg-gradient-to-tr from-[#22c8e5] via-[#2ed7cb] to-[#49e3c4] shadow-xs cursor-pointer"
              >
                <img
                  src={cleanSaleAvatarUrl}
                  alt={session.saleName || session.displayName}
                  className="h-full w-full rounded-full object-cover bg-surface"
                />
              </button>
            ) : (
              <Icon3D name="user" size={38} />
            )}
            <div className="min-w-0 flex-1">
              <h2 className="text-sm sm:text-base font-semibold text-foreground leading-snug">
                {t.settings.userRestrictedTitle}
              </h2>
              <p className="mt-0.5 text-xs text-muted truncate">
                {t.settings.userRestrictedNameLabel}{' '}
                <strong className="text-primary">{session.saleName}</strong>
                <span aria-hidden="true"> · </span>
                <span>
                  {t.settings.saleActiveAdminPrefix}{' '}
                  <strong className="text-foreground">
                    {activeAdminEntry?.name || activeOperatorClean}
                  </strong>
                </span>
              </p>
            </div>
          </div>

          <div className="rounded-control border border-border/70 bg-background/60 px-4 py-3.5 text-xs sm:text-sm text-muted leading-relaxed">
            {t.settings.userRestrictedNotice}
          </div>
        </Surface>

        {/* Per-Sale Personal Preferences (Dark Mode, Notification Sound, Language) */}
        <Surface className="p-4 sm:p-6 space-y-4">
          <div className="flex items-start gap-3 border-b border-border/60 pb-4">
            <div className="h-10 w-10 rounded-control bg-primary/10 border border-primary/25 text-primary flex items-center justify-center shrink-0">
              <SlidersHorizontal className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="text-sm sm:text-base font-semibold text-foreground leading-snug">
                {t.settings.salePersonalPrefsTitle}
              </h3>
              <p className="text-xs text-muted leading-relaxed">
                {t.settings.salePersonalPrefsNote}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 items-end">
            <Field label={t.settings.saleDarkModeLabel}>
              <Button
                type="button"
                tone={settings.darkMode ? 'primary' : 'quiet'}
                aria-pressed={Boolean(settings.darkMode)}
                onClick={() => onSaveSalePreferences?.({ darkMode: !settings.darkMode })}
                className="w-full h-11 px-3 text-xs sm:text-sm justify-center whitespace-nowrap"
              >
                {settings.darkMode ? (
                  <Moon className="h-4 w-4 shrink-0" />
                ) : (
                  <Sun className="h-4 w-4 shrink-0" />
                )}
                <span className="truncate">
                  {settings.darkMode ? t.settings.darkModeText : t.settings.lightModeText}
                </span>
              </Button>
            </Field>

            <Field label={t.settings.saleSoundLabel}>
              <Button
                type="button"
                tone={settings.soundEnabled ? 'primary' : 'quiet'}
                aria-pressed={Boolean(settings.soundEnabled)}
                onClick={() => onSaveSalePreferences?.({ soundEnabled: !settings.soundEnabled })}
                className="w-full h-11 px-3 text-xs sm:text-sm justify-center whitespace-nowrap"
              >
                {settings.soundEnabled ? (
                  <Volume2 className="h-4 w-4 shrink-0" />
                ) : (
                  <VolumeX className="h-4 w-4 shrink-0" />
                )}
                <span className="truncate">
                  {settings.soundEnabled ? t.settings.soundOn : t.settings.soundOff}
                </span>
              </Button>
            </Field>

            <Field label={t.settings.saleLanguageLabel} className="sm:col-span-2 lg:col-span-1">
              <select
                value={settings.language}
                onChange={(e) =>
                  onSaveSalePreferences?.({ language: e.target.value as LanguageCode })
                }
                className={inputClass}
              >
                <option value="kh">🇰🇭 ភាសាខ្មែរ</option>
                <option value="en">🇺🇸 English</option>
                <option value="kr">🇰🇷 한국어</option>
              </select>
            </Field>
          </div>

          {onEnablePush && onTestPushAndVoice && (
            <PushAlertControlCard
              variant="settings"
              pushState={pushState}
              soundEnabled={Boolean(settings.soundEnabled)}
              onEnablePush={onEnablePush}
              onTestPushAndVoice={onTestPushAndVoice}
            />
          )}
        </Surface>

        {/* Switch Account (Admin) — keeps Sale under their own session.saleName */}
        <Surface className="p-4 sm:p-6 space-y-4">
          <div className="flex items-start gap-3 border-b border-border/60 pb-4">
            <div className="h-10 w-10 rounded-control bg-primary/10 border border-primary/25 text-primary flex items-center justify-center shrink-0">
              <ArrowLeftRight className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="text-sm sm:text-base font-semibold text-foreground leading-snug">
                {t.settings.saleSwitchAdminTitle}
              </h3>
              <p className="text-xs text-muted leading-relaxed">
                {t.settings.saleSwitchAdminSubtitle}
              </p>
              <p className="text-xs font-medium text-primary">
                {t.settings.saleSwitchKeepNameNote}{' '}
                <span className="font-bold">{session.saleName}</span>
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {saleVisibleAdminProfiles.map((adm) => {
              const isMaster =
                adm.isMaster || adm.email.trim().toLowerCase() === masterEmailClean;
              const isCurrent = adm.email.trim().toLowerCase() === activeOperatorClean;
              const admCurrMeta = getCurrencyMeta(
                adm.currency || resolveAdminCurrency(settings, adm.email, masterEmailClean)
              );
              return (
                <div
                  key={adm.id || adm.email}
                  className={`rounded-control border p-3.5 flex items-center justify-between gap-3 transition-colors ${
                    isCurrent
                      ? 'border-primary/70 bg-primary/8'
                      : 'border-border/70 bg-background/50'
                  }`}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 text-xs sm:text-sm min-w-0 flex-wrap">
                      <span className="font-semibold text-foreground truncate">{adm.name}</span>
                      <span aria-hidden="true" className="text-muted">·</span>
                      <span
                        className={`text-xs font-semibold whitespace-nowrap shrink-0 ${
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
                      <span className="inline-flex min-h-11 sm:min-h-9 items-center gap-1 rounded-control bg-primary/12 px-3 py-1.5 text-xs font-semibold text-primary whitespace-nowrap">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        <span>{t.settings.currentlyActiveBadge}</span>
                      </span>
                    ) : (
                      <Button
                        tone="primary"
                        onClick={() => onSwitchOperatorEmail(adm.email)}
                        className="min-h-11 sm:min-h-10 px-3.5 text-xs whitespace-nowrap"
                      >
                        <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" />
                        <span>{t.settings.switchBtn}</span>
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {saleVisibleAdminProfiles.length <= 1 && (
            <p className="text-xs text-muted leading-relaxed">
              {t.settings.saleSingleAdminHint}
            </p>
          )}
        </Surface>

        {/* Sign Out */}
        <Surface className="p-4 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="min-w-0 space-y-0.5">
            <h3 className="text-sm sm:text-base font-semibold text-foreground">
              {t.settings.userSignOutTitle}
            </h3>
            <p className="text-xs text-muted leading-relaxed">
              {t.settings.userSignOutSubtitle}
            </p>
          </div>
          <Button
            tone="danger"
            onClick={onLogout}
            className="w-full sm:w-auto min-h-11 shrink-0 whitespace-nowrap"
          >
            <LogOut className="h-4 w-4 shrink-0" />
            <span>{t.settings.signOutBtn}</span>
          </Button>
        </Surface>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-5 sm:space-y-6">
      {/* 1. License Validity & Expire Date Card */}
      <Surface
        className={`p-4 sm:p-6 space-y-4 ${
          isExpired ? 'border-danger/60 bg-danger/5' : 'border-primary/25'
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 border-b border-border/60 pb-4">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`h-10 w-10 rounded-control flex items-center justify-center shrink-0 border ${
                isExpired
                  ? 'bg-danger/12 border-danger/35 text-danger'
                  : 'bg-primary/10 border-primary/25 text-primary'
              }`}
            >
              <CalendarClock className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-semibold text-foreground leading-snug">
                {t.settings.licenseTitle}
              </h2>
              <p className="mt-0.5 text-xs text-muted truncate">
                {t.settings.masterAccountLabel}{' '}
                <strong className="text-foreground">{session.email}</strong>
              </p>
            </div>
          </div>

          <a
            href={telegramUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 sm:min-h-10 w-full sm:w-auto items-center justify-center gap-2 rounded-control bg-primary px-4 py-2 text-xs sm:text-sm font-semibold text-primary-foreground shadow-xs hover:brightness-105 transition-[filter] shrink-0 whitespace-nowrap"
          >
            <Send className="h-4 w-4 shrink-0" />
            <span>{t.header.contactDevTelegram}</span>
          </a>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-border/60 rounded-control border border-border/70 bg-background/55 overflow-hidden">
          <div className="px-4 py-3 space-y-1">
            <span className="text-muted block text-xs">{t.settings.planLabel}</span>
            <strong className="block text-sm font-semibold text-foreground">
              {license?.planType === 'paid' ? t.settings.planPaid : t.settings.planTrial}
            </strong>
          </div>
          <div className="px-4 py-3 space-y-1">
            <span className="text-muted block text-xs">{t.settings.expireDateLabel}</span>
            <LicenseCountdown
              license={license}
              variant="settings-card"
              expiredLabel={t.settings.statusExpired}
            />
          </div>
          <div className="px-4 py-3 space-y-1">
            <span className="text-muted block text-xs">{t.settings.statusLabel}</span>
            <strong
              className={`block text-sm font-semibold tabular-nums ${
                isExpired ? 'text-danger' : 'text-primary'
              }`}
            >
              {isExpired
                ? t.settings.statusExpired
                : licenseInfo.daysLeft <= 1
                ? t.settings.statusHoursLeft.replace('{n}', String(licenseInfo.hoursLeft))
                : t.settings.statusDaysLeft.replace('{n}', String(licenseInfo.daysLeft))}
            </strong>
          </div>
        </div>
      </Surface>

      {/* 2. Settings Form Cart Launcher Buttons (9 Categories) */}
      <Surface className="p-4 sm:p-6 space-y-4">
        <div className="flex items-center gap-3 border-b border-border/60 pb-4">
          <Icon3D name="settings" size={38} />
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-semibold text-foreground leading-snug">
              {t.settings.settingsMenusTitle}
            </h2>
            <p className="mt-0.5 text-xs text-muted leading-snug">
              {t.settings.settingsMenusSubtitle}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {([
            ...(canManageAdmins
              ? [
                  {
                    id: 'sub-admin' as SettingsModalId,
                    icon: 'shield' as const,
                    title: t.settings.subAdminHeading,
                    summary: `${t.settings.workspaceAdminsCount} ${adminProfilesList.length} · ${activeOperatorClean}`,
                  },
                ]
              : []),
            ...(canManageWarehouse
              ? [
                  {
                    id: 'warehouse-managers' as SettingsModalId,
                    icon: 'warehouse' as const,
                    title: t.settings.warehouseMgmtHeading,
                    summary: `${t.settings.warehouseCountLabel} ${warehouseProfilesList.length}`,
                  },
                ]
              : []),
            {
              id: 'sale-profiles' as SettingsModalId,
              icon: 'user' as const,
              title: t.settings.saleMgmtHeading,
              summary: `${saleProfilesList.length}`,
            },
            {
              id: 'personal-general' as SettingsModalId,
              icon: 'settings' as const,
              title: t.settings.personalInfoTitle,
              summary: `${settings.language.toUpperCase()} · ${getCurrencyMeta(settings.currency).inputLabel} · ${
                settings.darkMode ? t.settings.darkModeText : t.settings.lightModeText
              } · Invoice ${(settings.invoiceLanguage || 'kr').toUpperCase()}`,
            },
            {
              id: 'access-control' as SettingsModalId,
              icon: 'shield' as const,
              title: t.settings.accessControlTitle,
              summary: session.operatorEmail || session.email,
            },
            {
              id: 'warehouses' as SettingsModalId,
              icon: 'warehouse' as const,
              title: t.settings.warehousesTitle,
              summary: `${settings.warehouses.length}`,
            },
            {
              id: 'stores' as SettingsModalId,
              icon: 'store' as const,
              title: t.settings.storesTitle,
              summary: `${settings.stores.length}`,
            },
            {
              id: 'groups' as SettingsModalId,
              icon: 'orders' as const,
              title: t.settings.groupsTitle,
              summary: `${settings.groups.length}`,
            },
            {
              id: 'categories' as SettingsModalId,
              icon: 'box' as const,
              title: t.settings.categoriesTitle,
              summary: `${settings.categories.length}`,
            },
            {
              id: 'staff' as SettingsModalId,
              icon: 'staff-info' as const,
              title: t.settings.staffMgmtTitle,
              summary: `${staff.length}`,
            },
          ]).map((item, idx, arr) => {
            const isLastOdd = arr.length % 2 === 1 && idx === arr.length - 1;
            return (
              <motion.button
                key={item.id}
                type="button"
                whileHover={{ y: -2 }}
                whileTap={{ scale: 0.985 }}
                transition={{ type: 'spring', stiffness: 420, damping: 28 }}
                onClick={() => {
                  setPersonalSavedFeedback(false);
                  setInvoiceLangSavedFeedback(false);
                  setAdminActionFeedback(null);
                  setActiveModal(item.id);
                }}
                className={`group flex w-full items-center justify-between gap-3 rounded-control border border-border/80 bg-background/60 p-3.5 sm:p-4 text-left shadow-xs hover:border-primary/65 hover:bg-primary/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary transition-colors cursor-pointer ${
                  isLastOdd ? 'md:col-span-2' : ''
                }`}
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div className="shrink-0">
                    <Icon3D name={item.icon} size={36} />
                  </div>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <span className="block text-xs sm:text-sm font-semibold text-foreground leading-snug group-hover:text-primary transition-colors">
                      {item.title}
                    </span>
                    <span className="block text-xs text-muted truncate tabular-nums">
                      {item.summary}
                    </span>
                  </div>
                </div>
                <span className="inline-flex h-9 w-9 items-center justify-center rounded-control border border-border/70 bg-surface text-muted group-hover:border-primary/45 group-hover:bg-primary group-hover:text-primary-foreground transition-colors shrink-0">
                  <ChevronRight className="h-4 w-4" />
                </span>
              </motion.button>
            );
          })}
        </div>
      </Surface>

      {/* Standard Animated Pop-Up Modal for the Selected Settings Form Cart */}
      <AnimatePresence>
        {activeModal && (
          <motion.div
            key={`settings-modal-backdrop-${activeModal}`}
            role="dialog"
            aria-modal="true"
            aria-label={
              activeModal === 'sub-admin'
                ? t.settings.subAdminHeading
                : activeModal === 'warehouse-managers'
                ? t.settings.warehouseMgmtHeading
                : activeModal === 'sale-profiles'
                ? t.settings.saleMgmtHeading
                : activeModal === 'personal-general'
                ? t.settings.personalInfoTitle
                : activeModal === 'access-control'
                ? t.settings.accessControlTitle
                : activeModal === 'warehouses'
                ? t.settings.warehousesTitle
                : activeModal === 'stores'
                ? t.settings.storesTitle
                : activeModal === 'groups'
                ? t.settings.groupsTitle
                : activeModal === 'categories'
                ? t.settings.categoriesTitle
                : t.settings.staffMgmtTitle
            }
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            onClick={() => setActiveModal(null)}
            className="fixed inset-0 z-40 flex items-end sm:items-center justify-center bg-foreground/60 backdrop-blur-[2px] p-0 sm:p-4"
          >
            <motion.div
              key={`settings-modal-card-${activeModal}`}
              initial={{ opacity: 0, y: 28, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 20, scale: 0.96 }}
              transition={{ type: 'spring', stiffness: 380, damping: 28, mass: 0.8 }}
              onClick={(e) => e.stopPropagation()}
              className={`w-full ${
                activeModal === 'warehouses' ||
                activeModal === 'stores' ||
                activeModal === 'groups' ||
                activeModal === 'categories'
                  ? 'max-w-xl'
                  : activeModal === 'personal-general' || activeModal === 'sale-profiles'
                  ? 'max-w-3xl'
                  : 'max-w-4xl'
              }`}
            >
              <Surface className="w-full max-h-[92dvh] sm:max-h-[88dvh] flex flex-col rounded-t-2xl sm:rounded-card shadow-float overflow-hidden">
                <div className="sm:hidden flex justify-center pt-2.5 pb-1 shrink-0">
                  <div className="h-1 w-10 rounded-full bg-border" />
                </div>

                {/* Modal Header */}
                <div className="flex items-center justify-between gap-3 border-b border-border/60 px-4 sm:px-6 py-3.5 sm:py-4 shrink-0">
                  <div className="flex items-center gap-3 min-w-0">
                    <Icon3D
                      name={
                        activeModal === 'sub-admin' || activeModal === 'access-control'
                          ? 'shield'
                          : activeModal === 'warehouse-managers' || activeModal === 'warehouses'
                          ? 'warehouse'
                          : activeModal === 'sale-profiles'
                          ? 'user'
                          : activeModal === 'personal-general'
                          ? 'settings'
                          : activeModal === 'stores'
                          ? 'store'
                          : activeModal === 'groups'
                          ? 'orders'
                          : activeModal === 'categories'
                          ? 'box'
                          : 'staff-info'
                      }
                      size={36}
                    />
                    <div className="min-w-0">
                      <h2 className="text-sm sm:text-base font-semibold text-foreground leading-snug">
                        {activeModal === 'sub-admin' && t.settings.subAdminHeading}
                        {activeModal === 'warehouse-managers' && t.settings.warehouseMgmtHeading}
                        {activeModal === 'sale-profiles' && t.settings.saleMgmtHeading}
                        {activeModal === 'personal-general' && t.settings.personalInfoTitle}
                        {activeModal === 'access-control' && t.settings.accessControlTitle}
                        {activeModal === 'warehouses' && t.settings.warehousesTitle}
                        {activeModal === 'stores' && t.settings.storesTitle}
                        {activeModal === 'groups' && t.settings.groupsTitle}
                        {activeModal === 'categories' && t.settings.categoriesTitle}
                        {activeModal === 'staff' && t.settings.staffMgmtTitle}
                      </h2>
                      <p className="mt-0.5 text-xs text-muted truncate">
                        {activeModal === 'sub-admin' &&
                          `${t.settings.masterPrefix} ${session.email} · ${t.settings.activePrefix} ${activeOperatorClean}`}
                        {activeModal === 'warehouse-managers' &&
                          `${t.settings.warehouseCountLabel} ${warehouseProfilesList.length}`}
                        {activeModal === 'sale-profiles' &&
                          `${t.settings.saleMgmtHint.replace('{email}', session.email)}`}
                        {activeModal === 'personal-general' &&
                          `${t.settings.connectedGmailPrefix} ${session.email}`}
                        {activeModal === 'access-control' &&
                          `${t.settings.currentOperatorPrefix} ${session.operatorEmail || session.email}`}
                        {activeModal === 'warehouses' && `${settings.warehouses.length}`}
                        {activeModal === 'stores' && `${settings.stores.length}`}
                        {activeModal === 'groups' && `${settings.groups.length}`}
                        {activeModal === 'categories' && `${settings.categories.length}`}
                        {activeModal === 'staff' && t.settings.staffMgmtSubtitle}
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setActiveModal(null)}
                    aria-label={t.common.close}
                    className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-control border border-border/70 bg-background text-muted hover:text-foreground hover:bg-background/80 transition-colors cursor-pointer shrink-0"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {/* Scrollable Modal Body */}
                <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 sm:py-5 space-y-5">
                  {activeModal === 'sub-admin' && canManageAdmins && (
                    <>
                      <div className="flex items-center justify-between gap-2 text-xs text-muted">
                        <p className="leading-relaxed">
                          {t.settings.subAdminHint1} {t.settings.subAdminHint2}
                        </p>
                        <span className="font-semibold text-foreground tabular-nums whitespace-nowrap shrink-0">
                          {t.settings.workspaceAdminsCount} {adminProfilesList.length}
                        </span>
                      </div>

                      <form
                        onSubmit={handleCreateSubAdminSubmit}
                        className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end"
                      >
                        <Field label={t.settings.subAdminNameLabel} className="md:col-span-3">
                          <input
                            type="text"
                            disabled={isExpired}
                            value={newAdminName}
                            onChange={(e) => setNewAdminName(e.target.value)}
                            placeholder={t.settings.subAdminNamePlaceholder}
                            className={inputClass}
                          />
                        </Field>
                        <Field label={t.settings.subAdminEmailLabel} className="md:col-span-4">
                          <input
                            type="email"
                            required
                            disabled={isExpired}
                            value={newAdminEmail}
                            onChange={(e) => setNewAdminEmail(e.target.value)}
                            placeholder="admin2@gmail.com"
                            className={inputClass}
                          />
                        </Field>
                        <Field label={t.settings.currencyLabel} className="md:col-span-2">
                          <select
                            disabled={isExpired}
                            value={newAdminCurrency}
                            onChange={(e) => setNewAdminCurrency(e.target.value as CurrencyCode)}
                            className={inputClass}
                          >
                            <option value="en">USD ($)</option>
                            <option value="kh">រៀល (៛)</option>
                            <option value="kr">KRW (₩)</option>
                          </select>
                        </Field>
                        <div className="md:col-span-3">
                          <Button
                            type="submit"
                            tone="primary"
                            disabled={isExpired || creatingAdminBusy}
                            className="w-full whitespace-nowrap"
                          >
                            <UserPlus className="h-4 w-4 shrink-0" />
                            <span>{creatingAdminBusy ? t.settings.creatingBtn : t.settings.createSubAdminBtn}</span>
                          </Button>
                        </div>
                      </form>

                      {adminActionFeedback && (
                        <div
                          role={adminActionFeedback.type === 'error' ? 'alert' : 'status'}
                          className={`rounded-control border px-3.5 py-2.5 text-xs font-medium flex items-center gap-2 ${
                            adminActionFeedback.type === 'error'
                              ? 'border-danger/45 bg-danger/10 text-danger'
                              : 'border-primary/40 bg-primary/10 text-foreground'
                          }`}
                        >
                          {adminActionFeedback.type === 'error' ? (
                            <AlertTriangle className="h-4 w-4 text-danger shrink-0" />
                          ) : (
                            <CheckCircle2 className="h-4 w-4 text-primary shrink-0" />
                          )}
                          <span>{adminActionFeedback.message}</span>
                        </div>
                      )}

                      <div className="space-y-2.5 border-t border-border/60 pt-5">
                        <span className="block text-xs font-semibold text-foreground">
                          {t.settings.switchAccountHeading}
                        </span>
                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                          {adminProfilesList.map((adm) => {
                            const isMaster =
                              adm.isMaster || adm.email.trim().toLowerCase() === masterEmailClean;
                            const isCurrent = adm.email.trim().toLowerCase() === activeOperatorClean;
                            const isHiddenFromSale = !isMaster && adm.hiddenFromSale === true;
                            const isToggleBusy =
                              togglingSaleAdminEmail === adm.email.trim().toLowerCase();
                            const admCurrMeta = getCurrencyMeta(
                              adm.currency ||
                                resolveAdminCurrency(settings, adm.email, masterEmailClean)
                            );
                            return (
                              <div
                                key={adm.id || adm.email}
                                className={`rounded-control border p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                                  isCurrent
                                    ? 'border-primary/70 bg-primary/8'
                                    : 'border-border/70 bg-background/50'
                                }`}
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <div className="flex items-center gap-1.5 text-xs sm:text-sm min-w-0 flex-wrap">
                                    <span className="font-semibold text-foreground truncate">{adm.name}</span>
                                    <span aria-hidden="true" className="text-muted">·</span>
                                    <span
                                      className={`text-xs font-semibold whitespace-nowrap shrink-0 ${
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
                                    {!isMaster && (
                                      <>
                                        <span aria-hidden="true" className="text-muted">·</span>
                                        <span
                                          className={`text-xs font-semibold whitespace-nowrap shrink-0 ${
                                            isHiddenFromSale
                                              ? 'text-danger'
                                              : 'text-emerald-700 dark:text-emerald-300'
                                          }`}
                                        >
                                          {isHiddenFromSale
                                            ? t.settings.subAdminSaleHidden
                                            : t.settings.subAdminSaleVisible}
                                        </span>
                                      </>
                                    )}
                                  </div>
                                  <p className="text-xs text-muted truncate">{adm.email}</p>
                                </div>

                                <div className="flex items-center flex-wrap gap-1.5 shrink-0">
                                  {isMasterAdmin && !isMaster && !isExpired && (
                                    <button
                                      type="button"
                                      disabled={isToggleBusy}
                                      aria-pressed={isHiddenFromSale}
                                      onClick={() => void handleToggleSubAdminHiddenFromSale(adm)}
                                      className={`inline-flex min-h-9 items-center gap-1.5 rounded-control border px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors disabled:opacity-60 ${
                                        isHiddenFromSale
                                          ? 'border-danger/45 bg-danger/10 text-danger hover:bg-danger/15'
                                          : 'border-border bg-surface text-foreground hover:bg-background'
                                      }`}
                                    >
                                      {isHiddenFromSale ? (
                                        <Eye className="h-3.5 w-3.5 shrink-0" />
                                      ) : (
                                        <EyeOff className="h-3.5 w-3.5 shrink-0 text-muted" />
                                      )}
                                      <span>
                                        {isHiddenFromSale
                                          ? t.settings.subAdminShowToSaleBtn
                                          : t.settings.subAdminHideFromSaleBtn}
                                      </span>
                                    </button>
                                  )}
                                  {isCurrent ? (
                                    <span className="inline-flex min-h-9 items-center gap-1 rounded-control bg-primary/12 px-2.5 py-1 text-xs font-semibold text-primary whitespace-nowrap">
                                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                                      <span>{t.settings.currentlyActiveBadge}</span>
                                    </span>
                                  ) : (
                                    <Button
                                      tone="quiet"
                                      onClick={() => onSwitchOperatorEmail(adm.email)}
                                      className="min-h-9 px-3 text-xs whitespace-nowrap"
                                    >
                                      <ArrowLeftRight className="h-3.5 w-3.5 text-primary shrink-0" />
                                      <span>{t.settings.switchBtn}</span>
                                    </Button>
                                  )}
                                  {!isMaster && !isExpired && (
                                    <button
                                      type="button"
                                      onClick={async () => {
                                        setAdminActionFeedback(null);
                                        const filtered = adminProfilesList.filter(
                                          (x) => x.email.toLowerCase() !== adm.email.toLowerCase()
                                        );
                                        const saved = await onSaveSettings({ adminProfiles: filtered });
                                        if (saved === false) {
                                          setAdminActionFeedback({
                                            type: 'error',
                                            message:
                                              'មិនអាចលុប Admin រងនេះបានទេ។ សូមពិនិត្យការតភ្ជាប់អ៊ីនធឺណិត រួចព្យាយាមម្ដងទៀត។',
                                          });
                                          return;
                                        }
                                        if (isCurrent) {
                                          await onSwitchOperatorEmail(masterEmailClean);
                                        }
                                      }}
                                      className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-control text-danger hover:bg-danger/10 cursor-pointer"
                                      aria-label={`${t.common.delete} ${adm.name}`}
                                    >
                                      <Trash2 className="h-4 w-4" />
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      <form
                        onSubmit={handleSetPasswordSubmit}
                        className="border-t border-border/60 pt-5 space-y-3"
                      >
                        <div>
                          <p className="text-xs sm:text-sm font-semibold text-foreground flex items-center gap-2">
                            <KeyRound className="h-4 w-4 text-primary shrink-0" />
                            <span>{t.settings.setPasswordTitle.replace('{email}', session.email)}</span>
                          </p>
                          <p className="text-xs text-muted mt-0.5 leading-relaxed">
                            {t.settings.setPasswordHint}
                          </p>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                          <Field label={t.settings.newPasswordLabel} className="md:col-span-4">
                            <input
                              type="password"
                              minLength={6}
                              disabled={isExpired}
                              value={saleLoginPw}
                              onChange={(e) => setSaleLoginPw(e.target.value)}
                              placeholder="••••••••"
                              className={inputClass}
                            />
                          </Field>
                          <Field label={t.settings.confirmPasswordLabel} className="md:col-span-4">
                            <input
                              type="password"
                              minLength={6}
                              disabled={isExpired}
                              value={saleLoginPwConfirm}
                              onChange={(e) => setSaleLoginPwConfirm(e.target.value)}
                              placeholder="••••••••"
                              className={inputClass}
                            />
                          </Field>
                          <div className="md:col-span-4">
                            <Button
                              type="submit"
                              tone="quiet"
                              disabled={isExpired || settingPwBusy}
                              className="w-full whitespace-nowrap"
                            >
                              <KeyRound className="h-4 w-4 text-primary shrink-0" />
                              <span>
                                {settingPwBusy ? t.settings.savingPasswordBtn : t.settings.savePasswordBtn}
                              </span>
                            </Button>
                          </div>
                        </div>
                        {pwFeedback && (
                          <p
                            role={pwFeedback.type === 'error' ? 'alert' : 'status'}
                            className={`text-xs font-medium ${
                              pwFeedback.type === 'error' ? 'text-danger' : 'text-primary'
                            }`}
                          >
                            {pwFeedback.message}
                          </p>
                        )}
                      </form>
                    </>
                  )}

                  {activeModal === 'warehouse-managers' && canManageWarehouse && (
                    <>
                      <div className="flex items-center justify-between gap-2 text-xs text-muted">
                        <p className="leading-relaxed">{t.settings.warehouseMgmtHint}</p>
                        <span className="font-semibold text-foreground tabular-nums whitespace-nowrap shrink-0">
                          {t.settings.warehouseCountLabel} {warehouseProfilesList.length}
                        </span>
                      </div>

                      <form
                        onSubmit={handleCreateWarehouseManagerSubmit}
                        className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end"
                      >
                        <Field label={t.settings.warehouseNameLabel} className="md:col-span-6">
                          <input
                            type="text"
                            required
                            disabled={isExpired || creatingWhBusy}
                            value={whName}
                            onChange={(e) => {
                              setWhName(e.target.value);
                              setWhFeedback(null);
                            }}
                            placeholder={t.settings.warehouseNamePlaceholder}
                            className={inputClass}
                          />
                        </Field>

                        <Field label={t.settings.warehouseGmailLabel} className="md:col-span-6">
                          <input
                            type="email"
                            required
                            disabled={isExpired || creatingWhBusy}
                            value={whEmail}
                            onChange={(e) => {
                              setWhEmail(e.target.value);
                              setWhFeedback(null);
                            }}
                            placeholder={t.settings.warehouseGmailPlaceholder}
                            className={inputClass}
                          />
                        </Field>

                        <Field label={t.settings.warehousePasswordLabel} className="md:col-span-4">
                          <div className="relative flex items-center">
                            <input
                              type={showWhPw ? 'text' : 'password'}
                              required
                              minLength={6}
                              disabled={isExpired || creatingWhBusy}
                              value={whPassword}
                              onChange={(e) => {
                                setWhPassword(e.target.value);
                                setWhFeedback(null);
                              }}
                              placeholder="••••••••"
                              autoComplete="new-password"
                              className={`${inputClass} pr-11`}
                            />
                            <button
                              type="button"
                              onClick={() => setShowWhPw((v) => !v)}
                              aria-label={showWhPw ? t.common.close : 'Show'}
                              className="absolute right-0.5 inline-flex h-10 w-10 items-center justify-center rounded-control text-muted hover:text-foreground cursor-pointer"
                            >
                              {showWhPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                            </button>
                          </div>
                        </Field>

                        <Field label={t.settings.warehouseConfirmPasswordLabel} className="md:col-span-4">
                          <div className="relative flex items-center">
                            <input
                              type={showWhConfirmPw ? 'text' : 'password'}
                              required
                              minLength={6}
                              disabled={isExpired || creatingWhBusy}
                              value={whConfirmPassword}
                              onChange={(e) => {
                                setWhConfirmPassword(e.target.value);
                                setWhFeedback(null);
                              }}
                              placeholder="••••••••"
                              autoComplete="new-password"
                              className={`${inputClass} pr-11`}
                            />
                            <button
                              type="button"
                              onClick={() => setShowWhConfirmPw((v) => !v)}
                              aria-label={showWhConfirmPw ? t.common.close : 'Show'}
                              className="absolute right-0.5 inline-flex h-10 w-10 items-center justify-center rounded-control text-muted hover:text-foreground cursor-pointer"
                            >
                              {showWhConfirmPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                            </button>
                          </div>
                        </Field>

                        <Field label={t.settings.warehouseAssignAdminLabel} className="md:col-span-4">
                          <select
                            disabled={isExpired || creatingWhBusy}
                            value={whAssignedAdminEmail || defaultWhAssignEmail}
                            onChange={(e) => setWhAssignedAdminEmail(e.target.value)}
                            className={inputClass}
                          >
                            {adminProfilesList.map((adm) => {
                              const admEmail = adm.email.trim().toLowerCase();
                              const isM = adm.isMaster || admEmail === masterEmailClean;
                              return (
                                <option key={adm.id || admEmail} value={admEmail}>
                                  {adm.name} ({isM ? t.common.masterAdmin : t.common.subAdmin}) · {admEmail}
                                </option>
                              );
                            })}
                          </select>
                        </Field>

                        <div className="md:col-span-12">
                          <Button
                            type="submit"
                            tone="primary"
                            disabled={isExpired || creatingWhBusy}
                            className="w-full sm:w-auto whitespace-nowrap"
                          >
                            {creatingWhBusy ? (
                              <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                            ) : (
                              <UserPlus className="h-4 w-4 shrink-0" />
                            )}
                            <span>
                              {creatingWhBusy ? t.settings.creatingBtn : t.settings.createWarehouseBtn}
                            </span>
                          </Button>
                        </div>
                      </form>

                      {whFeedback && (
                        <div
                          role={whFeedback.type === 'error' ? 'alert' : 'status'}
                          className={`rounded-control border px-3.5 py-2.5 text-xs font-medium flex items-center gap-2 ${
                            whFeedback.type === 'error'
                              ? 'border-danger/45 bg-danger/10 text-danger'
                              : 'border-primary/40 bg-primary/10 text-foreground'
                          }`}
                        >
                          {whFeedback.type === 'error' ? (
                            <AlertTriangle className="h-4 w-4 text-danger shrink-0" />
                          ) : (
                            <CheckCircle2 className="h-4 w-4 text-primary shrink-0" />
                          )}
                          <span>{whFeedback.message}</span>
                        </div>
                      )}

                      <div className="space-y-2.5 border-t border-border/60 pt-5">
                        {warehouseProfilesList.length === 0 ? (
                          <p className="text-xs text-muted">{t.settings.emptyWarehouseManagers}</p>
                        ) : (
                          <div className="grid grid-cols-1 gap-3">
                            {warehouseProfilesList.map((wh) => {
                              const isActive = wh.active !== false;
                              const isBusy = whActionBusyId === wh.id;
                              const assignedValue = (wh.assignedAdminEmail || masterEmailClean)
                                .trim()
                                .toLowerCase();
                              return (
                                <motion.div
                                  key={wh.id || wh.uid}
                                  layout
                                  initial={{ opacity: 0, y: 8 }}
                                  animate={{ opacity: 1, y: 0 }}
                                  className="rounded-control border border-border/75 bg-background/55 p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                                >
                                  <div className="min-w-0 space-y-1">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="text-sm font-semibold text-foreground truncate">
                                        {wh.name}
                                      </span>
                                      <span
                                        className={`inline-flex items-center rounded-sm px-2 py-0.5 text-[11px] font-semibold ${
                                          isActive
                                            ? 'bg-primary/12 text-primary'
                                            : 'bg-danger/12 text-danger'
                                        }`}
                                      >
                                        {isActive
                                          ? t.settings.warehouseStatusActive
                                          : t.settings.warehouseStatusDisabled}
                                      </span>
                                    </div>
                                    <p className="text-xs text-muted truncate">{wh.email}</p>
                                  </div>

                                  <div className="flex flex-col sm:flex-row sm:items-center gap-2 shrink-0">
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <span className="text-[11px] font-semibold text-muted whitespace-nowrap">
                                        {t.settings.warehouseAssignedPrefix}
                                      </span>
                                      <select
                                        disabled={isExpired || isBusy}
                                        value={assignedValue}
                                        onChange={async (e) => {
                                          const nextAssigned = e.target.value.trim().toLowerCase();
                                          setWhActionBusyId(wh.id);
                                          setWhFeedback(null);
                                          try {
                                            const res = await onUpdateWarehouseManager?.(wh.id, {
                                              assignedAdminEmail: nextAssigned,
                                            });
                                            if (res && !res.ok) {
                                              setWhFeedback({
                                                type: 'error',
                                                message:
                                                  res.error ||
                                                  'មិនអាចកែប្រែ Admin ដែលត្រូវមើលឃ្លាំងបានទេ។',
                                              });
                                            }
                                          } finally {
                                            setWhActionBusyId(null);
                                          }
                                        }}
                                        className="rounded-control border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-primary/35 cursor-pointer max-w-[230px]"
                                      >
                                        {adminProfilesList.map((adm) => {
                                          const admEmail = adm.email.trim().toLowerCase();
                                          const isM = adm.isMaster || admEmail === masterEmailClean;
                                          return (
                                            <option key={adm.id || admEmail} value={admEmail}>
                                              {adm.name} ({isM ? t.common.masterAdmin : t.common.subAdmin})
                                            </option>
                                          );
                                        })}
                                      </select>
                                    </div>

                                    <div className="flex items-center gap-1.5 shrink-0">
                                      <Button
                                        type="button"
                                        tone="quiet"
                                        disabled={isExpired || isBusy}
                                        onClick={async () => {
                                          setWhActionBusyId(wh.id);
                                          setWhFeedback(null);
                                          try {
                                            const res = await onUpdateWarehouseManager?.(wh.id, {
                                              active: !isActive,
                                            });
                                            if (res && !res.ok) {
                                              setWhFeedback({
                                                type: 'error',
                                                message:
                                                  res.error ||
                                                  'មិនអាចកែប្រែស្ថានភាពអ្នកគ្រប់គ្រងឃ្លាំងបានទេ។',
                                              });
                                            }
                                          } finally {
                                            setWhActionBusyId(null);
                                          }
                                        }}
                                        className="min-h-9 px-3 text-xs whitespace-nowrap"
                                      >
                                        <span>
                                          {isActive
                                            ? t.settings.warehouseDisableBtn
                                            : t.settings.warehouseEnableBtn}
                                        </span>
                                      </Button>

                                      <button
                                        type="button"
                                        disabled={isExpired || isBusy}
                                        onClick={async () => {
                                          setWhActionBusyId(wh.id);
                                          setWhFeedback(null);
                                          try {
                                            const res = await onDeleteWarehouseManager?.(wh);
                                            if (res && !res.ok) {
                                              setWhFeedback({
                                                type: 'error',
                                                message:
                                                  res.error ||
                                                  'មិនអាចលុបអ្នកគ្រប់គ្រងឃ្លាំងបានទេ។',
                                              });
                                            }
                                          } finally {
                                            setWhActionBusyId(null);
                                          }
                                        }}
                                        className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-control text-danger hover:bg-danger/10 cursor-pointer disabled:opacity-50"
                                        aria-label={`${t.common.delete} ${wh.name}`}
                                      >
                                        <Trash2 className="h-4 w-4" />
                                      </button>
                                    </div>
                                  </div>
                                </motion.div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </>
                  )}

                  {activeModal === 'sale-profiles' && (
                    <>
                      <div className="flex items-center justify-between gap-2 text-xs text-muted">
                        <p className="leading-relaxed">
                          {t.settings.saleMgmtHint.replace('{email}', session.email)}
                        </p>
                        <span className="font-semibold text-foreground tabular-nums whitespace-nowrap shrink-0 flex items-center gap-1.5">
                          <Users className="h-3.5 w-3.5 text-primary shrink-0" />
                          <span>{saleProfilesList.length}</span>
                        </span>
                      </div>

                      <form
                        onSubmit={async (e) => {
                          e.preventDefault();
                          const ok = await addSaleProfile(newSaleName, newSalePhone);
                          if (ok) {
                            setNewSaleName('');
                            setNewSalePhone('');
                          }
                        }}
                        className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end"
                      >
                        <Field label={t.settings.saleNameLabel} className="md:col-span-5">
                          <input
                            type="text"
                            autoFocus
                            value={newSaleName}
                            onChange={(e) => setNewSaleName(e.target.value)}
                            placeholder={t.settings.saleNamePlaceholder}
                            className={inputClass}
                          />
                        </Field>
                        <Field label={t.settings.salePhoneOptionalLabel} className="md:col-span-4">
                          <input
                            type="tel"
                            value={newSalePhone}
                            onChange={(e) => setNewSalePhone(e.target.value)}
                            placeholder="012 345 678"
                            className={inputClass}
                          />
                        </Field>
                        <div className="md:col-span-3">
                          <Button
                            type="submit"
                            tone="primary"
                            disabled={isExpired}
                            className="w-full whitespace-nowrap"
                          >
                            <Plus className="h-4 w-4 shrink-0" />
                            <span>{t.settings.addSaleBtn}</span>
                          </Button>
                        </div>
                      </form>

                      {unlinkedStaffForSale.length > 0 && (
                        <div className="space-y-2 border-t border-border/50 pt-4">
                          <span className="block text-xs text-muted">
                            {t.settings.quickAddFromStaffHint}
                          </span>
                          <div className="flex flex-wrap gap-2">
                            {unlinkedStaffForSale.map((st) => (
                              <button
                                key={st.id}
                                type="button"
                                disabled={isExpired}
                                onClick={() => addSaleProfile(st.name, st.phone, st.photoUrl)}
                                className="inline-flex min-h-10 sm:min-h-9 items-center gap-1.5 rounded-control border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:border-primary hover:text-primary transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                <Plus className="h-3.5 w-3.5 text-primary shrink-0" />
                                <span>{st.name}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {saleFeedback && (
                        <p
                          role={saleFeedback.type === 'error' ? 'alert' : 'status'}
                          className={`text-xs font-medium ${
                            saleFeedback.type === 'error' ? 'text-danger' : 'text-primary'
                          }`}
                        >
                          {saleFeedback.message}
                        </p>
                      )}

                      <div className="divide-y divide-border/50 rounded-control border border-border/70 bg-background/45 px-3.5 sm:px-4">
                        {saleProfilesList.length === 0 ? (
                          <p className="py-5 text-xs text-muted text-center">
                            {t.settings.noSaleProfiles}
                          </p>
                        ) : (
                          saleProfilesList.map((sp) => {
                            const previewUrl = resolveSalePreviewAvatar(sp);
                            const isBusyAvatar = uploadingSaleAvatarId === sp.id;
                            return (
                              <div
                                key={sp.id}
                                className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs sm:text-sm"
                              >
                                <div className="min-w-0 flex items-center gap-3">
                                  {/* Sale Profile Avatar Preview */}
                                  <button
                                    type="button"
                                    disabled={!previewUrl}
                                    onClick={() => previewUrl && onZoomImage(previewUrl, sp.name)}
                                    className={`h-11 w-11 shrink-0 rounded-full p-[2px] ${
                                      previewUrl
                                        ? 'bg-gradient-to-tr from-[#22c8e5] via-[#2ed7cb] to-[#49e3c4] cursor-pointer'
                                        : 'bg-border/70 cursor-default'
                                    }`}
                                    aria-label={sp.name}
                                  >
                                    <div className="h-full w-full rounded-full bg-surface overflow-hidden flex items-center justify-center text-xs font-bold text-muted">
                                      {previewUrl ? (
                                        <img
                                          src={previewUrl}
                                          alt={sp.name}
                                          className="h-full w-full object-cover"
                                        />
                                      ) : (
                                        sp.name.slice(0, 2).toUpperCase()
                                      )}
                                    </div>
                                  </button>

                                  <div className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                    <span className="font-semibold text-foreground">{sp.name}</span>
                                    {sp.phone && (
                                      <span className="text-xs text-muted tabular-nums">({sp.phone})</span>
                                    )}
                                    <span aria-hidden="true" className="text-muted">·</span>
                                    <span
                                      className={`text-xs font-semibold ${
                                        sp.active ? 'text-primary' : 'text-danger'
                                      }`}
                                    >
                                      {sp.active ? t.settings.saleAllowed : t.settings.saleDisabled}
                                    </span>
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 shrink-0">
                                  {isMasterAdmin && onUpdateSaleAvatar && (
                                    <div className="inline-flex items-center gap-1">
                                      <label
                                        className={`inline-flex min-h-10 sm:min-h-9 items-center gap-1.5 rounded-control border border-border bg-surface px-2.5 text-xs font-medium text-foreground hover:border-primary hover:text-primary transition-colors ${
                                          isExpired || isBusyAvatar
                                            ? 'opacity-50 pointer-events-none'
                                            : 'cursor-pointer'
                                        }`}
                                      >
                                        {isBusyAvatar ? (
                                          <Loader2 className="h-3.5 w-3.5 animate-spin text-primary shrink-0" />
                                        ) : (
                                          <Camera className="h-3.5 w-3.5 text-primary shrink-0" />
                                        )}
                                        <span className="whitespace-nowrap">
                                          {previewUrl ? 'ប្ដូររូប' : 'ដាក់រូប'}
                                        </span>
                                        <input
                                          type="file"
                                          accept="image/*"
                                          disabled={isExpired || isBusyAvatar}
                                          onChange={(e) => {
                                            const f = e.target.files?.[0];
                                            e.target.value = '';
                                            if (f) void handleMasterUploadSaleAvatar(sp, f);
                                          }}
                                          className="hidden"
                                        />
                                      </label>
                                      {previewUrl && (
                                        <button
                                          type="button"
                                          disabled={isExpired || isBusyAvatar}
                                          onClick={() => void handleMasterClearSaleAvatar(sp)}
                                          title="លុបរូបភាព Profile"
                                          aria-label={`លុបរូបភាព ${sp.name}`}
                                          className="inline-flex min-h-10 min-w-9 sm:min-h-9 sm:min-w-8 items-center justify-center rounded-control border border-border/80 bg-surface text-muted hover:text-danger hover:border-danger/50 cursor-pointer disabled:opacity-50"
                                        >
                                          <X className="h-3.5 w-3.5" />
                                        </button>
                                      )}
                                    </div>
                                  )}
                                  <Button
                                    tone={sp.active ? 'quiet' : 'primary'}
                                    disabled={isExpired}
                                    onClick={() =>
                                      onSaveSettings({
                                        saleProfiles: saleProfilesList.map((x) =>
                                          x.id === sp.id ? { ...x, active: !x.active } : x
                                        ),
                                      })
                                    }
                                    className="flex-1 sm:flex-initial min-h-10 sm:min-h-9 px-3 text-xs whitespace-nowrap"
                                  >
                                    {sp.active ? t.settings.disableSaleAccess : t.settings.enableSaleAccess}
                                  </Button>
                                  <button
                                    type="button"
                                    disabled={isExpired}
                                    onClick={() =>
                                      onSaveSettings({
                                        saleProfiles: saleProfilesList.filter((x) => x.id !== sp.id),
                                      })
                                    }
                                    className="inline-flex min-h-10 min-w-10 sm:min-h-9 sm:min-w-9 items-center justify-center rounded-control text-danger hover:bg-danger/10 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
                                    aria-label={`${t.common.delete} ${sp.name}`}
                                  >
                                    <Trash2 className="h-4 w-4" />
                                  </button>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Master Admin can also set/change profile photos for Sub-Admin Sales */}
                      {isMasterAdmin && onUpdateSaleAvatar && otherAdminSaleProfiles.length > 0 && (
                        <div className="space-y-2 border-t border-border/50 pt-4">
                          <span className="block text-xs font-semibold text-muted">
                            កំណត់រូបភាព Sale របស់ Sub-Admin ({otherAdminSaleProfiles.length})
                          </span>
                          <div className="divide-y divide-border/50 rounded-control border border-border/70 bg-background/45 px-3.5 sm:px-4">
                            {otherAdminSaleProfiles.map((sp) => {
                              const previewUrl = resolveSalePreviewAvatar(sp);
                              const isBusyAvatar = uploadingSaleAvatarId === sp.id;
                              return (
                                <div
                                  key={sp.id}
                                  className="py-2.5 flex items-center justify-between gap-2.5 text-xs sm:text-sm"
                                >
                                  <div className="min-w-0 flex items-center gap-3">
                                    <button
                                      type="button"
                                      disabled={!previewUrl}
                                      onClick={() => previewUrl && onZoomImage(previewUrl, sp.name)}
                                      className={`h-10 w-10 shrink-0 rounded-full p-[2px] ${
                                        previewUrl
                                          ? 'bg-gradient-to-tr from-[#22c8e5] via-[#2ed7cb] to-[#49e3c4] cursor-pointer'
                                          : 'bg-border/70 cursor-default'
                                      }`}
                                      aria-label={sp.name}
                                    >
                                      <div className="h-full w-full rounded-full bg-surface overflow-hidden flex items-center justify-center text-xs font-bold text-muted">
                                        {previewUrl ? (
                                          <img
                                            src={previewUrl}
                                            alt={sp.name}
                                            className="h-full w-full object-cover"
                                          />
                                        ) : (
                                          sp.name.slice(0, 2).toUpperCase()
                                        )}
                                      </div>
                                    </button>
                                    <div className="min-w-0">
                                      <p className="font-semibold text-foreground truncate">{sp.name}</p>
                                      {sp.ownerAdminEmail && (
                                        <p className="text-[11px] text-muted truncate">
                                          {sp.ownerAdminEmail}
                                        </p>
                                      )}
                                    </div>
                                  </div>
                                  <div className="inline-flex items-center gap-1 shrink-0">
                                    <label
                                      className={`inline-flex min-h-9 items-center gap-1.5 rounded-control border border-border bg-surface px-2.5 text-xs font-medium text-foreground hover:border-primary hover:text-primary transition-colors ${
                                        isExpired || isBusyAvatar
                                          ? 'opacity-50 pointer-events-none'
                                          : 'cursor-pointer'
                                      }`}
                                    >
                                      {isBusyAvatar ? (
                                        <Loader2 className="h-3.5 w-3.5 animate-spin text-primary shrink-0" />
                                      ) : (
                                        <Camera className="h-3.5 w-3.5 text-primary shrink-0" />
                                      )}
                                      <span className="whitespace-nowrap">
                                        {previewUrl ? 'ប្ដូររូប' : 'ដាក់រូប'}
                                      </span>
                                      <input
                                        type="file"
                                        accept="image/*"
                                        disabled={isExpired || isBusyAvatar}
                                        onChange={(e) => {
                                          const f = e.target.files?.[0];
                                          e.target.value = '';
                                          if (f) void handleMasterUploadSaleAvatar(sp, f);
                                        }}
                                        className="hidden"
                                      />
                                    </label>
                                    {previewUrl && (
                                      <button
                                        type="button"
                                        disabled={isExpired || isBusyAvatar}
                                        onClick={() => void handleMasterClearSaleAvatar(sp)}
                                        title="លុបរូបភាព Profile"
                                        aria-label={`លុបរូបភាព ${sp.name}`}
                                        className="inline-flex min-h-9 min-w-8 items-center justify-center rounded-control border border-border/80 bg-surface text-muted hover:text-danger hover:border-danger/50 cursor-pointer disabled:opacity-50"
                                      >
                                        <X className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </>
                  )}

                  {activeModal === 'personal-general' && (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                        <Field label={t.settings.fieldPersonalName}>
                          <input
                            type="text"
                            disabled={isExpired}
                            value={personalName}
                            onChange={(e) => {
                              setPersonalName(e.target.value);
                              setPersonalSavedFeedback(false);
                            }}
                            className={inputClass}
                          />
                        </Field>
                        <Field label={t.settings.fieldPersonalPhone}>
                          <input
                            type="tel"
                            disabled={isExpired}
                            value={personalPhone}
                            onChange={(e) => {
                              setPersonalPhone(e.target.value);
                              setPersonalSavedFeedback(false);
                            }}
                            className={inputClass}
                          />
                        </Field>
                        <Field label={t.settings.fieldBusinessName} className="sm:col-span-2 lg:col-span-1">
                          <input
                            type="text"
                            disabled={isExpired}
                            value={businessName}
                            onChange={(e) => {
                              setBusinessName(e.target.value);
                              setPersonalSavedFeedback(false);
                            }}
                            className={inputClass}
                          />
                        </Field>
                      </div>

                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-h-5">
                          {personalSavedFeedback && (
                            <p role="status" className="text-xs font-medium text-primary flex items-center gap-1.5">
                              <CheckCircle2 className="h-4 w-4 shrink-0" />
                              <span>{t.settings.savedFeedbackMsg}</span>
                            </p>
                          )}
                        </div>
                        <Button
                          tone="primary"
                          disabled={isExpired}
                          onClick={async () => {
                            await onSaveSettings({
                              personalName: personalName.trim(),
                              personalPhone: personalPhone.trim(),
                              businessName: businessName.trim(),
                            });
                            setPersonalSavedFeedback(true);
                          }}
                          className="w-full sm:w-auto whitespace-nowrap"
                        >
                          <Icon3D name="check" size={18} />
                          <span>{t.settings.savePersonalInfoBtn}</span>
                        </Button>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 border-t border-border/60 pt-5 items-end">
                        <div className="space-y-1.5">
                          <span className="block text-[13px] sm:text-sm font-medium text-foreground leading-relaxed">
                            {t.settings.darkModeSoundLabel}
                          </span>
                          <div className="grid grid-cols-2 gap-2">
                            <Button
                              tone={settings.darkMode ? 'primary' : 'quiet'}
                              disabled={isExpired}
                              onClick={() => onSaveSettings({ darkMode: !settings.darkMode })}
                              className="w-full px-2.5 text-xs sm:text-[13px] whitespace-nowrap"
                            >
                              {settings.darkMode ? <Moon className="h-4 w-4 shrink-0" /> : <Sun className="h-4 w-4 shrink-0" />}
                              <span className="truncate">
                                {settings.darkMode ? t.settings.darkModeText : t.settings.lightModeText}
                              </span>
                            </Button>

                            <Button
                              tone={settings.soundEnabled ? 'primary' : 'quiet'}
                              disabled={isExpired}
                              onClick={() => onSaveSettings({ soundEnabled: !settings.soundEnabled })}
                              className="w-full px-2.5 text-xs sm:text-[13px] whitespace-nowrap"
                            >
                              <span className="truncate">
                                {settings.soundEnabled ? t.settings.soundOn : t.settings.soundOff}
                              </span>
                            </Button>
                          </div>
                        </div>

                        <Field label={t.settings.languageLabel}>
                          <select
                            disabled={isExpired}
                            value={settings.language}
                            onChange={(e) => onSaveSettings({ language: e.target.value as LanguageCode })}
                            className={inputClass}
                          >
                            <option value="kh">ភាសាខ្មែរ (KH)</option>
                            <option value="en">English (EN)</option>
                            <option value="kr">한국어 (KR)</option>
                          </select>
                        </Field>

                        <Field
                          label={t.settings.currencyLabel}
                          hint={activeOperatorClean}
                          className="sm:col-span-2 lg:col-span-1"
                        >
                          <select
                            disabled={isExpired}
                            value={settings.currency}
                            onChange={(e) => onSaveSettings({ currency: e.target.value as CurrencyCode })}
                            className={inputClass}
                          >
                            <option value="en">USD ($)</option>
                            <option value="kh">រៀលខ្មែរ (៛)</option>
                            <option value="kr">원화 KRW (₩)</option>
                          </select>
                        </Field>
                      </div>

                      {onEnablePush && onTestPushAndVoice && (
                        <PushAlertControlCard
                          variant="settings"
                          pushState={pushState}
                          soundEnabled={Boolean(settings.soundEnabled)}
                          onEnablePush={onEnablePush}
                          onTestPushAndVoice={onTestPushAndVoice}
                        />
                      )}

                      {/* Workspace Invoice Print & Invoice (PNG) Language (Per Admin -> Auto-syncs to assigned Sales) */}
                      <div className="rounded-control border border-border/80 bg-background/60 p-4 space-y-3">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[13px] sm:text-sm font-semibold text-foreground leading-snug">
                                {t.settings.invoiceLanguageLabel}
                              </span>
                              <span className="inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">
                                <Shield className="h-3 w-3 shrink-0" />
                                <span>{t.settings.invoiceLanguageMasterOnly}</span>
                              </span>
                            </div>
                            <p className="text-xs text-muted leading-relaxed">
                              {t.settings.invoiceLanguageHint}
                            </p>
                          </div>
                          {invoiceLangSavedFeedback && isAdminRole && (
                            <p role="status" className="text-xs font-medium text-primary flex items-center gap-1.5 shrink-0">
                              <CheckCircle2 className="h-4 w-4 shrink-0" />
                              <span>{t.settings.invoiceLanguageSaved}</span>
                            </p>
                          )}
                        </div>

                        {isAdminRole ? (
                          <div className="grid grid-cols-3 gap-2.5">
                            {(
                              [
                                { code: 'en' as LanguageCode, badge: 'EN', label: 'English (EN)' },
                                { code: 'kr' as LanguageCode, badge: 'KR', label: '한국어 (KR)' },
                                { code: 'kh' as LanguageCode, badge: 'KH', label: 'ខ្មែរ (KH)' },
                              ] as const
                            ).map((opt) => {
                              const currentInvLang =
                                settings.invoiceLanguage === 'en' ||
                                settings.invoiceLanguage === 'kh' ||
                                settings.invoiceLanguage === 'kr'
                                  ? settings.invoiceLanguage
                                  : 'kr';
                              const active = currentInvLang === opt.code;
                              return (
                                <Button
                                  key={opt.code}
                                  type="button"
                                  tone={active ? 'primary' : 'quiet'}
                                  aria-pressed={active}
                                  disabled={isExpired}
                                  onClick={async () => {
                                    setInvoiceLangSavedFeedback(false);
                                    const res = await onSaveSettings({ invoiceLanguage: opt.code });
                                    if (res !== false) {
                                      setInvoiceLangSavedFeedback(true);
                                    }
                                  }}
                                  className="w-full min-h-11 px-2.5 text-xs sm:text-sm justify-center whitespace-nowrap"
                                >
                                  <span className="truncate">{opt.label}</span>
                                </Button>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="flex items-center justify-between rounded-control border border-border/70 bg-surface px-3.5 py-2.5 text-xs text-muted">
                            <span>{t.settings.invoiceLanguageHint}</span>
                            <strong className="text-foreground font-bold uppercase shrink-0 ml-2">
                              {(settings.invoiceLanguage || 'kr').toUpperCase()}
                            </strong>
                          </div>
                        )}
                      </div>

                      {/* Per-Master-Admin Problem Customers Real-time Sync On/Off Toggle */}
                      <div className="rounded-control border border-border/80 bg-background/60 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <span
                            className={`mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control border ${
                              settings.problemCustomersRealtimeSync !== false
                                ? 'border-primary/40 bg-primary/10 text-primary'
                                : 'border-border/80 bg-surface text-muted'
                            }`}
                          >
                            {settings.problemCustomersRealtimeSync !== false ? (
                              <Wifi className="h-4 w-4" />
                            ) : (
                              <WifiOff className="h-4 w-4" />
                            )}
                          </span>
                          <div className="min-w-0 space-y-0.5">
                            <p className="text-[13px] sm:text-sm font-semibold text-foreground leading-snug">
                              {t.problemCustomers.realtimeSyncLabel}
                            </p>
                            <p className="text-xs text-muted leading-relaxed">
                              {settings.problemCustomersRealtimeSync !== false
                                ? t.problemCustomers.realtimeSyncDescOn
                                : t.problemCustomers.realtimeSyncDescOff}
                            </p>
                          </div>
                        </div>

                        {isMasterAdmin ? (
                          <Button
                            type="button"
                            tone={settings.problemCustomersRealtimeSync !== false ? 'primary' : 'quiet'}
                            aria-pressed={settings.problemCustomersRealtimeSync !== false}
                            disabled={isExpired}
                            onClick={() =>
                              onSaveSettings({
                                problemCustomersRealtimeSync:
                                  settings.problemCustomersRealtimeSync === false,
                              })
                            }
                            className="w-full sm:w-auto min-h-10 px-3.5 text-xs sm:text-[13px] font-semibold shrink-0 whitespace-nowrap"
                          >
                            {settings.problemCustomersRealtimeSync !== false ? (
                              <Wifi className="h-4 w-4 shrink-0" />
                            ) : (
                              <WifiOff className="h-4 w-4 shrink-0" />
                            )}
                            <span>
                              {settings.problemCustomersRealtimeSync !== false
                                ? t.problemCustomers.realtimeSyncOn
                                : t.problemCustomers.realtimeSyncOff}
                            </span>
                          </Button>
                        ) : (
                          <div className="text-xs font-medium text-muted shrink-0">
                            {t.problemCustomers.realtimeSyncMasterOnlyHint} ·{' '}
                            <strong
                              className={
                                settings.problemCustomersRealtimeSync !== false
                                  ? 'text-primary'
                                  : 'text-foreground'
                              }
                            >
                              {settings.problemCustomersRealtimeSync !== false
                                ? t.problemCustomers.realtimeSyncOn
                                : t.problemCustomers.realtimeSyncOff}
                            </strong>
                          </div>
                        )}
                      </div>
                    </>
                  )}

                  {activeModal === 'access-control' && (
                    <>
                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                        <div className="space-y-2.5">
                          <span className="block text-xs font-medium text-muted leading-snug">
                            {t.settings.selectAddEmailRule}
                          </span>
                          <div className="flex flex-col sm:flex-row gap-2">
                            <input
                              type="email"
                              value={newRuleEmailInput}
                              onChange={(e) => setNewRuleEmailInput(e.target.value)}
                              placeholder={t.settings.placeholderStaffEmail}
                              className={`${inputClass} flex-1 min-w-0`}
                            />
                            <Button
                              tone="quiet"
                              onClick={() => {
                                const clean = newRuleEmailInput.trim().toLowerCase();
                                if (!clean) return;
                                setTargetRuleEmail(clean);
                                setNewRuleEmailInput('');
                              }}
                              className="w-full sm:w-auto shrink-0 whitespace-nowrap"
                            >
                              {t.settings.selectBtn}
                            </Button>
                          </div>
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {Array.from(
                              new Set([
                                session.email,
                                session.operatorEmail,
                                ...adminProfilesList.map((a) => a.email),
                                ...settings.accessRules.map((r) => r.email),
                              ]
                                .map((em) => String(em || '').trim().toLowerCase())
                                .filter(Boolean))
                            ).map((em) => (
                              <button
                                key={em}
                                type="button"
                                onClick={() => setTargetRuleEmail(em)}
                                className={`min-h-10 sm:min-h-8 rounded-control border px-3 py-1 text-xs font-medium cursor-pointer max-w-full truncate transition-colors ${
                                  normalizedTargetEmail === em.toLowerCase()
                                    ? 'border-primary bg-primary/12 text-primary'
                                    : 'border-border bg-background text-muted hover:text-foreground'
                                }`}
                              >
                                {em}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="space-y-2.5">
                          <span className="block text-xs font-medium text-muted leading-snug">
                            {t.settings.switchOperatorMachineLabel}
                          </span>
                          <div className="flex flex-col sm:flex-row gap-2">
                            <input
                              type="email"
                              value={activeOperatorInput}
                              onChange={(e) => setActiveOperatorInput(e.target.value)}
                              className={`${inputClass} flex-1 min-w-0`}
                            />
                            <Button
                              tone="quiet"
                              onClick={() => onSwitchOperatorEmail(activeOperatorInput)}
                              className="w-full sm:w-auto shrink-0 whitespace-nowrap"
                            >
                              <Shield className="h-4 w-4 text-primary shrink-0" />
                              <span>{t.settings.applyOnDeviceBtn}</span>
                            </Button>
                          </div>
                        </div>
                      </div>

                      <div className="space-y-4 border-t border-border/60 pt-5">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <div className="min-w-0 space-y-0.5">
                            <p className="text-sm font-semibold text-foreground">{t.settings.hideOtherSalesTitle}</p>
                            <p className="text-xs text-muted leading-relaxed">
                              {t.settings.hideOtherSalesHintPrefix.replace('{email}', normalizedTargetEmail)}
                              {t.settings.hideOtherSalesHintSuffix}
                            </p>
                          </div>
                          <Button
                            tone={currentRule.hideOtherUsersSales ? 'primary' : 'quiet'}
                            onClick={() =>
                              updateAccessRule({ hideOtherUsersSales: !currentRule.hideOtherUsersSales })
                            }
                            className="w-full sm:w-auto sm:min-w-48 whitespace-normal text-center shrink-0"
                          >
                            {currentRule.hideOtherUsersSales ? t.settings.hideOtherSalesOn : t.settings.hideOtherSalesOff}
                          </Button>
                        </div>

                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-border/50 pt-4">
                          <div className="min-w-0 space-y-0.5">
                            <p className="text-sm font-semibold text-foreground">{t.settings.hideWarehouseTitle}</p>
                            <p className="text-xs text-muted leading-relaxed">
                              {t.settings.hideWarehouseHint}
                            </p>
                          </div>
                          <Button
                            tone={currentRule.hideWarehouseReports ? 'primary' : 'quiet'}
                            onClick={() =>
                              updateAccessRule({ hideWarehouseReports: !currentRule.hideWarehouseReports })
                            }
                            className="w-full sm:w-auto sm:min-w-48 whitespace-normal text-center shrink-0"
                          >
                            {currentRule.hideWarehouseReports ? t.settings.hideWarehouseOn : t.settings.hideWarehouseOff}
                          </Button>
                        </div>

                        {(() => {
                          if (!isMasterAdmin) return null;
                          const targetSubAdmin = adminProfilesList.find(
                            (adm) =>
                              !adm.isMaster &&
                              adm.email.trim().toLowerCase() !== masterEmailClean &&
                              adm.email.trim().toLowerCase() === normalizedTargetEmail
                          );
                          if (!targetSubAdmin) return null;
                          const isSubAdminHidden = targetSubAdmin.hiddenFromSale === true;
                          return (
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-border/50 pt-4">
                              <div className="min-w-0 space-y-0.5">
                                <p className="text-sm font-semibold text-foreground">
                                  {t.settings.subAdminHideFromSaleTitle}
                                </p>
                                <p className="text-xs text-muted leading-relaxed">
                                  {t.settings.subAdminHideFromSaleHint.replace('{email}', normalizedTargetEmail)}
                                </p>
                              </div>
                              <Button
                                tone={isSubAdminHidden ? 'danger' : 'quiet'}
                                disabled={
                                  isExpired || togglingSaleAdminEmail === normalizedTargetEmail
                                }
                                aria-pressed={isSubAdminHidden}
                                onClick={() => void handleToggleSubAdminHiddenFromSale(targetSubAdmin)}
                                className="w-full sm:w-auto sm:min-w-48 whitespace-normal text-center shrink-0"
                              >
                                {isSubAdminHidden ? (
                                  <Eye className="h-4 w-4 shrink-0" />
                                ) : (
                                  <EyeOff className="h-4 w-4 shrink-0" />
                                )}
                                <span>
                                  {isSubAdminHidden
                                    ? t.settings.subAdminShowToSaleBtn
                                    : t.settings.subAdminHideFromSaleBtn}
                                </span>
                              </Button>
                            </div>
                          );
                        })()}

                        <div className="space-y-3 border-t border-border/50 pt-4">
                          <div className="space-y-0.5">
                            <p className="text-sm font-semibold text-foreground">
                              {t.settings.blockedPagesTitle.replace('{email}', normalizedTargetEmail)}
                            </p>
                            <p className="text-xs text-muted">{t.settings.blockedPagesHint}</p>
                          </div>

                          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
                            {BLOCKABLE_PAGE_IDS.map((pgId) => {
                              const isBlocked = currentRule.blockedPages.includes(pgId);
                              return (
                                <Button
                                  key={pgId}
                                  tone={isBlocked ? 'danger' : 'quiet'}
                                  onClick={() => toggleBlockedPage(pgId)}
                                  className="w-full min-h-11 sm:min-h-10 px-2.5 text-xs whitespace-normal text-center leading-tight"
                                >
                                  {isBlocked
                                    ? `${t.settings.pageBlockedPrefix} ${t.nav[pgId]}`
                                    : `${t.settings.pageAllowedPrefix} ${t.nav[pgId]}`}
                                </Button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {activeModal === 'warehouses' && (
                    <div className="flex flex-col gap-4">
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (isExpired) return;
                          const v = newWarehouse.trim();
                          if (!v || settings.warehouses.includes(v)) return;
                          onSaveSettings({ warehouses: [...settings.warehouses, v] });
                          setNewWarehouse('');
                        }}
                        className="flex gap-2"
                      >
                        <input
                          type="text"
                          autoFocus
                          disabled={isExpired}
                          value={newWarehouse}
                          onChange={(e) => setNewWarehouse(e.target.value)}
                          placeholder={t.settings.warehousesPlaceholder}
                          className={`${inputClass} flex-1 min-w-0`}
                        />
                        <Button type="submit" tone="primary" disabled={isExpired} className="shrink-0 whitespace-nowrap">
                          <Plus className="h-4 w-4 shrink-0" />
                          <span>{t.common.add}</span>
                        </Button>
                      </form>
                      <div className="max-h-72 overflow-y-auto divide-y divide-border/45 rounded-control border border-border/60 bg-background/40 px-3">
                        {settings.warehouses.length === 0 ? (
                          <p className="py-5 text-xs text-muted text-center">{t.settings.emptyWarehouses}</p>
                        ) : null}
                        {settings.warehouses.map((w) => (
                          <div key={w} className="py-2.5 flex items-center justify-between gap-2 text-sm">
                            <span className="min-w-0 truncate">{w}</span>
                            {!isExpired && (
                              <button
                                type="button"
                                onClick={() =>
                                  onSaveSettings({
                                    warehouses: settings.warehouses.filter((item) => item !== w),
                                  })
                                }
                                className="inline-flex min-h-10 min-w-10 sm:min-h-8 sm:min-w-8 items-center justify-center rounded-control text-danger hover:bg-danger/10 cursor-pointer shrink-0"
                                aria-label={`${t.common.delete} ${w}`}
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {activeModal === 'stores' && (
                    <div className="flex flex-col gap-4">
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (isExpired) return;
                          const v = newStore.trim();
                          if (!v || settings.stores.includes(v)) return;
                          onSaveSettings({ stores: [...settings.stores, v] });
                          setNewStore('');
                        }}
                        className="flex gap-2"
                      >
                        <input
                          type="text"
                          autoFocus
                          disabled={isExpired}
                          value={newStore}
                          onChange={(e) => setNewStore(e.target.value)}
                          placeholder={t.settings.storesPlaceholder}
                          className={`${inputClass} flex-1 min-w-0`}
                        />
                        <Button type="submit" tone="primary" disabled={isExpired} className="shrink-0 whitespace-nowrap">
                          <Plus className="h-4 w-4 shrink-0" />
                          <span>{t.common.add}</span>
                        </Button>
                      </form>
                      <div className="max-h-72 overflow-y-auto divide-y divide-border/45 rounded-control border border-border/60 bg-background/40 px-3">
                        {settings.stores.length === 0 ? (
                          <p className="py-5 text-xs text-muted text-center">{t.settings.emptyStores}</p>
                        ) : null}
                        {settings.stores.map((s) => (
                          <div key={s} className="py-2.5 flex items-center justify-between gap-2 text-sm">
                            <span className="min-w-0 truncate">{s}</span>
                            {!isExpired && (
                              <button
                                type="button"
                                onClick={() =>
                                  onSaveSettings({
                                    stores: settings.stores.filter((item) => item !== s),
                                  })
                                }
                                className="inline-flex min-h-10 min-w-10 sm:min-h-8 sm:min-w-8 items-center justify-center rounded-control text-danger hover:bg-danger/10 cursor-pointer shrink-0"
                                aria-label={`${t.common.delete} ${s}`}
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {activeModal === 'groups' && (
                    <div className="flex flex-col gap-4">
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (isExpired) return;
                          const v = newGroup.trim();
                          if (!v || settings.groups.includes(v)) return;
                          onSaveSettings({ groups: [...settings.groups, v] });
                          setNewGroup('');
                        }}
                        className="flex gap-2"
                      >
                        <input
                          type="text"
                          autoFocus
                          disabled={isExpired}
                          value={newGroup}
                          onChange={(e) => setNewGroup(e.target.value)}
                          placeholder={t.settings.groupsPlaceholder}
                          className={`${inputClass} flex-1 min-w-0`}
                        />
                        <Button type="submit" tone="primary" disabled={isExpired} className="shrink-0 whitespace-nowrap">
                          <Plus className="h-4 w-4 shrink-0" />
                          <span>{t.common.add}</span>
                        </Button>
                      </form>
                      <div className="max-h-72 overflow-y-auto divide-y divide-border/45 rounded-control border border-border/60 bg-background/40 px-3">
                        {settings.groups.length === 0 ? (
                          <p className="py-5 text-xs text-muted text-center">{t.settings.emptyGroups}</p>
                        ) : null}
                        {settings.groups.map((g) => (
                          <div key={g} className="py-2.5 flex items-center justify-between gap-2 text-sm">
                            <span className="min-w-0 truncate">{g}</span>
                            {!isExpired && (
                              <button
                                type="button"
                                onClick={() =>
                                  onSaveSettings({
                                    groups: settings.groups.filter((item) => item !== g),
                                  })
                                }
                                className="inline-flex min-h-10 min-w-10 sm:min-h-8 sm:min-w-8 items-center justify-center rounded-control text-danger hover:bg-danger/10 cursor-pointer shrink-0"
                                aria-label={`${t.common.delete} ${g}`}
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {activeModal === 'categories' && (
                    <div className="flex flex-col gap-4">
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (isExpired) return;
                          const v = newCategory.trim();
                          if (!v || settings.categories.includes(v)) return;
                          onSaveSettings({ categories: [...settings.categories, v] });
                          setNewCategory('');
                        }}
                        className="flex gap-2"
                      >
                        <input
                          type="text"
                          autoFocus
                          disabled={isExpired}
                          value={newCategory}
                          onChange={(e) => setNewCategory(e.target.value)}
                          placeholder={t.settings.categoriesPlaceholder}
                          className={`${inputClass} flex-1 min-w-0`}
                        />
                        <Button type="submit" tone="primary" disabled={isExpired} className="shrink-0 whitespace-nowrap">
                          <Plus className="h-4 w-4 shrink-0" />
                          <span>{t.common.add}</span>
                        </Button>
                      </form>
                      <div className="max-h-72 overflow-y-auto divide-y divide-border/45 rounded-control border border-border/60 bg-background/40 px-3">
                        {settings.categories.length === 0 ? (
                          <p className="py-5 text-xs text-muted text-center">{t.settings.emptyCategories}</p>
                        ) : null}
                        {settings.categories.map((c) => (
                          <div key={c} className="py-2.5 flex items-center justify-between gap-2 text-sm">
                            <span className="min-w-0 truncate">{c}</span>
                            {!isExpired && (
                              <button
                                type="button"
                                onClick={() =>
                                  onSaveSettings({
                                    categories: settings.categories.filter((item) => item !== c),
                                  })
                                }
                                className="inline-flex min-h-10 min-w-10 sm:min-h-8 sm:min-w-8 items-center justify-center rounded-control text-danger hover:bg-danger/10 cursor-pointer shrink-0"
                                aria-label={`${t.common.delete} ${c}`}
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {activeModal === 'staff' && (
                    <>
                      <form
                        onSubmit={handleSaveStaffForm}
                        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 items-end"
                      >
                        <Field label={t.settings.staffFieldName}>
                          <input
                            type="text"
                            required
                            autoFocus
                            disabled={isExpired}
                            value={staffName}
                            onChange={(e) => setStaffName(e.target.value)}
                            placeholder={t.settings.staffPlaceholderName}
                            className={inputClass}
                          />
                        </Field>

                        <Field label={t.settings.staffFieldPosition}>
                          <input
                            type="text"
                            disabled={isExpired}
                            value={staffPosition}
                            onChange={(e) => setStaffPosition(e.target.value)}
                            placeholder={t.settings.staffPlaceholderPosition}
                            className={inputClass}
                          />
                        </Field>

                        <Field label={t.settings.staffFieldPhone}>
                          <input
                            type="tel"
                            disabled={isExpired}
                            value={staffPhone}
                            onChange={(e) => setStaffPhone(e.target.value)}
                            placeholder="012 345 678"
                            className={inputClass}
                          />
                        </Field>

                        <Field label={t.settings.staffFieldAddress}>
                          <input
                            type="text"
                            disabled={isExpired}
                            value={staffAddress}
                            onChange={(e) => setStaffAddress(e.target.value)}
                            placeholder={t.settings.staffPlaceholderAddress}
                            className={inputClass}
                          />
                        </Field>

                        <Field label={t.settings.staffFieldPhoto}>
                          <div className="flex items-center gap-2">
                            <label className="inline-flex min-h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-control border border-dashed border-primary/50 bg-background px-3 py-2 text-xs font-medium hover:border-primary transition-colors">
                              <Upload className="h-4 w-4 text-primary shrink-0" />
                              <span className="truncate">
                                {uploadingStaffPhoto ? t.settings.staffUploading : t.settings.staffChoosePhoto}
                              </span>
                              <input
                                type="file"
                                accept="image/*"
                                disabled={isExpired}
                                onChange={handleStaffPhotoUpload}
                                className="hidden"
                              />
                            </label>
                            {staffPhoto && (
                              <ProductImage
                                src={staffPhoto}
                                alt={staffName || t.common.staff}
                                className="h-11 w-11 shrink-0"
                                onZoom={onZoomImage}
                              />
                            )}
                          </div>
                        </Field>

                        <div className="flex items-center gap-2">
                          {editingStaffId && (
                            <Button
                              tone="quiet"
                              onClick={() => {
                                setEditingStaffId(null);
                                setStaffName('');
                                setStaffPhoto('');
                                setStaffPosition('');
                                setStaffPhone('');
                                setStaffAddress('');
                              }}
                              className="shrink-0 whitespace-nowrap"
                            >
                              {t.common.cancel}
                            </Button>
                          )}
                          <Button
                            type="submit"
                            tone="primary"
                            disabled={isExpired || uploadingStaffPhoto}
                            className="flex-1 whitespace-nowrap"
                          >
                            <Icon3D name="check" size={18} />
                            <span>{t.settings.staffSaveBtn}</span>
                          </Button>
                        </div>
                      </form>

                      <div className="divide-y divide-border/50 rounded-control border border-border/70 bg-background/45 px-3.5 sm:px-4">
                        {staff.length === 0 ? (
                          <p className="py-5 text-xs text-muted text-center">{t.settings.emptyStaffList}</p>
                        ) : null}
                        {staff.map((st) => (
                          <div
                            key={st.id}
                            className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm"
                          >
                            <div className="flex items-center gap-3 min-w-0">
                              {st.photoUrl ? (
                                <ProductImage
                                  src={st.photoUrl}
                                  alt={st.name}
                                  className="h-11 w-11 shrink-0"
                                  onZoom={onZoomImage}
                                />
                              ) : (
                                <Icon3D name="user" size={34} />
                              )}
                              <div className="min-w-0 space-y-0.5">
                                <p className="font-semibold text-foreground truncate">{st.name}</p>
                                <p className="text-xs text-muted truncate tabular-nums">
                                  {st.position} · {st.phone || '-'} · {st.address || '-'}
                                </p>
                              </div>
                            </div>
                            {!isExpired && (
                              <div className="grid grid-cols-2 sm:flex items-center gap-2 shrink-0">
                                <Button
                                  tone="quiet"
                                  onClick={() => {
                                    setEditingStaffId(st.id);
                                    setStaffName(st.name);
                                    setStaffPhoto(st.photoUrl);
                                    setStaffPosition(st.position);
                                    setStaffPhone(st.phone);
                                    setStaffAddress(st.address);
                                  }}
                                  className="min-h-10 sm:min-h-9 px-3 text-xs whitespace-nowrap"
                                >
                                  {t.common.edit}
                                </Button>
                                <Button
                                  tone="danger"
                                  onClick={() => onDeleteStaff(st.id)}
                                  className="min-h-10 sm:min-h-9 px-3 text-xs whitespace-nowrap"
                                >
                                  {t.common.delete}
                                </Button>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>

                {/* Modal Footer */}
                <div className="flex items-center justify-end gap-2.5 border-t border-border/60 bg-background/60 px-4 sm:px-6 py-3 shrink-0 pb-safe">
                  <Button tone="quiet" onClick={() => setActiveModal(null)} className="w-full sm:w-auto">
                    {t.common.close}
                  </Button>
                </div>
              </Surface>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 8. Sign out, Firestore Operational Cleanup & Delete Account */}
      <Surface className="p-4 sm:p-6 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="min-w-0 space-y-0.5">
            <h3 className="text-sm sm:text-base font-semibold text-foreground">
              {t.settings.accountSessionTitle}
            </h3>
            {t.settings.accountSessionSubtitle && (
              <p className="text-xs text-muted leading-relaxed">
                {t.settings.accountSessionSubtitle}
              </p>
            )}
          </div>
          <div className="grid grid-cols-1 sm:flex sm:items-center sm:flex-wrap gap-2.5 shrink-0">
            <Button tone="quiet" onClick={onLogout} className="w-full sm:w-auto whitespace-nowrap">
              <LogOut className="h-4 w-4 shrink-0" />
              <span>{t.settings.signOutSwitchBtn}</span>
            </Button>
            {activeOperatorClean === masterEmailClean && onPurgeNonManagementFirestore && (
              <Button
                tone="quiet"
                disabled={purgingFsBusy}
                onClick={() => {
                  setPurgeFsFeedback(null);
                  setConfirmPurgeFsOpen(true);
                }}
                className="w-full sm:w-auto whitespace-nowrap border-amber-500/40 text-amber-700 dark:text-amber-300 hover:bg-amber-500/10"
              >
                {purgingFsBusy ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4 shrink-0" />
                )}
                <span>
                  {purgingFsBusy ? t.settings.purgeFirestoreRunning : t.settings.purgeFirestoreBtn}
                </span>
              </Button>
            )}
            {activeOperatorClean === masterEmailClean && (
              <Button
                tone="danger"
                onClick={() => setConfirmDeleteOpen(true)}
                className="w-full sm:w-auto whitespace-nowrap"
              >
                <UserX className="h-4 w-4 shrink-0" />
                <span>{t.settings.deleteAccountBtn}</span>
              </Button>
            )}
          </div>
        </div>
        {purgeFsFeedback && (
          <div
            className={`flex items-start gap-2 rounded-lg px-3 py-2 text-xs ${
              purgeFsFeedback.type === 'success'
                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'bg-danger/10 text-danger'
            }`}
          >
            {purgeFsFeedback.type === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            )}
            <span className="leading-relaxed">{purgeFsFeedback.message}</span>
          </div>
        )}
      </Surface>

      {confirmPurgeFsOpen && onPurgeNonManagementFirestore && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-foreground/65 p-0 sm:p-4"
        >
          <Surface className="w-full max-w-md rounded-t-2xl sm:rounded-card p-5 sm:p-6 space-y-4 pb-safe">
            <div className="mx-auto h-1 w-10 rounded-full bg-border sm:hidden" />
            <h3 className="text-base font-semibold text-foreground">
              {t.settings.purgeFirestoreTitle}
            </h3>
            <p className="text-sm text-muted leading-relaxed">
              {t.settings.purgeFirestoreBody}
            </p>
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
              <Button
                tone="quiet"
                disabled={purgingFsBusy}
                onClick={() => setConfirmPurgeFsOpen(false)}
                className="w-full sm:w-auto"
              >
                {t.common.cancel}
              </Button>
              <Button
                tone="danger"
                disabled={purgingFsBusy}
                onClick={async () => {
                  setPurgingFsBusy(true);
                  setConfirmPurgeFsOpen(false);
                  try {
                    const res = await onPurgeNonManagementFirestore();
                    if (res.quotaExceeded) {
                      setPurgeFsFeedback({
                        type: 'error',
                        message: t.settings.purgeFirestoreQuotaMsg.replace(
                          '{count}',
                          String(res.totalDeleted)
                        ),
                      });
                    } else if (!res.ok) {
                      setPurgeFsFeedback({
                        type: 'error',
                        message: t.settings.purgeFirestoreErrorMsg,
                      });
                    } else if (res.totalDeleted === 0) {
                      setPurgeFsFeedback({
                        type: 'success',
                        message: t.settings.purgeFirestoreEmptyMsg,
                      });
                    } else {
                      setPurgeFsFeedback({
                        type: 'success',
                        message: t.settings.purgeFirestoreDoneMsg.replace(
                          '{count}',
                          String(res.totalDeleted)
                        ),
                      });
                    }
                  } catch {
                    setPurgeFsFeedback({
                      type: 'error',
                      message: t.settings.purgeFirestoreErrorMsg,
                    });
                  } finally {
                    setPurgingFsBusy(false);
                  }
                }}
                className="w-full sm:w-auto"
              >
                {t.settings.purgeFirestoreConfirmBtn}
              </Button>
            </div>
          </Surface>
        </div>
      )}

      {confirmDeleteOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-foreground/65 p-0 sm:p-4"
        >
          <Surface className="w-full max-w-md rounded-t-2xl sm:rounded-card p-5 sm:p-6 space-y-4 pb-safe">
            <div className="mx-auto h-1 w-10 rounded-full bg-border sm:hidden" />
            <h3 className="text-base font-semibold text-danger">
              {t.settings.confirmDeleteTitle.replace('{email}', session.email)}
            </h3>
            <p className="text-sm text-muted leading-relaxed">
              {t.settings.confirmDeleteBody}
            </p>
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
              <Button tone="quiet" onClick={() => setConfirmDeleteOpen(false)} className="w-full sm:w-auto">
                {t.common.cancel}
              </Button>
              <Button
                tone="danger"
                onClick={async () => {
                  setConfirmDeleteOpen(false);
                  await onDeleteAccount();
                }}
                className="w-full sm:w-auto"
              >
                {t.settings.confirmDeleteBtn}
              </Button>
            </div>
          </Surface>
        </div>
      )}
    </div>
  );
};

/* =========================================================
   12. ABOUT VIEW
   ========================================================= */
const ABOUT_FEATURE_ICONS: Array<Parameters<typeof Icon3D>[0]['name']> = [
  'pos',
  'stock-log',
  'products',
  'dashboard',
  'alert',
  'analytics',
  'settings',
];

declare const __POS_APP_VERSION__: string | undefined;

export const AboutView: React.FC = () => {
  const { t } = useI18n();
  const appVersion =
    typeof __POS_APP_VERSION__ !== 'undefined'
      ? __POS_APP_VERSION__
      : `v${posVersionManifest.version}`;
  const features = t.about.features.map((text, idx) => ({
    icon: ABOUT_FEATURE_ICONS[idx % ABOUT_FEATURE_ICONS.length],
    text,
  }));

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
      className="mx-auto w-full max-w-5xl space-y-4 sm:space-y-6 pb-2"
    >
      <Surface className="p-4 sm:p-8 space-y-5 sm:space-y-6 overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border/50 pb-5 sm:pb-6">
          <DrPosLogo size={58} showTagline />
          <div className="flex flex-col items-start sm:items-end gap-2">
            <span className="text-xs font-medium text-muted leading-relaxed">
              {t.about.tagline}
            </span>
            <div className="inline-flex items-center gap-2 rounded-control border border-primary/45 bg-gradient-to-r from-primary/15 via-primary/10 to-accent/15 px-3 py-1.5 shadow-xs">
              <span className="h-2 w-2 rounded-xs bg-primary shrink-0" aria-hidden="true" />
              <span className="text-xs font-bold tracking-wide text-primary">
                {t.about.versionLabel}
              </span>
              <span className="text-xs font-extrabold tabular-nums text-foreground font-mono">
                {appVersion}
              </span>
            </div>
          </div>
        </div>

        <div className="space-y-3.5 sm:space-y-4">
          <h2 className="text-base font-semibold text-foreground">{t.about.keyFeaturesTitle}</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-3.5">
            {features.map((f, idx) => (
              <div
                key={idx}
                className="flex items-center gap-3.5 rounded-card border border-border/70 bg-background/40 p-3.5 sm:p-4 transition-colors hover:border-primary/40"
              >
                <div className="shrink-0">
                  <Icon3D name={f.icon} size={34} />
                </div>
                <span className="text-sm font-medium text-foreground leading-snug">{f.text}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="border-t border-border/50 pt-5 sm:pt-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 sm:gap-4 min-w-0">
            <CambodiaFlagAnimated className="shrink-0" />
            <div className="min-w-0">
              <p className="text-xs text-muted">{t.about.developerLabel}</p>
              <p className="text-base sm:text-lg font-bold text-foreground truncate">
                {t.about.developerName}
              </p>
              <p className="text-xs sm:text-sm text-primary font-medium leading-snug">
                {t.about.developerRole}
              </p>
            </div>
          </div>

          <div className="relative overflow-hidden rounded-card border-2 border-primary/45 bg-gradient-to-br from-primary/15 via-surface to-accent/15 px-4 sm:px-5 py-3 shadow-sm sm:text-right shrink-0">
            <div className="flex items-center sm:justify-end gap-2">
              <span className="h-2 w-2 rounded-xs bg-primary shrink-0" aria-hidden="true" />
              <p className="text-xs font-extrabold uppercase tracking-wider text-primary">
                {t.about.versionLabel}
              </p>
            </div>
            <p className="mt-1 text-base sm:text-lg font-extrabold tracking-tight text-foreground font-mono tabular-nums">
              {appVersion}
            </p>
          </div>
        </div>
      </Surface>
    </motion.div>
  );
};

/* =========================================================
   13. PRIVACY POLICY VIEW
   ========================================================= */
interface PrivacySectionBlock {
  number: string;
  title: string;
  intro?: string;
  bullets?: Array<{ label: string; text: string; isEmail?: boolean }>;
  numberedItems?: Array<{ num: number; label: string; text: string }>;
  body?: string;
}

const PRIVACY_POLICY_SECTIONS: PrivacySectionBlock[] = [
  {
    number: '1',
    title: 'Information We Collect',
    intro:
      'To ensure smooth sales operations, inventory tracking, and accurate reporting, we collect the following types of information:',
    bullets: [
      {
        label: 'Account & Administrator Details:',
        text: 'Name, email address, phone number, administrative role (Super Admin / Staff), and encrypted authentication credentials (hashed passwords and security PINs).',
      },
      {
        label: 'Transaction & Sales Data:',
        text: 'Item lists, pricing, sales volumes, receipt records, payment methods, transaction timestamps, and financial summaries.',
      },
      {
        label: 'Customer & Delivery Information:',
        text: 'Customer names, phone numbers, and shipping addresses (when entered for order fulfillment and courier tracking).',
      },
      {
        label: 'Technical & Device Information:',
        text: 'IP addresses, browser types, device/hardware specifications, session logs, and access timestamps collected to detect fraudulent activities, automated bots, and unauthorized intrusions.',
      },
    ],
  },
  {
    number: '2',
    title: 'How We Use Your Information',
    intro: 'We process and utilize the collected data strictly for operational purposes:',
    numberedItems: [
      {
        num: 1,
        label: 'Core Operations:',
        text: 'Providing reliable point-of-sale functionality, real-time inventory management, and daily cash flow tracking.',
      },
      {
        num: 2,
        label: 'Account Security & Verification:',
        text: 'Authenticating Super Admin identities via automated One-Time Password (Email OTP) delivery during registration and critical administrative actions.',
      },
      {
        num: 3,
        label: 'Business Intelligence:',
        text: 'Generating analytics, sales summaries, and exportable financial reports for store owners.',
      },
      {
        num: 4,
        label: 'Platform Security:',
        text: 'Defending against automated bot attacks, unauthorized access attempts, and distributed threats using rate limiting and puzzle CAPTCHA mechanisms.',
      },
      {
        num: 5,
        label: 'Technical Support:',
        text: 'Diagnosing system faults, synchronization errors, and operational issues.',
      },
    ],
  },
  {
    number: '3',
    title: 'Data Storage & Security',
    bullets: [
      {
        label: 'Storage Architecture:',
        text: 'All structured operational and reporting data is securely maintained in managed cloud databases, paired with local browser storage (Local Storage / IndexedDB) for offline caching and fast front-end rendering.',
      },
      {
        label: 'Transmission Security:',
        text: 'All communications between client devices and servers are strictly enforced over HTTPS protocols with Transport Layer Security (TLS/SSL encryption in transit).',
      },
      {
        label: 'Credential Protection:',
        text: 'Passwords and authentication secrets are irreversibly hashed and salted; plaintext credentials are never logged or stored.',
      },
      {
        label: 'Access Control:',
        text: 'System administrative privileges are governed by multi-factor checks, including puzzle verification and email-based OTP challenges.',
      },
    ],
  },
  {
    number: '4',
    title: 'Third-Party Disclosures & Sharing',
    intro:
      'We do not sell, trade, rent, or disclose your business transaction records or personal information to third parties for marketing or advertising purposes. Disclosures occur only in the following contexts:',
    bullets: [
      {
        label: 'Infrastructure & Service Providers:',
        text: 'Trusted cloud infrastructure platforms, managed database clusters, and transactional email relay services (such as SMTP gateways for automated OTP delivery) operating under strict data confidentiality obligations.',
      },
      {
        label: 'Legal Compliance:',
        text: 'In response to lawful requests, official search warrants, court orders, or mandatory government inquiries under applicable regulatory frameworks.',
      },
    ],
  },
  {
    number: '5',
    title: 'Data Ownership & User Rights',
    intro:
      'You maintain full ownership of your business data. Within the application, you retain the right to:',
    bullets: [
      {
        label: 'Access & Rectify:',
        text: 'Inspect, edit, and update staff account credentials, catalog inventories, and store profile information at any time.',
      },
      {
        label: 'Data Portability:',
        text: 'Export transaction records, inventory reports, and customer delivery logs in standard formats (such as Excel, CSV, or PDF).',
      },
      {
        label: 'Account & Data Deletion:',
        text: 'Request the complete erasure of your administrative profile and historical store data from our active databases, subject to any statutory accounting retention periods.',
      },
    ],
  },
  {
    number: '6',
    title: 'Modifications to This Policy',
    body: 'We may update this Privacy Policy periodically to reflect new software features, security updates, or adjustments in statutory standards. Any revisions will be published directly within the application, accompanied by an updated "Last Updated" timestamp at the top of this document.',
  },
  {
    number: '7',
    title: 'Contact Information',
    intro:
      'If you have inquiries, security concerns, or requests regarding this Privacy Policy or your data, please contact:',
    bullets: [
      {
        label: 'Lead Developer & Administrator:',
        text: 'Huot Dara',
      },
      {
        label: 'Application Name:',
        text: 'DR-POS Web Application',
      },
      {
        label: 'Official Support Email:',
        text: 'darahouthr@gmail.com',
        isEmail: true,
      },
    ],
  },
];

export const PrivacyPolicyView: React.FC = () => {
  return (
    <motion.div
      initial={{ opacity: 0, y: 24, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: 'spring', stiffness: 360, damping: 28, mass: 0.82 }}
      className="mx-auto w-full max-w-4xl space-y-4 sm:space-y-5 pb-3"
    >
      <Surface className="p-4 sm:p-8 space-y-5 sm:space-y-6 overflow-hidden">
        {/* Standard Legal Document Header */}
        <div className="space-y-4 border-b border-border/60 pb-5 sm:pb-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
            <div className="flex items-center gap-3.5 min-w-0">
              <div className="shrink-0">
                <Icon3D name="privacy-policy" size={44} />
              </div>
              <div className="min-w-0">
                <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground leading-tight">
                  Privacy Policy
                </h1>
                <p className="mt-1 text-xs sm:text-sm font-medium text-primary">
                  DR-POS Web Application
                </p>
              </div>
            </div>

            <div className="flex flex-wrap sm:flex-col sm:items-end gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-control border border-primary/35 bg-primary/10 px-3 py-1 text-xs font-semibold text-primary">
                <Shield className="h-3.5 w-3.5 shrink-0" />
                <span>Last Updated: November 22, 2026</span>
              </span>
              <span className="text-xs font-medium text-muted">
                Developer &amp; System Administrator:{' '}
                <strong className="text-foreground">Huot Dara</strong>
              </span>
            </div>
          </div>

          <p className="rounded-card border border-border/70 bg-background/60 p-3.5 sm:p-4 text-xs sm:text-sm leading-relaxed text-foreground/90">
            This Privacy Policy describes how the DR-POS Web Application (&quot;we&quot;,
            &quot;us&quot;, or &quot;the System&quot;) collects, uses, stores, and protects your
            personal information and business transaction data when you access and use our
            web-based Point of Sale application.
          </p>
        </div>

        {/* Structured Numbered Sections */}
        <div className="space-y-3.5 sm:space-y-4">
          {PRIVACY_POLICY_SECTIONS.map((sec, idx) => (
            <motion.section
              key={sec.number}
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{
                type: 'spring',
                stiffness: 380,
                damping: 30,
                delay: 0.04 + idx * 0.035,
              }}
              className="rounded-card border border-border/75 bg-background/40 p-4 sm:p-5 space-y-3"
            >
              <div className="flex items-center gap-2.5">
                <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control bg-primary/14 text-xs font-extrabold tabular-nums text-primary">
                  {sec.number}
                </span>
                <h2 className="text-sm sm:text-base font-bold text-foreground leading-snug">
                  {sec.title}
                </h2>
              </div>

              {sec.intro && (
                <p className="text-xs sm:text-sm leading-relaxed text-muted">{sec.intro}</p>
              )}

              {sec.body && (
                <p className="text-xs sm:text-sm leading-relaxed text-foreground/90">{sec.body}</p>
              )}

              {sec.bullets && (
                <ul className="space-y-2.5 pl-1">
                  {sec.bullets.map((item) => (
                    <li
                      key={item.label}
                      className="flex items-start gap-2.5 text-xs sm:text-sm leading-relaxed text-foreground/90"
                    >
                      <span
                        aria-hidden="true"
                        className="mt-2 h-1.5 w-1.5 rounded-full bg-primary shrink-0"
                      />
                      <span className="min-w-0">
                        <strong className="font-semibold text-foreground">{item.label}</strong>{' '}
                        {item.isEmail ? (
                          <a
                            href={`mailto:${item.text}`}
                            className="font-semibold text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary break-all"
                          >
                            {item.text}
                          </a>
                        ) : (
                          item.text
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              {sec.numberedItems && (
                <ol className="space-y-2.5 pl-1">
                  {sec.numberedItems.map((item) => (
                    <li
                      key={item.num}
                      className="flex items-start gap-2.5 text-xs sm:text-sm leading-relaxed text-foreground/90"
                    >
                      <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/12 text-[11px] font-bold tabular-nums text-primary">
                        {item.num}
                      </span>
                      <span className="min-w-0">
                        <strong className="font-semibold text-foreground">{item.label}</strong>{' '}
                        {item.text}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </motion.section>
          ))}
        </div>
      </Surface>
    </motion.div>
  );
};
