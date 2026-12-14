import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  browserLocalPersistence,
  createUserWithEmailAndPassword,
  deleteUser,
  EmailAuthProvider,
  fetchSignInMethodsForEmail,
  getAuth,
  GoogleAuthProvider,
  initializeAuth,
  inMemoryPersistence,
  linkWithCredential,
  sendEmailVerification,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  updateProfile,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

export const db: Firestore = getFirestore(app, firebaseConfig.firestoreDatabaseId);

// Default in-memory Firestore local cache avoids IndexedDB primary-lease clock-skew
// errors ("Detected an update time that is in the future") and multi-tab lock conflicts.
export const firestorePersistenceReady: Promise<void> = Promise.resolve();
export const auth = getAuth(app);

setPersistence(auth, browserLocalPersistence).catch((err) => {
  console.error('Failed to enable Firebase Auth local persistence:', err);
});

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

function getOrCreateSecondaryFirebase(): {
  secondaryApp: FirebaseApp;
  secondaryAuth: ReturnType<typeof getAuth>;
  secondaryDb: Firestore;
} {
  const SECONDARY_NAME = 'drpos-secondary-admin';
  const alreadyExists = getApps().some((a) => a.name === SECONDARY_NAME);
  const secondaryApp = alreadyExists
    ? getApp(SECONDARY_NAME)
    : initializeApp(firebaseConfig, SECONDARY_NAME);
  const secondaryAuth = alreadyExists
    ? getAuth(secondaryApp)
    : initializeAuth(secondaryApp, { persistence: inMemoryPersistence });
  const secondaryDb = getFirestore(secondaryApp, firebaseConfig.firestoreDatabaseId);
  return { secondaryApp, secondaryAuth, secondaryDb };
}

export async function createSecondaryAdminUser(
  rawEmail: string,
  password: string,
  displayName: string,
  onSeedWorkspace?: (targetDb: Firestore, uid: string, email: string, name: string) => Promise<void>,
  onCreatedIdToken?: (idToken: string, email: string, name: string) => Promise<void>
): Promise<{ uid: string; email: string; displayName: string }> {
  const email = rawEmail.trim().toLowerCase();
  const cleanName = displayName.trim() || email.split('@')[0] || 'DR-POS Admin';
  const { secondaryAuth, secondaryDb } = getOrCreateSecondaryFirebase();

  try {
    const methods = await fetchSignInMethodsForEmail(secondaryAuth, email).catch(() => []);
    if (methods.length > 0) {
      const dupErr = new Error('auth/email-already-in-use') as Error & { code?: string };
      dupErr.code = 'auth/email-already-in-use';
      throw dupErr;
    }

    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    await updateProfile(cred.user, { displayName: cleanName }).catch(() => {});
    sendEmailVerification(cred.user).catch(() => {});

    if (onSeedWorkspace) {
      await onSeedWorkspace(secondaryDb, cred.user.uid, email, cleanName).catch(() => {});
    }

    if (onCreatedIdToken) {
      const idToken = await cred.user.getIdToken().catch(() => '');
      if (idToken) {
        await onCreatedIdToken(idToken, email, cleanName).catch(() => {});
      }
    }

    return {
      uid: cred.user.uid,
      email,
      displayName: cleanName,
    };
  } finally {
    await signOut(secondaryAuth).catch(() => {});
  }
}

export async function createOrRecoverWarehouseAuthUser(
  rawEmail: string,
  password: string,
  displayName: string,
  onPersist: (user: {
    uid: string;
    email: string;
    displayName: string;
  }) => Promise<{ ok: boolean; error?: string }>
): Promise<{ ok: boolean; uid: string; email: string; displayName: string; error?: string }> {
  const email = rawEmail.trim().toLowerCase();
  const cleanName = displayName.trim() || email.split('@')[0] || 'Warehouse';
  const { secondaryAuth, secondaryDb } = getOrCreateSecondaryFirebase();

  let targetUser: User | null = null;
  let newlyCreated = false;

  try {
    try {
      const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
      targetUser = cred.user;
      newlyCreated = true;
      await updateProfile(cred.user, { displayName: cleanName }).catch(() => {});
    } catch (createErr) {
      const code = (createErr as { code?: string })?.code || '';
      if (code !== 'auth/email-already-in-use') {
        throw createErr;
      }

      // Recover an uninitialized orphaned Auth user left by a previously failed creation,
      // strictly only if the caller proves knowledge of the password AND no workspace exists.
      let recoveredUser: User | null = null;
      try {
        const signInCred = await signInWithEmailAndPassword(secondaryAuth, email, password);
        recoveredUser = signInCred.user;
      } catch {
        throw createErr;
      }

      const wsRef = doc(secondaryDb, 'workspaces', recoveredUser.uid);
      const wsSnap = await getDocFromServer(wsRef).catch(() => getDoc(wsRef));
      if (wsSnap.exists()) {
        throw createErr;
      }

      targetUser = recoveredUser;
      newlyCreated = false;
      if (recoveredUser.displayName !== cleanName) {
        await updateProfile(recoveredUser, { displayName: cleanName }).catch(() => {});
      }
    }

    const persistRes = await onPersist({
      uid: targetUser.uid,
      email,
      displayName: cleanName,
    });

    if (!persistRes.ok) {
      if (newlyCreated && targetUser) {
        await deleteUser(targetUser).catch(() => {});
      }
      return {
        ok: false,
        uid: targetUser.uid,
        email,
        displayName: cleanName,
        error: persistRes.error,
      };
    }

    return {
      ok: true,
      uid: targetUser.uid,
      email,
      displayName: cleanName,
    };
  } finally {
    await signOut(secondaryAuth).catch(() => {});
  }
}

