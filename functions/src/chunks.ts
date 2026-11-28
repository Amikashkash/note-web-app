/**
 * עבודה בחלקים בגבולות של Firestore ו-FCM (v1.44.4).
 *
 * - `sendEachForMulticast` מקבל עד 500 tokens בקריאה.
 * - batch של Firestore: עד 500 כתיבות לפי התיעוד, ויש גם מגבלת גודל לבקשה.
 *   ה-emulator מקבל גם batch גדול יותר, ולכן הבדיקות לא סומכות עליו.
 */

export const FIRESTORE_BATCH_LIMIT = 500;
export const FCM_MULTICAST_LIMIT = 500;

export const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
};

/**
 * מריץ את הכתיבות ב-batch-ים של עד `FIRESTORE_BATCH_LIMIT`, אחד אחרי השני.
 * כל batch אטומי בפני עצמו, אבל לא כולם יחד: מתאים רק לכתיבות שאפשר
 * להריץ שוב בבטחה (סנכרון, ביטול, ניקוי).
 *
 * גנרי ולא `Firestore`: רק הקבצים שמחזיקים את `db` מייבאים את ה-SDK (eslint).
 */
export const commitInChunks = async <B extends { commit: () => Promise<unknown> }>(
  db: { batch: () => B },
  ops: readonly ((batch: B) => void)[]
): Promise<void> => {
  for (const part of chunk(ops, FIRESTORE_BATCH_LIMIT)) {
    const batch = db.batch();
    for (const op of part) op(batch);
    await batch.commit();
  }
};

/** קיצור טקסט לפי תווים (code points), בלי לחתוך אמוג'י באמצע */
export const truncate = (text: string, max: number): string => {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
};
