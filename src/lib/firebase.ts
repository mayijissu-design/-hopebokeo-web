import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import {
  initializeFirestore,
  getFirestore,
  memoryLocalCache,
  setLogLevel,
  collection,
  doc,
  getDocs as rawGetDocs,
  getDoc as rawGetDoc,
  getDocFromServer as rawGetDocFromServer,
  setDoc as rawSetDoc,
  deleteDoc as rawDeleteDoc,
  onSnapshot as rawOnSnapshot,
  enableNetwork,
  disableNetwork,
  type DocumentReference,
  type DocumentData,
  type SetOptions,
  type Query,
  type QuerySnapshot,
  type DocumentSnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

// Silence internal @firebase/firestore SDK console.error logs during free-tier quota backoff or network transitions
setLogLevel('silent');

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

export const auth = getAuth(app);

const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';

let dbInstance: ReturnType<typeof getFirestore>;

try {
  dbInstance = initializeFirestore(
    app,
    {
      localCache: memoryLocalCache(),
      experimentalForceLongPolling: true,
    },
    databaseId
  );
} catch {
  dbInstance = getFirestore(app, databaseId);
}

export const db = dbInstance;

const READ_QUOTA_KEY = 'hb_fs_read_quota_cooldown_until';
const QUOTA_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes read cooldown when daily free read quota is exhausted

// Clean up any legacy write-quota lock from sessionStorage that previously blocked writes
try {
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.removeItem('hb_fs_write_quota_cooldown_until');
  }
} catch {}

function getStoredCooldown(key: string): number {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const val = Number(sessionStorage.getItem(key) || '0');
      return isNaN(val) ? 0 : val;
    }
  } catch {}
  return 0;
}

function setStoredCooldown(key: string, until: number): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(key, String(until));
    }
  } catch {}
}

let readQuotaCooldownUntil = getStoredCooldown(READ_QUOTA_KEY);

export function isFirestoreWriteQuotaExhausted(): boolean {
  return false;
}

export function isFirestoreQuotaExhaustedError(err: unknown): boolean {
  const msg = String((err as any)?.message || (err as any)?.code || err || '');
  return (
    msg.includes('resource-exhausted') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('Quota limit exceeded') ||
    msg.includes('Quota exceeded')
  );
}

export function formatFirestoreErrorMessage(err: unknown, lang: string = 'lo'): string {
  const rawMsg = String((err as any)?.message || (err as any)?.code || err || 'Unknown Firebase error');
  if (isFirestoreQuotaExhaustedError(err)) {
    return lang === 'lo'
      ? 'ບັນທຶກລົງ Firebase ບໍ່ສຳເລັດ: ໂຄຕ້າ Firebase Firestore ເຕັມແລ້ວ (Quota Exceeded / resource-exhausted). ກະລຸນາລໍຖ້າໂຄຕ້າຣີເຊັດ ຫຼື ອັບເກຣດແພັກເກັດ Firebase.'
      : 'Firebase save failed: Firestore quota exceeded (resource-exhausted).';
  }
  if (rawMsg.includes('permission-denied') || rawMsg.includes('PERMISSION_DENIED')) {
    return lang === 'lo'
      ? 'ບັນທຶກລົງ Firebase ບໍ່ສຳເລັດ: ບໍ່ມີສິດການເຂົ້າເຖິງຖານຂໍ້ມູນ (Permission Denied).'
      : 'Firebase save failed: Permission denied.';
  }
  if (rawMsg.includes('exceeds the maximum allowed size') || rawMsg.includes('too large') || rawMsg.includes('invalid-argument')) {
    return lang === 'lo'
      ? 'ບັນທຶກລົງ Firebase ບໍ່ສຳເລັດ: ຂະໜາດຂໍ້ມູນ ຫຼື ຮູບພາບໃຫຍ່ເກີນຂີດຈຳກັດຂອງ Firestore.'
      : 'Firebase save failed: Document or image size exceeds Firestore limit.';
  }
  if (rawMsg.includes('timed out')) {
    return lang === 'lo'
      ? 'ບັນທຶກລົງ Firebase ບໍ່ສຳເລັດ: ການເຊື່ອມຕໍ່ Firebase ໝົດເວລາ (Timeout) ຫຼື ໂຄຕ້າ Firebase ອາດເຕັມ.'
      : 'Firebase save failed: Connection to Firestore timed out (or quota exhausted).';
  }
  return lang === 'lo'
    ? `ບັນທຶກລົງ Firebase ບໍ່ສຳເລັດ: ${rawMsg}`
    : `Firebase save failed: ${rawMsg}`;
}

