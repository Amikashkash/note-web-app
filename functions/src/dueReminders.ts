/**
 * שליחת התזכורות שהגיע מועדן: claim-then-send (E5 / F-1 בסקירה).
 *
 * קודם כל תזכורת נשלחה, ורק בסוף ההרצה סומנה ב-batch אחד. אם ה-batch
 * נכשל (למשל תזכורת שנמחקה באמצע ההרצה, או חריגה מ-FCM), **כל** התזכורות
 * שנשלחו נשארו `sent:false` ונשלחו שוב בדקה הבאה - בלולאה. בנוסף, מרוץ
 * עם הטריגר: שינוי שעה בזמן ההרצה נדרס ב-`sent:true` והתזכורת החדשה אבדה.
 *
 * עכשיו כל תזכורת עוברת בנפרד:
 * 1. **claim** ב-transaction: רק אם המסמך עדיין קיים, `sent == false`,
 *    ו-`remindAt` זהה למה שנקרא בשאילתה. אז הוא מסומן `sent:true` (או
 *    מתגלגל למועד הבא, בתזכורת חוזרת). מסמך שנמחק או שונה - מדולג.
 * 2. **send** רק אחרי claim מוצלח. כישלון שליחה נרשם ולא מחזיר את
 *    התזכורת לתור: עדיף התראה אחת שאבדה על פני לולאה של כפילויות.
 *
 * שתי הרצות במקביל (retry של Cloud Scheduler, או חפיפה) לא ישלחו פעמיים:
 * רק אחת מהן מצליחה ב-claim.
 *
 * בדיקה מול הפתק, באותו claim: הטריגר (`onNoteWritten`) מוחק תזכורות כשפתק
 * מאורכב, נמחק, או כשמשימה סומנה או הוסרה - אבל שניות אחרי הכתיבה. אם
 * המתזמן רץ בדיוק בפער, תזכורת כזו הייתה נשלחת. לכן ה-claim קורא גם את
 * הפתק: פתק שלא קיים, מאורכב, שאינו רשימת משימות, או משימה שכבר לא קיימת
 * או בוצעה - התזכורת נמחקת ולא נשלחת. עלות: קריאה אחת לכל תזכורת שהגיע מועדה.
 *
 * v1.44.7: הבדיקה היא שהפתק מבקש בדיוק את המועד הזה (`checkAgainstNote`), לא
 * רק שהמשימה קיימת. ופרטי ההתראה נלקחים מהפתק ולא מהמסמך.
 */

