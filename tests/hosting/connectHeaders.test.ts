/**
 * מסך ההסכמה לחיבור Claude (`/connect`) מוגש עם headers שאוסרים להציג
 * אותו בתוך frame (clickjacking, mcp-plan §1.3). ה-headers יושבים ב-
 * `firebase.json`, ולכן הבדיקה קוראת אותו ישירות.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface HeaderRule {
  source?: string;
  regex?: string;
  headers: { key: string; value: string }[];
}

const config = JSON.parse(readFileSync(new URL('../../firebase.json', import.meta.url), 'utf8')) as {
  hosting: { headers?: HeaderRule[]; rewrites?: { source: string; function?: unknown; destination?: string }[] };
};

/** הכללים שחלים על נתיב. רק `regex` בשימוש כאן; `source` (glob) לא נתמך בבדיקה */
const headersFor = (path: string): Record<string, string> =>
  Object.fromEntries(
    (config.hosting.headers ?? [])
      .filter((rule) => (rule.regex ? new RegExp(rule.regex).test(path) : rule.source === path))
      .flatMap((rule) => rule.headers.map(({ key, value }) => [key.toLowerCase(), value]))
  );

describe('/connect hosting headers', () => {
  // v1.44.2: in any letter case, as the app's router matches it. A character
  // class and not `(?i)`: Hosting runs RE2, but the Hosting emulator runs the
  // pattern as a JavaScript RegExp and crashes on `(?i)`
  it.each(['/connect', '/connect/', '/Connect', '/CONNECT/'])('%s cannot be framed and is not cached', (path) => {
    const headers = headersFor(path);
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(headers['cache-control']).toBe('no-store');
  });

  it('the stricter /connect headers do not spill over to other pages', () => {
    for (const path of ['/connected-apps', '/Connected', '/']) {
      expect(headersFor(path)['cache-control']).toBeUndefined();
      expect(headersFor(path)['referrer-policy']).toBeUndefined();
    }
  });

  it('keeps its stricter headers next to the app-wide ones', () => {
    expect(headersFor('/connect')).toMatchObject({
      'x-frame-options': 'DENY',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
  });
});

// v1.44.6: כל דפי האפליקציה, לא רק /connect: לא מוצגים בתוך frame של אתר
// אחר (ההגדרות, ניהול הגישה של Claude), והדפדפן לא מנחש סוג קובץ
describe('app-wide hosting headers', () => {
  it.each(['/', '/settings', '/category/abc', '/share', '/sw.js', '/assets/index-abc.js', '/manifest.webmanifest'])(
    '%s cannot be framed and is not sniffed',
    (path) => {
      const headers = headersFor(path);
      expect(headers['x-frame-options']).toBe('DENY');
      expect(headers['content-security-policy']).toBe("frame-ancestors 'none'");
      expect(headers['x-content-type-options']).toBe('nosniff');
    }
  );

  // Firebase Auth מציג את `/__/auth/iframe` בתוך iframe בדף עצמו, ואת
  // `/__/auth/handler` בחלון הכניסה עם Google: אסור שיקבלו את האיסור
  it.each(['/__/auth/iframe', '/__/auth/handler', '/__/firebase/init.js'])('%s (Firebase reserved) is left alone', (path) => {
    expect(headersFor(path)).toEqual({});
  });

  // The function behind these rewrites sends its own, stricter CSP. A Hosting
  // header with the same name would replace it, so the app-wide rule must not
  // reach any path that a rewrite sends to a function
  const functionRewrites = (config.hosting.rewrites ?? []).filter((rewrite) => rewrite.function);
  const samplePaths = (source: string): string[] =>
    source.includes('**')
      ? ['', 'x', 'token', 'a/b', 'oauth-authorization-server'].map((rest) => source.replace('/**', rest ? `/${rest}` : '')).concat(source.replace('**', ''))
      : [source, `${source}/`];

  it('there are function rewrites to check', () => {
    expect(functionRewrites.map((rewrite) => rewrite.source)).toEqual(expect.arrayContaining(['/mcp', '/oauth/**', '/.well-known/**']));
  });

  it.each(functionRewrites.flatMap((rewrite) => samplePaths(rewrite.source)))(
    '%s (served by a function) keeps the function’s own headers',
    (path) => {
      expect(headersFor(path)).toEqual({});
    }
  );

  it.each(['/mcp-guide', '/mcpx', '/m', '/oauthx', '/o', '/oa'])('%s (not a function path) still gets the app-wide headers', (path) => {
    expect(headersFor(path)['x-frame-options']).toBe('DENY');
  });

  it('the same value on every rule that sets a header, so their order never matters', () => {
    const values = new Map<string, Set<string>>();
    for (const rule of config.hosting.headers ?? []) {
      for (const { key, value } of rule.headers) {
        const name = key.toLowerCase();
        if (!['x-frame-options', 'content-security-policy', 'x-content-type-options'].includes(name)) continue;
        values.set(name, (values.get(name) ?? new Set()).add(value));
      }
    }
    for (const set of values.values()) expect(set.size).toBe(1);
  });
});
