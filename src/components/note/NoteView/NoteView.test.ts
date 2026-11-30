/**
 * עורך הפתק שייך לפתק אחד (v1.44.5).
 *
 * כשפתק אחר נפתח באותו מקום (למשל קישור לפתק מתוך פתק), העורך הקודם חייב
 * להתפרק: הפירוק שומר מיד את מה שממתין (`useDebouncedPatch`), לפתק שבו
 * נכתב. בלי `key` אותו עורך המשיך עם הפתק החדש, והשמירה הממתינה יכלה
 * להיכתב לפתק החדש או להיעלם.
 *
 * אין כאן DOM (הבדיקות רצות ב-node): בודקים את האלמנט שהרכיב מחזיר.
 */

import { describe, expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement } from 'react';
import type { Note } from '@/types/note';

vi.mock('@/services/firebase/config', () => ({ db: {}, auth: {}, functions: {}, storage: {} }));

const { NoteView } = await import('./NoteView');

const note = (id: string) =>
  ({
    id,
    userId: 'u1',
    title: 'רשימת קניות לשבת',
    content: 'חלב, ביצים ולחם',
    templateType: 'plain',
    sharedWith: [],
  }) as unknown as Note;

const render = (id: string) => NoteView({ note: note(id), onClose: () => undefined, onTogglePin: () => undefined });

describe('NoteView', () => {
  it('renders the editor keyed by the note id, so another note gets a new editor', () => {
    const a = render('note-a') as ReactElement;
    const b = render('note-b') as ReactElement;

    expect(isValidElement(a)).toBe(true);
    expect(a.key).toBe('note-a');
    expect(b.key).toBe('note-b');
    expect(a.type).toBe(b.type);
    expect((a.props as { note: Note }).note.id).toBe('note-a');
  });
});