import { FieldValue, Timestamp, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import { isRepeatRule, nextOccurrence } from './recurrence';
import type { ReminderPushData } from './reminderPayload';
import { truncate } from './chunks';
import { BODY_PREVIEW_LENGTH, remindersForNote, type ReminderFields } from './reminders';

export interface TokenRef {
  token: string;
  /** נתיב המסמך, לצורך מחיקה כשה-token מת */
  path: string;
}

export interface DueReminderDeps {
  db: Firestore;
  now: Date;
  /** ה-tokens של המשתמש */
  getTokens: (userId: string) => Promise<TokenRef[]>;
  /** שליחה. מחזירה את ה-tokens שהתגלו כמתים */
  send: (tokens: TokenRef[], payload: ReminderPushData) => Promise<TokenRef[]>;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** תקרה להרצה אחת. ההרצה הבאה בעוד דקה תטפל בשארית */
  limit?: number;
}

export interface DueReminderResult {
  claimed: number;
  sent: number;
  skipped: number;
  /** נמחקו כי הפתק או המשימה כבר לא מצדיקים תזכורת */
  stale: number;
  /** לא נשלחו כי המשימה כבר מבקשת מועד אחר, ונכתבו מחדש לפיה (v1.44.7) */
  resynced: number;
  failed: number;
}

export type ReminderCheck =
  /** הפתק מבקש בדיוק את התזכורת הזו: שולחים, עם הפרטים העדכניים */
  | { kind: 'send'; fields: ReminderFields }
  /** המשימה מבקשת עכשיו מועד אחר: לא שולחים, והתזכורת נכתבת מחדש לפיה */
  | { kind: 'resync'; fields: ReminderFields }
  /** הפתק כבר לא מבקש תזכורת למשימה */
  | { kind: 'delete' };

/**
 * האם התזכורת שהגיע מועדה היא עדיין מה שהפתק מבקש (v1.44.7, במקום
 * `isStillWanted`, שבדק רק שהמשימה קיימת ולא בוצעה).
 *
 * השאלה: מה הטריגר היה כותב לפי הפתק כפי שהוא עכשיו, רגע לפני מועד
 * התזכורת. אותה פונקציה בדיוק (`remindersForNote`), ולכן אין כאן כלל שני
 * שיכול להיפרד מהטריגר. אם התשובה היא אותו מועד ואותו כלל חזרה, שולחים.
 * אחרת המשימה השתנתה והטריגר עוד לא הספיק: תאריך או שעה שנמחקו או נדחו,
 * חזרה שהוסרה, או משימה חוזרת שסומנה בוצעה ועברה למועד הבא. אז לא שולחים,
 * וכותבים את מה שהפתק מבקש עכשיו (או מוחקים).
 *
 * הפרטים שבהתראה (כותרת, טקסט, קטגוריה, נמען) נלקחים מהפתק ולא מהמסמך:
 * טקסט שנמחק מהמשימה לא יופיע במסך הנעילה.
 */
export const checkAgainstNote = (
  note: DocumentData | undefined,
  noteId: string,
  reminderId: string,
  remindAt: Timestamp,
  repeat: unknown,
  now: Date
): ReminderCheck => {
  const asked = remindersForNote(noteId, note, remindAt.toMillis() - 1).get(reminderId);
  if (asked && asked.remindAt.isEqual(remindAt) && asked.repeat === (isRepeatRule(repeat) ? repeat : null)) {
    return { kind: 'send', fields: asked };
  }
  const current = remindersForNote(noteId, note, now.getTime()).get(reminderId);
  return current ? { kind: 'resync', fields: current } : { kind: 'delete' };
};

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

export const processDueReminders = async ({
  db,
  now,
  getTokens,
  send,
  log = () => undefined,
  limit = 200,
}: DueReminderDeps): Promise<DueReminderResult> => {
  const due = await db
    .collection('reminders')
    .where('sent', '==', false)
    .where('remindAt', '<=', Timestamp.fromDate(now))
    .limit(limit)
    .get();

  const result: DueReminderResult = { claimed: 0, sent: 0, skipped: 0, stale: 0, resynced: 0, failed: 0 };
  if (due.empty) return result;

  log(`Processing ${due.size} due reminders`);

  const tokensByUser = new Map<string, TokenRef[]>();
  const deadTokens = new Set<string>();

  for (const doc of due.docs) {
    const seenRemindAt = doc.get('remindAt') as Timestamp;

    // 1. claim
    let claimed: ReminderFields | 'stale' | 'resynced' | null;
    try {
      claimed = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(doc.ref);
        const data = fresh.data();
        if (!data || data.sent !== false || !(data.remindAt as Timestamp)?.isEqual(seenRemindAt)) return null;

        const noteId = typeof data.noteId === 'string' ? data.noteId : '';
        const note = noteId ? (await tx.get(db.collection('notes').doc(noteId))).data() : undefined;
        const check = checkAgainstNote(note, noteId, doc.id, data.remindAt as Timestamp, data.repeat, now);
        if (check.kind === 'delete') {
          tx.delete(doc.ref);
          return 'stale' as const;
        }
        if (check.kind === 'resync') {
          tx.set(doc.ref, { ...check.fields, sent: false, sentAt: null, updatedAt: FieldValue.serverTimestamp() });
          return 'resynced' as const;
        }

        // בתזכורת חוזרת "מטופלת" פירושה מתגלגלת למועד הבא ולא נסגרת.
        // החישוב מתאריך הבסיס ולא מהמועד שנורה - אחרת קיצוץ לסוף חודש
        // מצטבר ו"כל 31 בחודש" מתדרדר ל-28.
        const fields = check.fields;
        const rollForward = fields.repeat ? nextOccurrence(fields.baseDate, fields.baseTime, fields.repeat, now) : null;
        const { remindAt: _due, ...details } = fields;

        tx.update(
          doc.ref,
          rollForward
            ? { ...details, remindAt: Timestamp.fromDate(rollForward), sent: false, sentAt: FieldValue.serverTimestamp() }
            : { ...details, sent: true, sentAt: FieldValue.serverTimestamp() }
        );
        return fields;
      });
    } catch (error) {
      result.failed += 1;
      log('Reminder claim failed', { reminderId: doc.id, errorName: (error as Error)?.name });
      continue;
    }

    if (!claimed) {
      // נמחק, כבר נשלח ע"י הרצה אחרת, או שהשעה שונתה בינתיים
      result.skipped += 1;
      continue;
    }
    if (claimed === 'stale') {
      result.stale += 1;
      log('Reminder no longer wanted, deleted', { reminderId: doc.id });
      continue;
    }
    if (claimed === 'resynced') {
      result.resynced += 1;
      log('Reminder no longer matches its task, rewritten from the note', { reminderId: doc.id });
      continue;
    }
    result.claimed += 1;

    // 2. send
    const userId = claimed.userId;
    if (!userId) {
      log('Reminder has no userId', { reminderId: doc.id });
      continue;
    }

    try {
      let tokens = tokensByUser.get(userId);
      if (!tokens) {
        tokens = await getTokens(userId);
        tokensByUser.set(userId, tokens);
      }
      if (tokens.length === 0) {
        log('No registered devices for user', { userId, reminderId: doc.id });
        continue;
      }

      const payload: ReminderPushData = {
        noteId: claimed.noteId,
        itemId: claimed.itemId,
        // מהפתק, ומקוצרים (`remindersForNote`)
        title: truncate(textOf(claimed.itemText) || 'תזכורת', BODY_PREVIEW_LENGTH),
        body: truncate(textOf(claimed.noteTitle), BODY_PREVIEW_LENGTH),
        categoryId: claimed.categoryId,
      };

      // מזהי היעד נרשמים כדי שאפשר יהיה לאמת לאן ההתראה אמורה לנווט
      log('Sending reminder', {
        reminderId: doc.id,
        noteId: payload.noteId,
        categoryId: payload.categoryId,
        deviceCount: tokens.length,
      });

      for (const dead of await send(tokens, payload)) deadTokens.add(dead.path);
      result.sent += 1;
    } catch (error) {
      // לא חוזר לתור: התזכורת כבר סומנה. עדיף פספוס אחד מכפילויות
      result.failed += 1;
      log('Reminder send failed', { reminderId: doc.id, errorName: (error as Error)?.name });
    }
  }

  // tokens מתים נמחקים אחד-אחד: מחיקה של מסמך שכבר נמחק לא מפילה את השאר
  for (const path of deadTokens) {
    await db
      .doc(path)
      .delete()
      .catch(() => undefined);
  }
  if (deadTokens.size > 0) log(`Pruned ${deadTokens.size} dead FCM tokens`);

  return result;
};
