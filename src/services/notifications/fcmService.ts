/**
 * רישום המכשיר לקבלת התראות push
 *
 * כל מכשיר של המשתמש מקבל token מ-FCM ונשמר תחת
 * `users/{uid}/fcmTokens/{tokenId}`. הפונקציה המתוזמנת בענן שולפת משם
 * את היעדים כשמגיע מועד תזכורת.
 */

import { deleteToken, getMessaging, getToken, isSupported } from 'firebase/messaging';
import { deleteDoc, doc, serverTimestamp, setDoc } from 'firebase/firestore';
import { db, isPushConfigured, vapidKey } from '@/services/firebase/config';
import { hasNotificationPermission } from './notificationService';
import { logger } from '@/utils/logger';

/**
 * ה-token משמש כמזהה המסמך כדי שרישום חוזר של אותו מכשיר יידרוס את
 * הרשומה הקיימת במקום לייצר כפילויות. הוא מקודד כי מזהה מסמך ב-Firestore
 * לא יכול להכיל '/', ו-token מבוסס base64 עלול להכיל אותו.
 */
const toTokenDocId = (token: string): string => encodeURIComponent(token);

const tokenDocRef = (userId: string, token: string) =>
  doc(db, 'users', userId, 'fcmTokens', toTokenDocId(token));

/**
 * שליפת ה-token של המכשיר הנוכחי.
 * מחזיר `null` כשההתראות לא נתמכות, לא מורשות או לא מוגדרות.
 */
const getDeviceToken = async (): Promise<string | null> => {
  if (!isPushConfigured) {
    logger.warn('Push notifications are not configured - VITE_FIREBASE_VAPID_KEY is missing');
    return null;
  }

  if (!hasNotificationPermission()) return null;
  if (!(await isSupported())) {
    logger.debug('Firebase Messaging is not supported in this browser');
    return null;
  }

  // ביטול שלא הגיע ל-FCM בהתנתקות הקודמת: לפני כל רישום. אחרת הרישום
  // הישן (עם המסמך של המשתמש הקודם בשרת) היה ממשיך לשמש
  await finishPendingPushUnregister();

  try {
    // ה-SW נרשם על ידי vite-plugin-pwa. מוסרים אותו במפורש כדי ש-FCM
    // ישתמש בו במקום לחפש `firebase-messaging-sw.js` שלא קיים כאן.
    const registration = await navigator.serviceWorker.ready;

    const token = await getToken(getMessaging(), {
      vapidKey,
      serviceWorkerRegistration: registration,
    });

    return token || null;
  } catch (error) {
    logger.error('Error retrieving FCM token:', error);
    return null;
  }
};

/**
 * רישום המכשיר הנוכחי לקבלת התראות עבור המשתמש.
 * בטוח לקריאה חוזרת - אותו מכשיר תמיד נכתב לאותו מסמך.
 */
