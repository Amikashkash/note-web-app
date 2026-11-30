/**
 * ביטול רישום המכשיר להתראות בהתנתקות (v1.44.6).
 *
 * - בלי הרשאה להתראות אין מה לבטל, ולא מבקשים הרשאה באמצע התנתקות.
 * - בלי חיבור: ההתנתקות לא נתקעת על כתיבה שלא מגיעה לשרת.
 * - אם FCM לא קיבל את הביטול, הוא נשאר לטעינה הבאה, ונשלח לפני כל רישום
 *   חדש. אחרת מכשיר משותף היה ממשיך לקבל את התזכורות של מי שיצא.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  messaging: {
    deleteToken: vi.fn(),
    getMessaging: vi.fn(() => ({})),
    getToken: vi.fn(),
    isSupported: vi.fn(),
  },
  firestore: {
    deleteDoc: vi.fn(),
    doc: vi.fn((_db: unknown, ...path: string[]) => ({ path: path.join('/') })),
    serverTimestamp: vi.fn(() => 'SERVER_TIME'),
    setDoc: vi.fn(),
  },
  permission: { granted: true },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('firebase/messaging', () => mocks.messaging);
vi.mock('firebase/firestore', () => mocks.firestore);
vi.mock('@/services/firebase/config', () => ({ db: {}, isPushConfigured: true, vapidKey: 'test-vapid' }));
vi.mock('./notificationService', () => ({ hasNotificationPermission: () => mocks.permission.granted }));
vi.mock('@/utils/logger', () => ({ logger: mocks.logger }));

import * as fcm from './fcmService';

const PENDING_KEY = 'notes4me.pushUnregisterPending';
const never = () => new Promise<never>(() => undefined);
let store: Map<string, string>;

/** חדש בגרסה הזו: דרך המודול, כדי שהבדיקה תיכשל על הקוד הישן ולא תיפול בייבוא */
const finishPending = () => (fcm as Record<string, unknown>).finishPendingPushUnregister as () => Promise<void>;

beforeEach(() => {
  vi.useFakeTimers();
  store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({}) }, userAgent: 'test' });
  mocks.permission.granted = true;
  mocks.messaging.isSupported.mockResolvedValue(true);
  mocks.messaging.getToken.mockResolvedValue('device-token');
  mocks.messaging.deleteToken.mockResolvedValue(true);
  mocks.firestore.deleteDoc.mockResolvedValue(undefined);
  mocks.firestore.setDoc.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('unregistering the device on sign-out', () => {
  it('online: the token document is deleted, FCM is told, and nothing is left for later', async () => {
    await fcm.unregisterDeviceForPush('u1');

    expect(mocks.firestore.deleteDoc).toHaveBeenCalledWith({ path: 'users/u1/fcmTokens/device-token' });
    expect(mocks.messaging.deleteToken).toHaveBeenCalledTimes(1);
    expect(store.has(PENDING_KEY)).toBe(false);
  });

  it('no notification permission: nothing to remove, and no permission prompt', async () => {
    mocks.permission.granted = false;

    await fcm.unregisterDeviceForPush('u1');

    expect(mocks.messaging.getToken).not.toHaveBeenCalled();
    expect(mocks.firestore.deleteDoc).not.toHaveBeenCalled();
  });

  it('offline: neither the server nor FCM answers, and sign-out goes on after a few seconds', async () => {
    mocks.firestore.deleteDoc.mockReturnValue(never());
    mocks.messaging.deleteToken.mockReturnValue(never());

    let done = false;
    void fcm.unregisterDeviceForPush('u1').then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(done).toBe(true);
    expect(store.get(PENDING_KEY)).toBe('1');
  });

  it('FCM was not told: the next load tells it, and then nothing is left', async () => {
    mocks.messaging.deleteToken.mockRejectedValueOnce(new Error('offline'));
    await fcm.unregisterDeviceForPush('u1');
    expect(store.get(PENDING_KEY)).toBe('1');

    await finishPending()();

    expect(mocks.messaging.deleteToken).toHaveBeenCalledTimes(2);
    expect(store.has(PENDING_KEY)).toBe(false);
  });

  it('the next load still offline: kept for the load after', async () => {
    store.set(PENDING_KEY, '1');
    mocks.messaging.deleteToken.mockRejectedValue(new Error('offline'));

    await finishPending()();

    expect(store.get(PENDING_KEY)).toBe('1');
  });

  it('registering on the next sign-in tells FCM first, so the old registration is not reused', async () => {
    store.set(PENDING_KEY, '1');

    await fcm.registerDeviceForPush('u2');

    const deleted = mocks.messaging.deleteToken.mock.invocationCallOrder[0];
    const fetched = mocks.messaging.getToken.mock.invocationCallOrder[0];
    expect(deleted).toBeLessThan(fetched);
    expect(store.has(PENDING_KEY)).toBe(false);
  });

  it('the load and a new registration at once: FCM is told once, and the new token is fetched only after that', async () => {
    store.set(PENDING_KEY, '1');
    let tellFcm: (value: boolean) => void = () => undefined;
    mocks.messaging.deleteToken.mockReturnValueOnce(new Promise<boolean>((resolve) => (tellFcm = resolve)));

    const onLoad = finishPending()();
    const registering = fcm.registerDeviceForPush('u2');
    await vi.advanceTimersByTimeAsync(0);
    // FCM has not answered yet: no new token, or a late answer would delete it
    expect(mocks.messaging.getToken).not.toHaveBeenCalled();

    tellFcm(true);
    await Promise.all([onLoad, registering]);

    expect(mocks.messaging.deleteToken).toHaveBeenCalledTimes(1);
    expect(mocks.messaging.getToken).toHaveBeenCalledTimes(1);
    expect(store.has(PENDING_KEY)).toBe(false);
  });

  it('after a run that failed, the next call tries again', async () => {
    store.set(PENDING_KEY, '1');
    mocks.messaging.deleteToken.mockRejectedValueOnce(new Error('offline'));

    await finishPending()();
    await finishPending()();

    expect(mocks.messaging.deleteToken).toHaveBeenCalledTimes(2);
    expect(store.has(PENDING_KEY)).toBe(false);
  });
});
