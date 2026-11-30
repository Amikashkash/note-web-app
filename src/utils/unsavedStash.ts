/**
 * טקסט שלא נשמר כי הגרסה נחסמה (`minClientVersion`, D4a), שמור במכשיר עד
 * שהגרסה החדשה מציגה אותו (`RecoveredText`). לא נכתב לפתק אוטומטית: הוא
 * בפורמט של הגרסה הישנה.
 *
 * מאז v1.36.0:
 * - נשמר כאן כבר כשהטקסט נעצר (`holdUnsaved`), לא רק בלחיצה על "רענן" -
 *   כך הוא לא נעלם גם אם סוגרים את האפליקציה בלי לרענן.
 * - נמחק בהתנתקות שמוחקת את הנתונים המקומיים (`localData.ts`), ונספר
 *   כשינוי שלא נשמר לפני ההתנתקות - כדי שלא יימחק בלי לשאול.
 *
 * מאז v1.44.5 שמור לכל משתמש בנפרד: משתמש אחר באותו דפדפן לא רואה אותו
 * ולא נעצר בגללו בהתנתקות.
 */

import type { UnsavedText } from '@/store/appVersionStore';
import { logger } from './logger';

/** v1.44.5: לכל משתמש מפתח משלו. לפני כן מפתח אחד לכל הדפדפן (`LEGACY_KEY`) */
const PREFIX = 'notes4me.unsavedBeforeUpdate.';
const LEGACY_KEY = 'notes4me.unsavedBeforeUpdate';
const keyFor = (uid: string) => `${PREFIX}${uid}`;

const parse = (raw: string | null): UnsavedText[] => {
  const parsed: unknown = JSON.parse(raw ?? '[]');
  return Array.isArray(parsed) ? (parsed as UnsavedText[]) : [];
};

/**
 * טקסט מגרסה קודמת, בלי משתמש: עובר פעם אחת למשתמש הראשון שקורא אותו.
 * נשאר רק אם הגרסה נחסמה והאפליקציה לא נפתחה מאז, ונמחק בכל התנתקות
 * שמוחקת את הנתונים המקומיים. לזרוק אותו היה מאבד טקסט של המשתמש.
 */
const adoptLegacy = (uid: string) => {
  const legacy = localStorage.getItem(LEGACY_KEY);
  if (legacy === null) return;
  localStorage.removeItem(LEGACY_KEY);
  write(uid, mergeByNote(parse(localStorage.getItem(keyFor(uid))), parse(legacy)));
};

const mergeByNote = (current: UnsavedText[], added: UnsavedText[]): UnsavedText[] => {
  const byNote = new Map(current.map((entry) => [entry.noteId, entry]));
  added.forEach((entry) => byNote.set(entry.noteId, entry));
  return [...byNote.values()];
};

const write = (uid: string, entries: UnsavedText[]) => {
  try {
    localStorage.setItem(keyFor(uid), JSON.stringify(entries));
  } catch (error) {
    logger.warn('Could not stash unsaved text:', error);
  }
};

export const readStash = (uid: string): UnsavedText[] => {
  try {
    adoptLegacy(uid);
    return parse(localStorage.getItem(keyFor(uid)));
  } catch (error) {
    logger.warn('Could not read stashed unsaved text:', error);
    return [];
  }
};

/** מוסיף או מחליף, לפי פתק: הטקסט האחרון של כל פתק */
export const stashUnsaved = (uid: string, entries: UnsavedText[]): void => {
  if (entries.length === 0) return;
  write(uid, mergeByNote(readStash(uid), entries));
};

export const hasStash = (uid: string): boolean => readStash(uid).length > 0;

/** בלי `uid`: של כל המשתמשים, כולל הישן (התנתקות שמוחקת את הנתונים המקומיים) */
export const clearStash = (uid?: string): void => {
  try {
    if (uid) {
      localStorage.removeItem(keyFor(uid));
      return;
    }
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key === LEGACY_KEY || key?.startsWith(PREFIX)) keys.push(key);
    }
    keys.forEach((key) => localStorage.removeItem(key));
  } catch {
    // אין גישה ל-storage: אין מה למחוק
  }
};