export async function setOrLinkCurrentAdminPassword(newPassword: string): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.email) {
    throw new Error('សូមចូលគណនី Admin ជាមុនសិន។');
  }
  const hasPasswordProvider = user.providerData.some((p) => p.providerId === 'password');
  if (hasPasswordProvider) {
    await updatePassword(user, newPassword);
    return;
  }
  const credential = EmailAuthProvider.credential(user.email, newPassword);
  await linkWithCredential(user, credential);
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

const FS_QUOTA_COOLDOWN_KEY = 'drpos_fs_quota_cooldown_until_v1';
let fsWriteQuotaCooldownUntil = (() => {
  try {
    if (typeof window !== 'undefined') {
      const raw = Number(window.localStorage.getItem(FS_QUOTA_COOLDOWN_KEY) || '0');
      if (Number.isFinite(raw) && raw > Date.now()) return raw;
    }
  } catch {
    // Ignore storage errors
  }
  return 0;
})();

export function isQuotaFirestoreError(err: unknown): boolean {
  const code = String((err as { code?: string })?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('quota exceeded') ||
    msg.includes('quota limit exceeded') ||
    msg.includes('free daily read units') ||
    msg.includes('free daily write units')
  );
}

export function markFirestoreWriteQuotaExhausted(ms = 60 * 60 * 1000): void {
  fsWriteQuotaCooldownUntil = Math.max(fsWriteQuotaCooldownUntil, Date.now() + ms);
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(FS_QUOTA_COOLDOWN_KEY, String(fsWriteQuotaCooldownUntil));
    }
  } catch {
    // Ignore storage errors
  }
}

export function clearFirestoreWriteQuotaExhausted(): void {
  fsWriteQuotaCooldownUntil = 0;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(FS_QUOTA_COOLDOWN_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function isFirestoreWriteQuotaCooldownActive(): boolean {
  if (Date.now() < fsWriteQuotaCooldownUntil) return true;
  try {
    if (typeof window !== 'undefined') {
      const raw = Number(window.localStorage.getItem(FS_QUOTA_COOLDOWN_KEY) || '0');
      if (Number.isFinite(raw) && Date.now() < raw) {
        fsWriteQuotaCooldownUntil = raw;
        return true;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return false;
}

let lastQuotaConsoleLogAt = 0;

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errMsg = error instanceof Error ? error.message : String(error);
  const errInfo: FirestoreErrorInfo = {
    error: errMsg,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  const serialized = JSON.stringify(errInfo);
  const isQuotaBurst = isQuotaFirestoreError(error);
  if (isQuotaBurst) {
    markFirestoreWriteQuotaExhausted();
    const now = Date.now();
    if (now - lastQuotaConsoleLogAt >= 60_000) {
      lastQuotaConsoleLogAt = now;
      console.warn('Firestore Quota Notice: ', serialized);
    }
  } else {
    console.error('Firestore Error: ', serialized);
  }
  throw new Error(serialized);
}

async function testConnection() {
  await firestorePersistenceReady;
  if (typeof window !== 'undefined') {
    await new Promise((r) => window.setTimeout(r, 1500));
    try {
      if (window.sessionStorage?.getItem('drpos_supa_configured_hint') === '1') {
        return;
      }
    } catch {
      // Ignore storage access errors
    }
  }
  if (isFirestoreWriteQuotaCooldownActive()) {
    return;
  }
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (isQuotaFirestoreError(error)) {
      markFirestoreWriteQuotaExhausted();
      return;
    }
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();
