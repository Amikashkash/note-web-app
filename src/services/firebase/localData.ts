/**
 * הנתונים ש-Firestore שומר במכשיר (persistence, v1.35.0): הפתקים שנקראו,
 * וכתיבות שעוד לא הגיעו לשרת. שורדים סגירה של האפליקציה - וזו הכוונה:
 * פתיחה בלי רשת, ומה שנכתב offline לא נעלם.
 *
 * **בהתנתקות מוחקים אותם**, כדי שמי שמשתמש אחר כך באותו דפדפן לא יראה
 * את הפתקים (`clearLocalData`). אבל קודם בודקים שאין כתיבות ממתינות
 * (`pendingWritesSettle`): מחיקה הייתה זורקת אותן. אם יש - המשתמש בוחר
 * (`ProfileMenu`), ולעולם לא נמחקות בשקט.
 *
 * למה דגל ב-localStorage: `clearIndexedDbPersistence` עובד רק על מופע
 * שנעצר (`terminate`), וכל הלשוניות צריכות לשחרר את מסד הנתונים. אם
 * המחיקה לא הסתיימה (לשונית אחרת תקועה, הדף נסגר באמצע), הדגל נשאר,
 * והטעינה הבאה מוחקת לפני ש-Firestore מתחיל (`clearLocalDataIfRequested`
 * ב-`config.ts`). לשוניות אחרות רואות את ההתנתקות (Auth משותף), רואות את
 * הדגל, ונטענות מחדש (`authStore`).
 *
 * מאז v1.36.0 נמחקים יחד איתם גם `draftJournal` (שמירות שעוד לא אושרו,
 * `utils/draftJournal.ts`) והטקסט שנשמר בצד כשהגרסה נחסמה
 * (`utils/unsavedStash.ts`). שניהם נספרים כשינויים שלא נשמרו
 * (`localChangesSettle`), ולכן גם הם לא נמחקים בלי לשאול.
 *
 * הערה מהתיעוד של Firebase: המחיקה לא "משמידה" את הנתונים ברמת הדיסק.
 * מספיק נגד מי שפותח את האפליקציה אחרי; לא נגד ניתוח פורנזי של המכשיר.
 */

import { clearIndexedDbPersistence, terminate, waitForPendingWrites, type Firestore } from 'firebase/firestore';
import { logger } from '@/utils/logger';
import { clearAllEntries, listEntries } from '@/utils/draftJournal';
import { clearStash, hasStash } from '@/utils/unsavedStash';

const CLEAR_FLAG = 'notes4me.clearLocalData';

/** כמה זמן לחכות שהכתיבות הממתינות יגיעו לשרת לפני שמחליטים שאין חיבור */
export const PENDING_WRITES_WAIT_MS = 5_000;
/** כמה זמן לחכות למחיקה לפני שממשיכים (והדגל משאיר אותה לטעינה הבאה) */
const CLEAR_WAIT_MS = 4_000;

const timeout = (ms: number) => new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms));

/**
 * `true` - אין כתיבות ממתינות (או שכולן הגיעו לשרת בזמן). `false` - נשארו
 * כתיבות שלא הגיעו: בדרך כלל אין חיבור. כתיבה **שנדחתה** נחשבת שהגיעה:
 * הדחייה כבר טופלה (התנגשות בעורך, או עותק בפתק חדש).
 */
export const pendingWritesSettle = async (db: Firestore, waitMs = PENDING_WRITES_WAIT_MS): Promise<boolean> => {
  try {
    return (await Promise.race([waitForPendingWrites(db).then(() => 'done' as const), timeout(waitMs)])) === 'done';
  } catch (error) {
    logger.warn('waitForPendingWrites failed:', error);
    return false;
  }
};

/** כמה זמן לחכות שה-journal יתרוקן אחרי שהכתיבות הגיעו (אישור, או עותק של שמירה שנדחתה) */
export const JOURNAL_WAIT_MS = 4_000;
const JOURNAL_POLL_MS = 200;

const journalEmpties = async (uid: string, waitMs: number): Promise<boolean> => {
  for (let waited = 0; listEntries(uid).length > 0; waited += JOURNAL_POLL_MS) {
    if (waited >= waitMs) return false;
    await new Promise((resolve) => setTimeout(resolve, JOURNAL_POLL_MS));
  }
  return true;
};

/**
 * `true` - בטוח למחוק את הנתונים המקומיים: הכתיבות הגיעו לשרת, ה-journal
 * ריק (כל שמירה אושרה, מוזגה או הועתקה - והעותק הגיע), ואין טקסט שנשמר
 * בצד בגלל חסימת גרסה. אחרת - הקורא שואל את המשתמש.
 */
export const localChangesSettle = async (db: Firestore, uid: string | undefined): Promise<boolean> => {
  if (uid && hasStash(uid)) return false;
  if (!(await pendingWritesSettle(db))) return false;
  if (!uid || listEntries(uid).length === 0) return true;
  if (!(await journalEmpties(uid, JOURNAL_WAIT_MS))) return false;
  // עותק של שמירה שנדחתה הוא כתיבה חדשה: גם הוא צריך להגיע
  return pendingWritesSettle(db);
};

