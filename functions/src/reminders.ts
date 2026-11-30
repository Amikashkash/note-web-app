/**
 * סנכרון תזכורות למשימות
 *
 * הקוד הועבר כמו שהוא מ-`index.ts` (שם היה `syncNoteReminders`) כשהטריגר
 * אוחד ל-`onNoteWritten`. השינויים היחידים: `db` ו-`now` מתקבלים כפרמטרים,
 * ונוספה `remindersNeedSync` שמאפשרת לדלג על עבודה מיותרת.
 *
 * למה התזכורות בקולקציה נפרדת ולא בתוך הפתק: המשימות שמורות כ-JSON
 * בתוך מחרוזת, ו-Firestore לא יכול לשאול לתוך מחרוזת. בנוסף, סימון
 * "נשלח" בתוך התוכן היה מחייב את השרת לכתוב חזרה ל-`content` - ולהתנגש
 * עם עריכה של המשתמש באותו רגע.
 */

import { FieldValue, Timestamp, type DocumentData, type Firestore, type WriteBatch } from 'firebase-admin/firestore';
import { localDateTimeToDate } from './timezone';
import { isRepeatRule, nextOccurrence, type RepeatRule } from './recurrence';
import { seriesBase } from './recurringTasks';
import { commitInChunks, truncate } from './chunks';

/** אורך מקסימלי לגוף ההתראה - payload של FCM מוגבל ל-4KB */
export const BODY_PREVIEW_LENGTH = 200;
interface ChecklistItem {
  id?: string;
  text?: string;
  completed?: boolean;
  dueDate?: string;
  dueTime?: string;
  /** 'daily' | 'weekly' | 'monthly' | 'yearly', או חסר לתזכורת חד-פעמית */
  repeat?: string;
}

interface DesiredReminder {
  docId: string;
  itemId: string;
  itemText: string;
  remindAt: Timestamp;
  repeat: RepeatRule | null;
  /**
   * התאריך והשעה שהמשתמש קבע, כמחרוזות מקומיות.
   *
   * נשמרים כי המתזמן חייב לחשב את המועד הבא מהבסיס ולא מהמועד שהרגע
   * נורה. "כל חודש ב-31" שנורה ב-28 בפברואר וממשיך משם היה מקבל 28
   * במרץ - הקיצוץ מצטבר. מהבסיס, מרץ מקבל את ה-31 שלו.
   */
  baseDate: string;
  baseTime: string;
}

/**
 * מזהה דטרמיניסטי לתזכורת. אותה משימה תמיד ממופה לאותו מסמך, כך
 * שכתיבה חוזרת מעדכנת במקום לשכפל.
 */
const reminderDocId = (noteId: string, itemId: string): string => `${noteId}__${itemId}`;

/** אורך מקסימלי למזהה משימה. המזהים של האפליקציה ושל Claude קצרים בהרבה */
const MAX_ITEM_ID_LENGTH = 128;

/**
 * מזהה המשימה שמותר לבנות ממנו מסמך תזכורת, או `null` לדילוג (v1.44.4).
 * חסר או ריק: המזהה לפי מיקום, כמו בלקוח. אחרת רק מחרוזת קצרה בלי `/`,
 * ולא `.` או `..`: אלה היו הופכים את מזהה המסמך לנתיב.
 */
