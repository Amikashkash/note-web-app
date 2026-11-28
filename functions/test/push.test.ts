/**
 * push ו-batch-ים בגבולות של FCM ו-Firestore (v1.44.4).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BatchResponse } from 'firebase-admin/messaging';

const mocks = vi.hoisted(() => ({
  sendEachForMulticast: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({ sendEachForMulticast: mocks.sendEachForMulticast }),
}));
vi.mock('firebase-functions', () => ({ logger: mocks.logger }));

import { createAdminNotifier } from '../src/oauth/accessPush';
import { OAuthStore } from '../src/oauth/store';
import type { OAuthStore as Store } from '../src/oauth/store';

type Answer = { success: boolean; error?: { code: string } };

const ok: Answer = { success: true };
const failed = (code: string): Answer => ({ success: false, error: { code } });

/** תשובת FCM: `answer(i)` לכל token בקריאה */
const respond = (answer: (token: string) => Answer) =>
  mocks.sendEachForMulticast.mockImplementation(async ({ tokens }: { tokens: string[] }): Promise<BatchResponse> => {
    const responses = tokens.map(answer);
    return {
      responses,
      successCount: responses.filter((r) => r.success).length,
      failureCount: responses.filter((r) => !r.success).length,
    } as BatchResponse;
  });

const devices = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    token: `tok-${i}`,
    path: `users/admin/fcmTokens/tok-${i}`,
  }));

const fakeStore = (tokens: { token: string; path: string }[]) => {
  const deleted: string[] = [];
  const store = {
    getPushTokens: async () => tokens,
    deletePushToken: async (path: string) => {
      deleted.push(path);
    },
  } as unknown as Store;
  return { store, deleted };
};

const notice = {
  adminUids: ['admin'],
  name: 'בודק',
  email: 'tester@example.com',
} as never;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('dead FCM tokens (admin access push)', () => {
  it('invalid-argument on every device deletes no token', async () => {
    respond(() => failed('messaging/invalid-argument'));
    const { store, deleted } = fakeStore(devices(3));

    await createAdminNotifier(store)(notice);

    expect(deleted).toEqual([]);
  });

  it('a token that is not registered is still deleted, and only that one', async () => {
    respond((token) => (token === 'tok-1' ? failed('messaging/registration-token-not-registered') : ok));
    const { store, deleted } = fakeStore(devices(3));

    await createAdminNotifier(store)(notice);

    expect(deleted).toEqual(['users/admin/fcmTokens/tok-1']);
  });

  it('more than 500 devices are sent in calls of at most 500, and a dead token past 500 is the right one', async () => {
    respond((token) => (token === 'tok-750' ? failed('messaging/invalid-registration-token') : ok));
    const { store, deleted } = fakeStore(devices(1200));

    await createAdminNotifier(store)(notice);

    const sizes = mocks.sendEachForMulticast.mock.calls.map(
      ([message]) => (message as { tokens: string[] }).tokens.length
    );
    expect(sizes).toEqual([500, 500, 200]);
    expect(deleted).toEqual(['users/admin/fcmTokens/tok-750']);
  });
});

describe('sendToTokens (reminders)', () => {
  it('splits into calls of at most 500 and reports only really dead tokens', async () => {
    const { sendToTokens } = await import('../src/push');
    const targets = devices(1001);
    const calls: number[] = [];

    const result = await sendToTokens(targets, async (tokens) => {
      calls.push(tokens.length);
      const responses = tokens.map((token) =>
        token === 'tok-1000'
          ? failed('messaging/registration-token-not-registered')
          : token === 'tok-2'
            ? failed('messaging/invalid-argument')
            : ok
      );
      return { responses } as BatchResponse;
    });

    expect(calls).toEqual([500, 500, 1]);
    expect(result.dead).toEqual([targets[1000]]);
    expect(result.failures).toEqual(['messaging/invalid-argument']);
    expect(result.successCount).toBe(999);
  });
});

/** Firestore מדומה שאוכף 500 כתיבות ל-batch, כמו המגבלה המתועדת */
const limitedDb = (docCount: number) => {
  const commits: number[] = [];
  const docs = Array.from({ length: docCount }, (_, i) => ({
    ref: { id: `t${i}` },
  }));
  const db = {
    collection: () => ({
      where: () => ({ get: async () => ({ empty: docs.length === 0, docs }) }),
    }),
    batch: () => {
      let ops = 0;
      return {
        update: () => {
          ops += 1;
        },
        set: () => {
          ops += 1;
        },
        delete: () => {
          ops += 1;
        },
        commit: async () => {
          if (ops > 500) throw new Error(`a batch of ${ops} writes`);
          commits.push(ops);
        },
      };
    },
  };
  return { db, commits };
};

describe('revoking a connection with many tokens', () => {
  it('more than 500 tokens are revoked in batches of at most 500', async () => {
    const { db, commits } = limitedDb(1234);

    await OAuthStore.create(db as never).revokeGrantTokens('grant-1');

    expect(commits).toEqual([500, 500, 234]);
  });
});