function tripReadQuotaCircuitBreaker(): void {
  readQuotaCooldownUntil = Date.now() + QUOTA_COOLDOWN_MS;
  setStoredCooldown(READ_QUOTA_KEY, readQuotaCooldownUntil);
}

/**
 * Strict wrapper around Firestore `setDoc`.
 * Never swallows errors: if Firestore rejects the write or times out after 12s,
 * rejects with an explicit Error so the UI can alert the user instead of faking success.
 */
export async function setDoc<AppModelType = DocumentData, DbModelType extends DocumentData = DocumentData>(
  reference: DocumentReference<AppModelType, DbModelType>,
  data: any,
  options?: SetOptions
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Firestore write timed out after 12000ms (network offline or Firebase quota exhausted)'));
    }, 12000);

    const writePromise = options
      ? rawSetDoc(reference, data, options)
      : rawSetDoc(reference, data);

    writePromise
      .then(() => {
        clearTimeout(timer);
        resolve();
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

/**
 * Strict wrapper around Firestore `deleteDoc`.
 * Rejects on failure or timeout so callers can surface the error to the user.
 */
export async function deleteDoc<AppModelType = DocumentData, DbModelType extends DocumentData = DocumentData>(
  reference: DocumentReference<AppModelType, DbModelType>
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Firestore delete timed out after 12000ms'));
    }, 12000);

    rawDeleteDoc(reference)
      .then(() => {
        clearTimeout(timer);
        resolve();
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

/**
 * Quota-safe wrapper around Firestore `getDoc`.
 */
export async function getDoc<AppModelType = DocumentData, DbModelType extends DocumentData = DocumentData>(
  reference: DocumentReference<AppModelType, DbModelType>
): Promise<DocumentSnapshot<AppModelType, DbModelType>> {
  if (Date.now() < readQuotaCooldownUntil) {
    throw new Error('resource-exhausted: Firestore read cooldown active');
  }
  try {
    return await rawGetDoc(reference);
  } catch (err) {
    if (isFirestoreQuotaExhaustedError(err)) {
      tripReadQuotaCircuitBreaker();
    }
    throw err;
  }
}

/**
 * Quota-safe wrapper around Firestore `getDocs`.
 */
export async function getDocs<AppModelType = DocumentData, DbModelType extends DocumentData = DocumentData>(
  query: Query<AppModelType, DbModelType>
): Promise<QuerySnapshot<AppModelType, DbModelType>> {
  if (Date.now() < readQuotaCooldownUntil) {
    throw new Error('resource-exhausted: Firestore read cooldown active');
  }
  try {
    return await rawGetDocs(query);
  } catch (err) {
    if (isFirestoreQuotaExhaustedError(err)) {
      tripReadQuotaCircuitBreaker();
    }
    throw err;
  }
}

export const getDocFromServer = rawGetDocFromServer;

/**
 * Quota-safe wrapper around Firestore `onSnapshot`.
 */
export const onSnapshot: typeof rawOnSnapshot = ((...args: any[]) => {
  if (Date.now() < readQuotaCooldownUntil) {
    return (() => {}) as Unsubscribe;
  }
  try {
    return (rawOnSnapshot as any)(...args);
  } catch (err) {
    if (isFirestoreQuotaExhaustedError(err)) {
      tripReadQuotaCircuitBreaker();
    }
    return (() => {}) as Unsubscribe;
  }
}) as typeof rawOnSnapshot;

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

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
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
  console.warn('Firestore notice: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export {
  collection,
  doc,
  enableNetwork,
  disableNetwork,
};
