/**
 * הטקסט שנשמר בצד כשהגרסה נחסמה שייך למשתמש שכתב אותו (v1.44.5).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearStash, hasStash, readStash, stashUnsaved } from './unsavedStash';

vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

let store: Map<string, string>;
const text = (noteId: string, content = 'חלב, ביצים ולחם מחר בבוקר') => ({ noteId, title: 'קניות לשבת', content });

beforeEach(() => {
  store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  });
});

describe('unsaved text kept aside, per user', () => {
  it('another user on the same browser does not see it, and is not held by it', () => {
    stashUnsaved('u1', [text('n1')]);

    expect(readStash('u2')).toEqual([]);
    expect(hasStash('u2')).toBe(false);
    expect(readStash('u1')).toEqual([text('n1')]);
    expect(hasStash('u1')).toBe(true);
  });

  it('dismissing it for one user leaves the other user’s text', () => {
    stashUnsaved('u1', [text('n1')]);
    stashUnsaved('u2', [text('n2', 'משהו אחר')]);

    clearStash('u1');

    expect(readStash('u1')).toEqual([]);
    expect(readStash('u2')).toEqual([text('n2', 'משהו אחר')]);
  });

  it('clearing the device (sign-out) removes every user’s text', () => {
    stashUnsaved('u1', [text('n1')]);
    stashUnsaved('u2', [text('n2')]);

    clearStash();

    expect(readStash('u1')).toEqual([]);
    expect(readStash('u2')).toEqual([]);
    expect(store.size).toBe(0);
  });

  it('text kept by an older version (without a user) is given to the first user who reads it, once', () => {
    store.set('notes4me.unsavedBeforeUpdate', JSON.stringify([text('n1')]));

    expect(readStash('u1')).toEqual([text('n1')]);
    expect(readStash('u2')).toEqual([]);
    expect(readStash('u1')).toEqual([text('n1')]);
  });

  it('the older text is still removed by the sign-out clear', () => {
    store.set('notes4me.unsavedBeforeUpdate', JSON.stringify([text('n1')]));
    clearStash();
    expect(store.size).toBe(0);
  });
});
