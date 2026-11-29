/**
 * שליחת push ל-tokens של FCM, משותף לתזכורות (`index.ts`) ולהתראות
 * המנהלים (`oauth/accessPush.ts`). v1.44.4.
 *
 * - **רק שגיאות שאומרות שה-token עצמו מת** מוחקות אותו. `invalid-argument`
 *   מתאר בעיה בהודעה עצמה, וחוזר על כל token באותה שליחה: מחיקה לפיו
 *   הייתה מוחקת את כל המכשירים של המשתמש.
 * - יותר מ-500 tokens נשלחים בכמה קריאות.
 */

import type { BatchResponse } from 'firebase-admin/messaging';
import { chunk, FCM_MULTICAST_LIMIT } from './chunks';

export const DEAD_TOKEN_ERRORS: ReadonlySet<string> = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

export interface PushResult<T> {
  /** tokens שמותר למחוק */
  dead: T[];
  successCount: number;
  /** קודי השגיאה של שאר הכישלונות, לרישום */
  failures: string[];
}

/**
 * `send` מקבל עד `FCM_MULTICAST_LIMIT` tokens ומחזיר את התשובה של
 * `sendEachForMulticast` (התשובות באותו סדר כמו ה-tokens).
 */
export const sendToTokens = async <T extends { token: string }>(
  targets: readonly T[],
  send: (tokens: string[]) => Promise<BatchResponse>
): Promise<PushResult<T>> => {
  const result: PushResult<T> = { dead: [], successCount: 0, failures: [] };

  for (const part of chunk(targets, FCM_MULTICAST_LIMIT)) {
    const response = await send(part.map((target) => target.token));
    response.responses.forEach((answer, index) => {
      if (answer.success) {
        result.successCount += 1;
        return;
      }
      const code = answer.error?.code ?? 'unknown';
      if (DEAD_TOKEN_ERRORS.has(code)) result.dead.push(part[index]);
      else result.failures.push(code);
    });
  }

  return result;
};