/** מפתחות ב-localStorage / sessionStorage שמתחילים באחת התחיליות */
const removeKeys = (storage: Storage, prefixes: string[]) => {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key && prefixes.some((prefix) => key.startsWith(prefix))) keys.push(key);
  }
  keys.forEach((key) => storage.removeItem(key));
};

/**
 * מטמונים של ה-Service Worker עם תוכן של המשתמש (v1.44.6): תוכן ששותף
 * לאפליקציה ועוד לא נשמר, וקבצים מ-Storage. `pages-cache` ושאר המטמונים
 * הם קבצי האפליקציה עצמה.
 */
const USER_CACHES = ['share-data-cache', 'firebase-storage-cache'];

/**
 * מה שנשמר במכשיר מחוץ ל-Firestore: נמחק יחד איתו. הסינכרוני קודם (לפני
 * ש-Firestore מתחיל), ואז המטמונים. לא זורק: כל חלק בנפרד.
 */
const clearAppLocalData = async (): Promise<void> => {
  clearAllEntries();
  clearStash();
  // v1.44.6: הקטגוריה הפתוחה במסך הבית, ומזהי "פתוח עכשיו" של הלשונית
  try {
    removeKeys(localStorage, ['home.openCategory.']);
  } catch (error) {
    logger.warn('Could not clear app keys from localStorage:', error);
  }
  try {
    if (typeof sessionStorage !== 'undefined') removeKeys(sessionStorage, ['notePresence:']);
  } catch (error) {
    logger.warn('Could not clear app keys from sessionStorage:', error);
  }
  if (typeof caches === 'undefined') return;
  await Promise.all(
    USER_CACHES.map((name) =>
      caches.delete(name).catch((error: unknown) => logger.warn(`Could not delete the ${name}:`, error))
    )
  );
};

export const isClearRequested = (): boolean => {
  try {
    return localStorage.getItem(CLEAR_FLAG) === '1';
  } catch {
    return false;
  }
};

const setClearRequested = (requested: boolean) => {
  try {
    if (requested) localStorage.setItem(CLEAR_FLAG, '1');
    else localStorage.removeItem(CLEAR_FLAG);
  } catch (error) {
    logger.warn('Could not update the clear-local-data flag:', error);
  }
};

let signingOutHere = false;

/**
 * הלשונית הזו מתנתקת ומוחקת: היא תיטען מחדש בעצמה כשהמחיקה תסתיים. לשונית
 * אחרת שרואה את הדגל (ולא את זה) נטענת מחדש מיד (`authStore`).
 */
export const isSigningOutHere = (): boolean => signingOutHere;

/** לפני ההתנתקות עצמה, כדי שלשוניות אחרות יידעו להיטען מחדש */
export const requestLocalDataClear = (): void => {
  signingOutHere = true;
  setClearRequested(true);
};
export const cancelLocalDataClear = (): void => {
  signingOutHere = false;
  setClearRequested(false);
};

/**
 * עוצר את Firestore ומוחק את הנתונים המקומיים. אחרי זה המופע מת: הקורא
 * חייב לטעון את הדף מחדש. לא זורק - כישלון משאיר את הדגל לטעינה הבאה.
 */
export const clearLocalData = async (db: Firestore): Promise<void> => {
  setClearRequested(true);
  await clearAppLocalData();
  try {
    await terminate(db);
    const result = await Promise.race([clearIndexedDbPersistence(db).then(() => 'done' as const), timeout(CLEAR_WAIT_MS)]);
    if (result === 'done') setClearRequested(false);
  } catch (error) {
    logger.warn('Could not clear local data now, will retry on the next load:', error);
  }
};

/**
 * בטעינה, לפני כל שימוש אחר ב-`db` (`config.ts`): מחיקה שלא הסתיימה
 * בהתנתקות הקודמת. מותר רק לפני ש-Firestore מתחיל, וזה המקום.
 *
 * v1.44.5: מחזיר promise, והאפליקציה מוצגת רק אחריו (`main.tsx`), כדי
 * שדבר לא ייקרא מהמכשיר לפני שהמחיקה הסתיימה. מחיקה שנתקעת (לשונית אחרת
 * מחזיקה את מסד הנתונים) משחררת אחרי `CLEAR_WAIT_MS`, והדגל נשאר לטעינה הבאה.
 */
export const clearLocalDataIfRequested = async (db: Firestore): Promise<void> => {
  if (!isClearRequested()) return;
  // מה שב-localStorage נמחק מיד (סינכרוני), עוד לפני ש-Firestore מתחיל
  const appData = clearAppLocalData();
  try {
    const result = await Promise.race([clearIndexedDbPersistence(db).then(() => 'done' as const), timeout(CLEAR_WAIT_MS)]);
    if (result === 'done') setClearRequested(false);
    else logger.warn('Clearing local data on load is taking too long, will retry on the next load');
  } catch (error) {
    logger.warn('Clearing local data on load failed, will retry:', error);
  }
  await Promise.race([appData, timeout(CLEAR_WAIT_MS)]);
};
