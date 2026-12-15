// דף ביניים: הקישור לקבלה מחזיר לפעמים (למשל ezcount) דף כמעט ריק שמפנה ב-JS / meta refresh למסמך עצמו.
// עוקבים אחרי ההפניה (עד 3) ומחזירים PDF, או את תוכן הדף הבא. דף רגיל עם טקסט – לא נוגעים בו.
export type Doc = { pdf?: string; page?: string; url: string; hops: number };

const plain = (h: string) => h.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|<noscript[\s\S]*?<\/noscript>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
export function nextUrl(html: string, base: string): string | null {
  if (plain(html).length >= 400) return null;
  const m = html.match(/location(?:\.href)?\s*=\s*["']([^"']+)["']|location\.(?:replace|assign)\(\s*["']([^"']+)["']|http-equiv=["']?refresh["']?[^>]*url=([^"'>\s]+)/i);
  if (!m) return null;
  try {
    const u = new URL((m[1] || m[2] || m[3]).replace(/&amp;/g, '&').replace(/\\\//g, '/').trim(), base || undefined);
    // רק https ורק לשם אתר ציבורי (לא כתובת IP או שרת פנימי)
    if (u.protocol !== 'https:' || u.port || !/\.[a-z]{2,}$/i.test(u.hostname) || /\.(local|internal|localhost)$/i.test(u.hostname)) return null;
    return u.href;
  } catch { return null; }
}
const b64 = (a: Uint8Array) => { let s = ''; for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000)); return btoa(s); };

export async function follow(html: string, base: string, get: typeof fetch = fetch): Promise<Doc> {
  let doc: Doc = { page: html, url: base, hops: 0 };
  const seen = new Set([base]);
  while (doc.hops < 3) {
    const u = nextUrl(doc.page || '', doc.url);
    if (!u || seen.has(u)) break;
    seen.add(u);
    try {
      const r = await get(u, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0', ...(doc.url ? { Referer: doc.url } : {}) } });
      if (!r.ok) break;
      const buf = new Uint8Array(await r.arrayBuffer());
      if (!buf.length || buf.length > 6_000_000) break;
      const hops = doc.hops + 1;
      if (buf[0] === 37 && buf[1] === 80 && buf[2] === 68 && buf[3] === 70) return { pdf: b64(buf), url: u, hops };
      if (!/html|text/i.test(r.headers.get('content-type') || '')) break;
      doc = { page: new TextDecoder().decode(buf), url: u, hops };
    } catch { break; }
  }
  return doc;
}
