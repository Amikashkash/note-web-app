/**
 * Zustand Store לניהול מצב האימות
 *
 * `initialize` נקרא פעם אחת מ-`App` ומקים מאזין יחיד למצב האימות.
 * הוא אידמפוטנטי: קריאה חוזרת לא תפתח מאזין נוסף, כך שגם אם קומפוננטה
 * כלשהי תקרא לו בטעות המצב יישאר עקבי.
 */

import { create } from 'zustand';
import { User as FirebaseUser } from 'firebase/auth';
import {
  doc,
  getDoc,
  getDocFromCache,
  serverTimestamp,
  setDoc,
  updateDoc,
  type DocumentSnapshot,
} from 'firebase/firestore';
import { db } from '@/services/firebase/config';
import { onAuthChange } from '@/services/firebase/auth';
import { upsertUserLookup } from '@/services/api/users';
import { DEFAULT_USER_SETTINGS } from '@/utils/defaults';
import { getErrorMessage } from '@/utils/errors';
import { logger } from '@/utils/logger';
import type { User, UserSettings } from '@/types';
import { isClearRequested, isSigningOutHere } from '@/services/firebase/localData';

interface AuthState {
  firebaseUser: FirebaseUser | null;
  user: User | null;
  isLoading: boolean;
  error: string | null;
  initialized: boolean;

  setError: (error: string | null) => void;
  updateSettings: (settings: Partial<UserSettings>) => Promise<void>;
  initialize: () => void;
}

/** המאזין הפעיל למצב האימות - יחיד לכל אורך חיי האפליקציה */
let authUnsubscribe: (() => void) | null = null;

/** המשתמש האחרון שהמאזין קיבל: קריאה איטית של משתמש קודם לא דורסת אותו */
let authUser: FirebaseUser | null = null;

/**
 * כמה מחכים לקריאת מסמך המשתמש מהשרת לפני שממשיכים בלעדיה (v1.44.3).
 * ברשת חלשה `getDoc` יכול להתעכב הרבה לפני שהוא נופל ל-cache, וכל הזמן
 * הזה האפליקציה על "טוען...".
 */
export const USER_READ_TIMEOUT_MS = 5000;

const TIMED_OUT = Symbol('timed out');
const READ_FAILED = Symbol('read failed');

/** המשתמש מתוך ההתחברות עצמה, עם הגדרות ברירת המחדל. `createdAt` נקבע בשרת */
const userFromSignIn = (firebaseUser: FirebaseUser): User =>
  ({
    uid: firebaseUser.uid,
    email: firebaseUser.email ?? '',
    displayName: firebaseUser.displayName ?? '',
    photoURL: firebaseUser.photoURL,
    settings: DEFAULT_USER_SETTINGS,
  }) as User;

/**
 * כתיבות של ההתחברות יוצאות בלי לחכות להן (v1.44.3): עם `persistentLocalCache`
 * ה-promise של כתיבה מתממש רק כשהשרת מאשר, וברשת חלשה ההמתנה השאירה את
 * האפליקציה על "טוען..." לתמיד. הכתיבה עצמה כבר במכשיר ותישלח כשתהיה רשת.
 */
const writeInBackground = (write: Promise<unknown>, what: string): void => {
  write.catch((error: unknown) => logger.error(`Error writing ${what}:`, error));
};

/**
 * המשתמש מתשובת השרת. מסמך שלא קיים - נוצר (הרשמה, התחברות ראשונה עם Google).
 * רשומת החיפוש מתרעננת בכל התחברות, כדי שגם משתמשים ותיקים יהיו ניתנים לשיתוף.
 */
const userFromServer = (firebaseUser: FirebaseUser, snapshot: DocumentSnapshot): User => {
  const user = snapshot.exists() ? (snapshot.data() as User) : userFromSignIn(firebaseUser);
  if (!snapshot.exists()) {
    logger.debug('Creating user document for', firebaseUser.uid);
    writeInBackground(
      setDoc(snapshot.ref, { ...user, createdAt: serverTimestamp() }),
      'the user document'
    );
  }
  writeInBackground(
    upsertUserLookup(firebaseUser.uid, firebaseUser.email ?? '', firebaseUser.displayName ?? ''),
    'the user lookup entry'
  );
  return user;
};