const safeItemId = (id: unknown, index: number): string | null => {
  if (id === undefined || id === null || id === '') return `item-${index}`;
  if (typeof id !== 'string') return null;
  if (id.length > MAX_ITEM_ID_LENGTH || id.includes('/') || id === '.' || id === '..') return null;
  return id;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** שם הפתק לתזכורת, מקוצר: הוא עובר כמו שהוא ל-payload של ה-push (4KB) */
const noteTitleOf = (note: DocumentData): string =>
  truncate(typeof note.title === 'string' && note.title !== '' ? note.title : 'תזכורת', BODY_PREVIEW_LENGTH);

const parseChecklistItems = (content: unknown): ChecklistItem[] => {
  if (typeof content !== 'string' || content.trim() === '') return [];

  try {
    const parsed = JSON.parse(content);
    // רק אובייקטים: `null` או מספר ברשימה היו מפילים את כל הסנכרון
    return Array.isArray(parsed) ? (parsed.filter(isObject) as ChecklistItem[]) : [];
  } catch {
    // תוכן שאינו JSON תקין הוא פתק טקסט רגיל, לא שגיאה
    return [];
  }
};

/**
 * המשימות שאמורות להניב תזכורת.
 *
 * דורש גם תאריך וגם שעה: תאריך לבדו הוא תאריך יעד ויזואלי, והתראה
 * בחצות הלילה היא התנהגות גרועה. משימה שהושלמה או שמועדה כבר חלף
 * לא מניבה תזכורת חדשה.
 */
const computeDesiredReminders = (
  noteId: string,
  items: ChecklistItem[],
  now: number
): DesiredReminder[] => {
  const desired: DesiredReminder[] = [];
  const seen = new Set<string>();

  items.forEach((item, index) => {
    if (item.completed) return;
    if (typeof item.dueDate !== 'string' || typeof item.dueTime !== 'string') return;
    if (!item.dueDate || !item.dueTime) return;

    const repeat = isRepeatRule(item.repeat) ? item.repeat : null;
    // "כל חודש ב-31" שהתקצץ ל-28: הסדרה ממשיכה מהבסיס המקורי (`recurringTasks.ts`)
    const baseDate = repeat ? (seriesBase(item as Record<string, unknown>) ?? item.dueDate) : item.dueDate;

    // תזכורת חוזרת מתגלגלת קדימה למועד הבא במקום להיפסל כשעברה.
    // המועד נגזר מהכלל, ולכן החישוב כאן זהה לזה שהמתזמן עושה אחרי
    // שליחה - שניהם מגיעים לאותה תוצאה ואין ביניהם מרוץ.
    const remindAt = repeat
      ? nextOccurrence(baseDate, item.dueTime, repeat, new Date(now))
      : localDateTimeToDate(item.dueDate, item.dueTime);

    if (!remindAt || remindAt.getTime() <= now) return;

    // מזהה נגזר-מיקום תואם את מה שהלקוח עושה כשפריט ישן חסר `id`
    const itemId = safeItemId(item.id, index);
    if (itemId === null || seen.has(itemId)) return;
    seen.add(itemId);

    desired.push({
      docId: reminderDocId(noteId, itemId),
      itemId,
      itemText: truncate(typeof item.text === 'string' ? item.text : '', BODY_PREVIEW_LENGTH),
      remindAt: Timestamp.fromDate(remindAt),
      repeat,
      baseDate,
      baseTime: item.dueTime,
    });
  });

  return desired;
};

/** השדות של מסמך תזכורת שנגזרים מהפתק (בלי `sent`, `sentAt`, `updatedAt`) */
export interface ReminderFields {
  userId: string;
  noteId: string;
  itemId: string;
  categoryId: string;
  noteTitle: string;
  itemText: string;
  remindAt: Timestamp;
  repeat: RepeatRule | null;
  baseDate: string;
  baseTime: string;
}

/**
 * שדות שמוצגים בהתראה או קובעים את המועד הבא, אבל לא את המועד הנוכחי. שינוי
 * בהם מעדכן את המסמך בלי לאפס את `sent` (v1.44.7).
 */
const DETAIL_FIELDS = ['userId', 'categoryId', 'noteTitle', 'itemText', 'baseDate', 'baseTime'] as const;

/**
 * התזכורות שהפתק מבקש ברגע `now`, לפי מזהה המסמך. המקום היחיד שגוזר תזכורת
 * מפתק: הטריגר משתמש בו לסנכרון, והמתזמן כדי לבדוק שהתזכורת עדיין נכונה
 * (`dueReminders.ts`).
 */
export const remindersForNote = (
  noteId: string,
  note: DocumentData | undefined,
  now: number
): Map<string, ReminderFields> => {
  if (note === undefined || !isReminderEligible(note)) return new Map();
  return new Map(
    computeDesiredReminders(noteId, parseChecklistItems(note.content), now).map((reminder) => [
      reminder.docId,
      {
        userId: typeof note.userId === 'string' ? note.userId : '',
        noteId,
        itemId: reminder.itemId,
        categoryId: typeof note.categoryId === 'string' ? note.categoryId : '',
        noteTitle: noteTitleOf(note),
        itemText: reminder.itemText,
        remindAt: reminder.remindAt,
        repeat: reminder.repeat,
        baseDate: reminder.baseDate,
        baseTime: reminder.baseTime,
      },
    ])
  );
};

/**
 * מסנכרן את מסמכי התזכורת של פתק מול התוכן שלו.
 *
 * `note` הוא מצב הפתק אחרי הכתיבה, או `undefined` אם נמחק. `now` ניתן
 * מבחוץ רק כדי שהבדיקות יהיו דטרמיניסטיות; ב-production זה הזמן הנוכחי.
 */
export const syncRemindersForNote = async (
  db: Firestore,
  noteId: string,
  note: DocumentData | undefined,
  now: number = Date.now()
): Promise<void> => {
  const existing = await db.collection('reminders').where('noteId', '==', noteId).get();
  const existingById = new Map(existing.docs.map((doc) => [doc.id, doc]));

  // פתק שנמחק, אורכב, או שאינו רשימת משימות - אין לו תזכורות
  const desired = remindersForNote(noteId, note, now);

  const ops: ((batch: WriteBatch) => void)[] = [];

  for (const [docId, reminder] of desired) {
    const current = existingById.get(docId);
    const storedAt: unknown = current?.get('remindAt');
    const remindAtChanged = !current || !(storedAt instanceof Timestamp) || !reminder.remindAt.isEqual(storedAt);

    // גם שינוי בכלל החזרה נחשב שינוי, גם כשהמועד הבא יצא זהה. מעבר
    // מיומי לשבועי כשהמופע הבא הוא ממילא מחר לא מזיז את `remindAt`,
    // ובלי הבדיקה הזו הכלל הישן היה נשאר במסמך וממשיך לגלגל לפיו.
    const repeatChanged = !current || (current.get('repeat') ?? null) !== reminder.repeat;

    const ref = db.collection('reminders').doc(docId);

    // אותו מועד: `sent` נשאר כפי שהוא. דריסה שלו הייתה מייצרת התראה חוזרת
    // בכל שמירה של הפתק. אבל מה שההתראה מציגה ולאן היא מובילה מתעדכן: כותרת,
    // טקסט המשימה, קטגוריה אחרי העברה, ובסיס הסדרה אחרי שינוי תאריך ביד
    // (v1.44.7; עד עכשיו נשארו כמו ביצירה). רק השדות האלה: מיזוג שלא נוגע
    // ב-`remindAt` וב-`sent` לא דורס claim של המתזמן באותו רגע
    if (!remindAtChanged && !repeatChanged) {
      const changed = DETAIL_FIELDS.filter((field) => (current!.get(field) ?? '') !== reminder[field]);
      if (changed.length > 0) {
        const details = Object.fromEntries(changed.map((field) => [field, reminder[field]]));
        ops.push((batch) => batch.set(ref, { ...details, updatedAt: FieldValue.serverTimestamp() }, { merge: true }));
      }
      continue;
    }

    const data = {
      ...reminder,
      // מועד חדש מחמש מחדש, גם אם התזכורת הקודמת כבר נשלחה
      sent: false,
      sentAt: null,
      updatedAt: FieldValue.serverTimestamp(),
    };
    ops.push((batch) => batch.set(ref, data, { merge: true }));
  }

  for (const [docId, doc] of existingById) {
    if (!desired.has(docId)) {
      ops.push((batch) => batch.delete(doc.ref));
    }
  }

  // סנכרון חוזר בכל כתיבה, ולכן batch-ים נפרדים בטוחים
  await commitInChunks(db, ops);
};

// ==================== מתי צריך לסנכרן ====================

/** פתק שיכולות להיות לו תזכורות: קיים, לא בארכיון, ורשימת משימות */
const isReminderEligible = (note: DocumentData | undefined): boolean =>
  note !== undefined && note.isArchived !== true && note.templateType === 'checklist';

/** השדות היחידים שהתזכורות נגזרות מהם. הכותרת והקטגוריה מוצגות בהתראה (v1.44.7) */
const REMINDER_SOURCE_FIELDS = ['content', 'templateType', 'isArchived', 'userId', 'title', 'categoryId'] as const;

/**
 * האם הכתיבה יכולה לשנות את התזכורות של הפתק (F-4 בסקירה).
 *
 * עד עכשיו כל כתיבה לפתק - גם הצמדה, שינוי סדר או כותרת - הריצה שאילתה
 * על `reminders`. כאן מדלגים כש:
 * - הפתק לא היה ולא נעשה רשימת משימות פעילה (למשל כל שמירה של פתק טקסט),
 * - או שאף שדה שהתזכורות נגזרות ממנו לא השתנה.
 *
 * בשני המקרים הקוד הקודם היה מגיע לאותה תוצאה בלי לכתוב דבר, חוץ משני
 * מקרי קצה שהדילוג מתקן: כתיבה לא קשורה בדקה שבה תזכורת הגיעה למועדה
 * הייתה מגלגלת אותה קדימה (חוזרת) או מוחקת אותה (חד-פעמית) לפני שנשלחה.
 */
export const remindersNeedSync = (
  before: DocumentData | undefined,
  after: DocumentData | undefined
): boolean => {
  if (!isReminderEligible(before) && !isReminderEligible(after)) return false;
  if (before === undefined || after === undefined) return true;
  return REMINDER_SOURCE_FIELDS.some((field) => before[field] !== after[field]);
};
