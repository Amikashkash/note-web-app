/**
 * פתק פתוח שכבר לא זמין (v1.44.6): השיתוף הוסר, או שהפתק נמחק, בזמן
 * שהעורך פתוח. העורך לא ממשיך לשמור לתוך הריק: הוא נעצר, אומר למה, ומציג
 * להעתקה את מה שהמשתמש כתב ולא נשמר.
 */

import { describe, expect, it } from 'vitest';
import * as noteSync from './noteSync';
import { saveStatus, type SaveStatusInput } from './saveStatus';

const { editDraft, initialSync, isNoteGone, markSent, unsavedWhenGone } = noteSync;

const base = initialSync({
  title: 'תורים ובדיקות',
  content: 'רופאת שיניים ביום שלישי בעשר',
  revision: 3,
  saveId: 'srv-3',
  templateType: 'plain',
  pending: false,
});

const status = (overrides: Partial<SaveStatusInput>) =>
  saveStatus({
    unconfirmed: false,
    conflict: false,
    writesBlocked: false,
    failed: false,
    offline: false,
    slow: false,
    notOnDevice: false,
    ...overrides,
  });

describe('an open note that is no longer available', () => {
  it('the listener error that means "gone": the share was removed, or the note was deleted', () => {
    expect(isNoteGone('permission-denied')).toBe(true);
    expect(isNoteGone('not-found')).toBe(true);
    expect(isNoteGone('unavailable')).toBe(false);
    expect(isNoteGone(undefined)).toBe(false);
  });

  it('nothing typed since the last save: nothing to keep', () => {
    expect(unsavedWhenGone(base, false)).toBeNull();
  });

  it('typed and not saved yet: the text is kept for copying', () => {
    const typed = editDraft(base, { content: 'רופאת שיניים ביום שלישי בעשר, ולהביא את הטופס' });
    expect(unsavedWhenGone(typed, true)).toEqual({
      title: 'תורים ובדיקות',
      content: 'רופאת שיניים ביום שלישי בעשר, ולהביא את הטופס',
    });
  });

  it('sent but not confirmed (the server refused it): kept too', () => {
    const typed = editDraft(base, { title: 'תורים ובדיקות לחודש הבא' });
    const { state } = markSent(typed);
    expect(unsavedWhenGone(state, false)).toEqual({ title: 'תורים ובדיקות לחודש הבא', content: base.draft.content });
  });

  it('the status line says it, ahead of everything else', () => {
    expect(status({ gone: true })).toMatchObject({ kind: 'unsaved', label: 'לא זמין' });
    expect(status({ gone: true, unconfirmed: true, offline: true })).toMatchObject({ label: 'לא זמין' });
    expect(status({ gone: true }).detail).toContain('השיתוף הוסר או שהפתק נמחק');
  });
});