/**
 * מסמך המשתמש. זו הנקודה היחידה שיוצרת מסמך משתמש - בהרשמה, בהתחברות עם
 * Google ובכל התחברות של משתמש קיים.
 *
 * הקריאה מהשרת מוגבלת בזמן (`USER_READ_TIMEOUT_MS`). אחריו: המסמך מה-cache,
 * ואם אין - משתמש מההתחברות עם הגדרות ברירת המחדל. **מהמצב הזה לא נוצר מסמך**:
 * רק תשובת השרת קובעת שהמסמך לא קיים. כשהיא מגיעה, `onLateUser` מקבל את
 * המשתמש ממנה.
 */
const ensureUserDocument = async (
  firebaseUser: FirebaseUser,
  onLateUser: (user: User) => void
): Promise<User> => {
  const userRef = doc(db, 'users', firebaseUser.uid);
  const read = getDoc(userRef);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), USER_READ_TIMEOUT_MS);
  });
  // קריאה שנכשלה (offline בלי cache, שגיאה זמנית) - כמו קריאה איטית (v1.44.6).
  // קודם היא השאירה מחובר בלי `user`, ומסך השיתוף ומסך ההתחברות הפנו זה לזה
  const first = await Promise.race([read, timeout])
    .catch((error: unknown): typeof READ_FAILED => {
      logger.error('Error loading user data:', error);
      return READ_FAILED;
    })
    .finally(() => clearTimeout(timer));
  if (first !== TIMED_OUT && first !== READ_FAILED) return userFromServer(firebaseUser, first);

  let returned = false;
  let lateUser: User | null = null;
  if (first === TIMED_OUT) {
    logger.warn('Reading the user document is slow; continuing with local data');
    read
      .then((snapshot) => {
        const user = userFromServer(firebaseUser, snapshot);
        if (returned) onLateUser(user);
        else lateUser = user;
      })
      .catch((error: unknown) => logger.error('Error loading user data:', error));
  }

  let fallback: User;
  try {
    const cached = await getDocFromCache(userRef);
    fallback = cached.exists() ? (cached.data() as User) : userFromSignIn(firebaseUser);
  } catch {
    // לא ב-cache
    fallback = userFromSignIn(firebaseUser);
  }
  returned = true;
  return lateUser ?? fallback;
};

/**
 * הגדרות שהשתנו מקומית מאז ההתחברות, בנתיבי שדות (`settings.theme`).
 * תשובת שרת מאוחרת ממוזגת איתן ולא דורסת אותן. מתאפס בכל התחברות והתנתקות.
 */
let localSettingChanges: Record<string, unknown> = {};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `{ reminders: { sound: false } }` → `{ 'settings.reminders.sound': false }`. מערך הוא ערך אחד */
const settingsFieldPaths = (changes: object, prefix = 'settings'): Record<string, unknown> =>
  Object.entries(changes).reduce<Record<string, unknown>>((paths, [key, value]) => {
    if (value === undefined) return paths;
    const path = `${prefix}.${key}`;
    return isPlainObject(value) ? { ...paths, ...settingsFieldPaths(value, path) } : { ...paths, [path]: value };
  }, {});

/** ההגדרות עם השינויים (בנתיבי שדות) מעליהן. לא משנה את המקור. מסמך ישן בלי `settings` - מאובייקט ריק */
const withFieldPaths = (settings: UserSettings | undefined, changes: Record<string, unknown>): UserSettings => {
  const result = structuredClone(settings ?? {}) as Record<string, unknown>;
  for (const [path, value] of Object.entries(changes)) {
    const keys = path.split('.').slice(1);
    let target = result;
    for (const key of keys.slice(0, -1)) {
      if (!isPlainObject(target[key])) target[key] = {};
      target = target[key] as Record<string, unknown>;
    }
    target[keys[keys.length - 1]] = value;
  }
  return result as unknown as UserSettings;
};

