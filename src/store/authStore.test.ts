/**
 * הכניסה לאפליקציה לא נתקעת על "טוען..." (v1.44.3).
 *
 * עם `persistentLocalCache`, ה-promise של כתיבה מתממש רק כשהשרת מאשר אותה.
 * ברשת חלשה, המתנה לכתיבה (רשומת החיפוש, מסמך משתמש חדש) השאירה את
 * `isLoading` על true לתמיד. וגם קריאת מסמך המשתמש יכולה להתעכב הרבה לפני
 * שהיא נופלת ל-cache.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User as FirebaseUser } from 'firebase/auth';
import { DEFAULT_USER_SETTINGS } from '@/utils/defaults';

type Snapshot = { exists: () => boolean; data: () => unknown };

const mocks = vi.hoisted(() => ({
  firestore: {
    doc: vi.fn((_db: unknown, ...path: string[]) => ({ path: path.join('/') })),
    getDoc: vi.fn(),
    getDocFromCache: vi.fn(),
    setDoc: vi.fn(),
    updateDoc: vi.fn(),
    serverTimestamp: vi.fn(() => 'SERVER_TIME'),
  },
  upsertUserLookup: vi.fn(),
  authCallback: { current: null as null | ((user: unknown) => Promise<void>) },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('firebase/firestore', () => mocks.firestore);
vi.mock('@/services/firebase/config', () => ({ db: {} }));
vi.mock('@/services/firebase/auth', () => ({
  onAuthChange: (callback: (user: unknown) => Promise<void>) => {
    mocks.authCallback.current = callback;
    return () => undefined;
  },
}));
vi.mock('@/services/api/users', () => ({ upsertUserLookup: mocks.upsertUserLookup }));
vi.mock('@/services/firebase/localData', () => ({ isClearRequested: () => false, isSigningOutHere: () => false }));
vi.mock('@/utils/logger', () => ({ logger: mocks.logger }));

const firebaseUser = {
  uid: 'u1',
  email: 'tester@example.com',
  displayName: 'בודק',
  photoURL: null,
} as unknown as FirebaseUser;

const stored = { uid: 'u1', email: 'tester@example.com', displayName: 'בודק', photoURL: null, settings: { ...DEFAULT_USER_SETTINGS, theme: 'dark' } };

const snapshot = (data: unknown): Snapshot => ({ exists: () => data !== null, data: () => data });
const never = <T>() => new Promise<T>(() => undefined);

/** promise שנפתר מבחוץ: שרת שעונה מאוחר */
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** מודול טרי לכל בדיקה: `initialize` רץ פעם אחת למודול */
const signIn = async () => {
  vi.resetModules();
  const { useAuthStore, USER_READ_TIMEOUT_MS } = await import('./authStore');
  useAuthStore.getState().initialize();
  const done = mocks.authCallback.current!(firebaseUser);
  return { useAuthStore, USER_READ_TIMEOUT_MS, done };
};