export const registerDeviceForPush = async (userId: string): Promise<boolean> => {
  const token = await getDeviceToken();
  if (!token) return false;

  try {
    await setDoc(
      tokenDocRef(userId, token),
      {
        token,
        userAgent: navigator.userAgent,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );

    logger.debug('Device registered for push notifications');
    return true;
  } catch (error) {
    logger.error('Error saving FCM token:', error);
    return false;
  }
};

/** ביטול שלא הגיע ל-FCM (בלי חיבור): נשאר לטעינה הבאה (v1.44.6) */
const UNREGISTER_PENDING_KEY = 'notes4me.pushUnregisterPending';
/** כמה מחכים לכל שלב בביטול לפני שממשיכים בהתנתקות */
const UNREGISTER_WAIT_MS = 4_000;

const setUnregisterPending = (pending: boolean) => {
  try {
    if (pending) localStorage.setItem(UNREGISTER_PENDING_KEY, '1');
    else localStorage.removeItem(UNREGISTER_PENDING_KEY);
  } catch (error) {
    logger.warn('Could not update the pending push unregister flag:', error);
  }
};

const isUnregisterPending = (): boolean => {
  try {
    return localStorage.getItem(UNREGISTER_PENDING_KEY) === '1';
  } catch {
    return false;
  }
};

/** `true` - הסתיים בזמן. נכשל או לא הסתיים - `false`, בלי לזרוק */
const settlesWithin = async (work: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), timeout]);
  } catch (error) {
    logger.warn('Push unregister step failed:', error);
    return false;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * ביטול רישום המכשיר.
 *
 * נקרא בהתנתקות: בלי זה, מכשיר משותף היה ממשיך לקבל את התזכורות של
 * המשתמש הקודם גם אחרי שמשתמש אחר התחבר בו.
 *
 * v1.44.6:
 * - בלי הרשאה להתראות אין רישום לבטל, ולא קוראים ל-`getToken` (שהיה מבקש
 *   הרשאה באמצע התנתקות).
 * - כל שלב מוגבל בזמן: בלי חיבור מחיקת המסמך לא מגיעה לשרת, וההמתנה
 *   הייתה תוקעת את ההתנתקות.
 * - מה שקובע הוא `deleteToken`: אחריו FCM לא מגיע למכשיר, גם אם המסמך
 *   נשאר בשרת (הפונקציה בענן מוחקת אותו בשליחה הבאה). אם הוא לא הגיע ל-FCM,
 *   הוא נשאר לטעינה הבאה (`finishPendingPushUnregister`).
 */
export const unregisterDeviceForPush = async (userId: string): Promise<void> => {
  if (!isPushConfigured || !hasNotificationPermission()) return;

  try {
    if (!(await isSupported())) return;

    const messaging = getMessaging();
    let token: string | null = null;
    // קוראים את ה-token לפני המחיקה מ-FCM, כדי לדעת איזה מסמך למחוק
    await settlesWithin(
      navigator.serviceWorker.ready
        .then((registration) => getToken(messaging, { vapidKey, serviceWorkerRegistration: registration }))
        .then((value) => {
          token = value || null;
        }),
      UNREGISTER_WAIT_MS
    );

    // עד ש-FCM מאשר: אם הדף ייסגר באמצע, הטעינה הבאה תשלים
    setUnregisterPending(true);
    if (token) {
      if (!(await settlesWithin(deleteDoc(tokenDocRef(userId, token)), UNREGISTER_WAIT_MS))) {
        logger.warn('The FCM token document was not deleted on the server in time');
      }
    }
    if (await settlesWithin(deleteToken(messaging), UNREGISTER_WAIT_MS)) setUnregisterPending(false);
  } catch (error) {
    // כישלון כאן לא צריך לחסום התנתקות
    logger.warn('Error unregistering device for push:', error);
  }
};

/**
 * ביטול רישום שלא הגיע ל-FCM בהתנתקות הקודמת (v1.44.6). בטעינה, ולפני כל
 * רישום חדש. בלי חיבור - נשאר לפעם הבאה.
 *
 * ריצה אחת בכל רגע: הטעינה ורישום חדש מחכים לאותה ריצה. אחרת `deleteToken`
 * של הטעינה, אם הוא מסתיים אחרי ה-`getToken` של הרישום, היה מוחק את
 * ה-token החדש. רק הריצה הזו מנקה את הדגל.
 */
let pendingUnregisterRun: Promise<void> | null = null;

export const finishPendingPushUnregister = (): Promise<void> => {
  if (pendingUnregisterRun) return pendingUnregisterRun;
  if (!isUnregisterPending()) return Promise.resolve();
  pendingUnregisterRun = runPendingPushUnregister().finally(() => {
    pendingUnregisterRun = null;
  });
  return pendingUnregisterRun;
};

const runPendingPushUnregister = async (): Promise<void> => {
  try {
    if (!isPushConfigured || !(await isSupported())) {
      setUnregisterPending(false);
      return;
    }
    await deleteToken(getMessaging());
    setUnregisterPending(false);
  } catch (error) {
    logger.warn('Pending push unregister failed, will retry:', error);
  }
};