export const useAuthStore = create<AuthState>((set, get) => ({
  firebaseUser: null,
  user: null,
  isLoading: true,
  error: null,
  initialized: false,

  setError: (error) => set({ error }),

  /**
   * עדכון הגדרות משתמש (v1.44.3).
   *
   * - **רק המפתחות שהשתנו**, בנתיבי שדות (`settings.theme`). כתיבה של כל
   *   האובייקט הייתה דורסת בשרת את ההגדרות האמיתיות כשהמשתמש בזיכרון הוא
   *   ברירת המחדל (`ensureUserDocument`, בלי cache). אובייקט פנימי נכתב
   *   מפתח-מפתח, כדי שלא יימחקו המפתחות האחרים שלו.
   * - **בלי לחכות לשרת**, מאותה סיבה כמו הכתיבות של ההתחברות: המצב מתעדכן
   *   מיד, הכתיבה יוצאת ברקע, ושגיאה נרשמת ומוצגת דרך `error`.
   * - המפתחות שהשתנו נזכרים עד ההתנתקות, כדי שתשובת שרת מאוחרת לא תדרוס אותם.
   */
  updateSettings: async (newSettings) => {
    const { user } = get();
    if (!user) {
      throw new Error('משתמש לא מחובר');
    }

    const changes = settingsFieldPaths(newSettings);
    if (Object.keys(changes).length === 0) return;
    Object.assign(localSettingChanges, changes);
    set({ user: { ...user, settings: withFieldPaths(user.settings, changes) } });

    updateDoc(doc(db, 'users', user.uid), changes).catch((error: unknown) => {
      logger.error('Error updating settings:', error);
      set({ error: getErrorMessage(error) });
    });
  },

  /**
   * הקמת המאזין למצב האימות. בטוח לקריאה חוזרת.
   *
   * המאזין חי לכל אורך חיי האפליקציה ואינו מבוטל בהתנתקות: הוא זה
   * שמנקה את המצב כשמתקבל `null`, ומזהה התחברות חוזרת בלי רענון דף.
   */
  initialize: () => {
    if (get().initialized) return;
    set({ initialized: true });

    // הגנה מפני מאזין כפול אחרי hot-reload בפיתוח
    if (authUnsubscribe) authUnsubscribe();

    authUnsubscribe = onAuthChange(async (firebaseUser) => {
      if (!firebaseUser) {
        // התנתקות עם מחיקת הנתונים המקומיים בלשונית אחרת: Firestore כאן
        // נעצר במחיקה (ה-SDK עוצר כל לשונית כדי לאפשר אותה). טוענים מחדש
        if (get().firebaseUser && isClearRequested() && !isSigningOutHere()) {
          window.location.reload();
          return;
        }
        logger.debug('User signed out');
        authUser = null;
        localSettingChanges = {};
        set({ firebaseUser: null, user: null, isLoading: false, error: null });
        return;
      }

      logger.debug('User signed in:', firebaseUser.uid);
      authUser = firebaseUser;
      localSettingChanges = {};

      try {
        const user = await ensureUserDocument(firebaseUser, (lateUser) => {
          // תשובת השרת הגיעה אחרי שהמשכנו בלעדיה: רק אם זה עדיין אותו משתמש
          // ההגדרות שהמשתמש שינה בינתיים נשארות (`updateSettings`)
          if (get().firebaseUser?.uid === firebaseUser.uid) {
            set({ user: { ...lateUser, settings: withFieldPaths(lateUser.settings, localSettingChanges) } });
          }
        });
        // התנתק או התחלף בזמן הקריאה: המצב כבר של המאזין הבא
        if (authUser !== firebaseUser) return;
        set({ firebaseUser, user, isLoading: false, error: null });
      } catch (error) {
        logger.error('Error loading user data:', error);
        if (authUser !== firebaseUser) return;
        // המשתמש מאומת גם אם משהו נכשל כאן - לא חוסמים אותו, ומסמנים את
        // השגיאה. מחובר תמיד עם `user` (v1.44.6): המסכים וה-hooks נשענים עליו
        set({
          firebaseUser,
          user: userFromSignIn(firebaseUser),
          isLoading: false,
          error: 'שגיאה בטעינת נתוני המשתמש',
        });
      }
    });
  },
}));