/** מריץ את התור של ה-microtasks (ה-promise-ים שכבר נפתרו) */
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.firestore.getDocFromCache.mockRejectedValue(new Error('not in cache'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('signing in never waits for a write to reach the server', () => {
  it('an existing user: loading ends while the lookup write is still pending', async () => {
    mocks.firestore.getDoc.mockResolvedValue(snapshot(stored));
    mocks.upsertUserLookup.mockReturnValue(never());

    const { useAuthStore } = await signIn();
    await settle();

    expect(useAuthStore.getState().isLoading).toBe(false);
    expect(useAuthStore.getState().user).toEqual(stored);
    expect(mocks.upsertUserLookup).toHaveBeenCalledWith('u1', 'tester@example.com', 'בודק');
  });

  it('a new user: the user comes from local data at once, while the document and lookup writes are pending', async () => {
    mocks.firestore.getDoc.mockResolvedValue(snapshot(null));
    mocks.firestore.setDoc.mockReturnValue(never());
    mocks.upsertUserLookup.mockReturnValue(never());

    const { useAuthStore } = await signIn();
    await settle();

    expect(useAuthStore.getState().isLoading).toBe(false);
    expect(useAuthStore.getState().user).toMatchObject({ uid: 'u1', settings: DEFAULT_USER_SETTINGS });
    expect(mocks.firestore.setDoc).toHaveBeenCalledTimes(1);
    expect(mocks.firestore.setDoc.mock.calls[0][1]).toMatchObject({ uid: 'u1', createdAt: 'SERVER_TIME' });
    expect(mocks.upsertUserLookup).toHaveBeenCalledTimes(1);
  });

  it('a failed write is logged and does not affect sign-in', async () => {
    mocks.firestore.getDoc.mockResolvedValue(snapshot(null));
    mocks.firestore.setDoc.mockRejectedValue(new Error('permission-denied'));
    mocks.upsertUserLookup.mockRejectedValue(new Error('offline'));

    const { useAuthStore } = await signIn();
    await settle();

    expect(useAuthStore.getState()).toMatchObject({ isLoading: false, error: null });
    expect(mocks.logger.error).toHaveBeenCalledTimes(2);
  });
});

// v1.44.6: קריאה שנכשלה (offline בלי cache, שגיאה זמנית) השאירה מחובר בלי
// `user`. מסכים שבודקים את `user` (שיתוף נכנס) ומסכים שבודקים את
// ההתחברות (login) הפנו זה לזה בלי סוף, וה-hooks שנשענים על `user` נכבו
describe('a failed read of the user document', () => {
  it('the cached document, as after a slow read', async () => {
    mocks.firestore.getDoc.mockRejectedValue(Object.assign(new Error('client is offline'), { code: 'unavailable' }));
    mocks.firestore.getDocFromCache.mockResolvedValue(snapshot(stored));

    const { useAuthStore } = await signIn();
    await settle();

    expect(useAuthStore.getState()).toMatchObject({ isLoading: false, user: stored });
  });

  it('no cache: the user from the sign-in, with the default settings, and no document written', async () => {
    mocks.firestore.getDoc.mockRejectedValue(Object.assign(new Error('client is offline'), { code: 'unavailable' }));

    const { useAuthStore } = await signIn();
    await settle();

    const state = useAuthStore.getState();
    expect(state.isLoading).toBe(false);
    expect(state.firebaseUser).not.toBeNull();
    expect(state.user).toMatchObject({ uid: 'u1', settings: DEFAULT_USER_SETTINGS });
    expect(mocks.firestore.setDoc).not.toHaveBeenCalled();
  });
});

describe('a slow read of the user document', () => {
  it('loading continues while under the timeout', async () => {
    mocks.firestore.getDoc.mockReturnValue(never());
    const { useAuthStore, USER_READ_TIMEOUT_MS } = await signIn();
    await vi.advanceTimersByTimeAsync(USER_READ_TIMEOUT_MS - 100);
    expect(useAuthStore.getState().isLoading).toBe(true);
  });

  it('after the timeout: the cached document', async () => {
    mocks.firestore.getDoc.mockReturnValue(never());
    mocks.firestore.getDocFromCache.mockResolvedValue(snapshot(stored));

    const { useAuthStore, USER_READ_TIMEOUT_MS } = await signIn();
    await vi.advanceTimersByTimeAsync(USER_READ_TIMEOUT_MS);

    expect(useAuthStore.getState()).toMatchObject({ isLoading: false, user: stored, error: null });
  });

  it('no cache: a user from the sign-in and the default settings, no document written; the server answer replaces it', async () => {
    const server = deferred<Snapshot>();
    mocks.firestore.getDoc.mockReturnValue(server.promise);
    mocks.upsertUserLookup.mockResolvedValue(undefined);

    const { useAuthStore, USER_READ_TIMEOUT_MS } = await signIn();
    await vi.advanceTimersByTimeAsync(USER_READ_TIMEOUT_MS);

    expect(useAuthStore.getState().isLoading).toBe(false);
    expect(useAuthStore.getState().user).toEqual({
      uid: 'u1',
      email: 'tester@example.com',
      displayName: 'בודק',
      photoURL: null,
      settings: DEFAULT_USER_SETTINGS,
    });
    expect(mocks.firestore.setDoc).not.toHaveBeenCalled();

    server.resolve(snapshot(stored));
    await settle();
    expect(useAuthStore.getState().user).toEqual(stored);
    expect(mocks.firestore.setDoc).not.toHaveBeenCalled();
  });

  it('a late answer is ignored if the user signed out in the meantime', async () => {
    const server = deferred<Snapshot>();
    mocks.firestore.getDoc.mockReturnValue(server.promise);

    const { useAuthStore, USER_READ_TIMEOUT_MS } = await signIn();
    await vi.advanceTimersByTimeAsync(USER_READ_TIMEOUT_MS);
    await mocks.authCallback.current!(null);

    server.resolve(snapshot(stored));
    await settle();
    expect(useAuthStore.getState().user).toBeNull();
  });
});

describe('changing a setting (v1.44.3)', () => {
  /** signed in on the no-cache fallback; the server answer is held back */
  const onFallback = async () => {
    const server = deferred<Snapshot>();
    mocks.firestore.getDoc.mockReturnValue(server.promise);
    mocks.upsertUserLookup.mockResolvedValue(undefined);
    const session = await signIn();
    await vi.advanceTimersByTimeAsync(session.USER_READ_TIMEOUT_MS);
    expect(session.useAuthStore.getState().user?.settings).toEqual(DEFAULT_USER_SETTINGS);
    return { ...session, server };
  };

  it('during the no-cache fallback, only the changed key is sent, not the other default settings', async () => {
    mocks.firestore.updateDoc.mockResolvedValue(undefined);
    const { useAuthStore } = await onFallback();

    await useAuthStore.getState().updateSettings({ language: 'en' });

    expect(mocks.firestore.updateDoc).toHaveBeenCalledTimes(1);
    expect(mocks.firestore.updateDoc.mock.calls[0][1]).toEqual({ 'settings.language': 'en' });
  });

  it('a nested object is written key by key, so its other keys are not wiped', async () => {
    mocks.firestore.getDoc.mockResolvedValue(snapshot(stored));
    mocks.upsertUserLookup.mockResolvedValue(undefined);
    mocks.firestore.updateDoc.mockResolvedValue(undefined);
    const { useAuthStore } = await signIn();
    await settle();

    await useAuthStore.getState().updateSettings({ reminders: { sound: false } } as never);

    expect(mocks.firestore.updateDoc.mock.calls[0][1]).toEqual({ 'settings.reminders.sound': false });
  });

  it('a setting changed before the late server answer survives it', async () => {
    mocks.firestore.updateDoc.mockReturnValue(never());
    const { useAuthStore, server } = await onFallback();

    await useAuthStore.getState().updateSettings({ language: 'en' });
    server.resolve(snapshot(stored));
    await settle();

    // the server's other settings, with the local change on top
    expect(useAuthStore.getState().user?.settings).toEqual({ ...stored.settings, language: 'en' });
  });

  it('returns while the write is still pending, with the state already updated', async () => {
    mocks.firestore.getDoc.mockResolvedValue(snapshot(stored));
    mocks.upsertUserLookup.mockResolvedValue(undefined);
    mocks.firestore.updateDoc.mockReturnValue(never());
    const { useAuthStore } = await signIn();
    await settle();

    let returned = false;
    void useAuthStore.getState().updateSettings({ theme: 'light' }).then(() => {
      returned = true;
    });
    await settle();

    expect(returned).toBe(true);
    expect(useAuthStore.getState().user?.settings.theme).toBe('light');
  });

  it('a rejected write is logged and shown through the error state, without throwing', async () => {
    mocks.firestore.getDoc.mockResolvedValue(snapshot(stored));
    mocks.upsertUserLookup.mockResolvedValue(undefined);
    mocks.firestore.updateDoc.mockRejectedValue(new Error('permission-denied'));
    const { useAuthStore } = await signIn();
    await settle();

    await expect(useAuthStore.getState().updateSettings({ theme: 'light' })).resolves.toBeUndefined();
    await settle();

    expect(mocks.logger.error).toHaveBeenCalled();
    expect(useAuthStore.getState().error).not.toBeNull();
  });
});
