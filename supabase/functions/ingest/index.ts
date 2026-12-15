// קליטה רב-משפחתית: כל מקור (טלפון/מייל/התראות) שולח עם טוקן משלו (x-source-token).
// הטוקן קובע את משק הבית – אין דרך לשלוח נתון למשפחה אחרת.
// פרוטוקול "הטלפון כמוריד" (כמו בקיצור v4): אם בהודעה יש קישור והטלפון עוד לא הביא אותו –
// מחזירים {need, round} והטלפון מוריד ושולח שוב עם b64. רק אז ההודעה נכנסת לתור.
// kind = "hello": בדיקת חיבור מהקיצור (v6) – מחזיר את שם המשפחה כדי שהמשתמש יאשר למי הטלפון מתחבר.
import postgres from 'npm:postgres@3.4.4';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 2 });
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, x-source-token', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function sha(s: string) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const KINDS = new Set(['sms', 'email', 'notification']);
const OTP = /(קוד|code|סיסמ)[^0-9]{0,25}\d{4,8}/i;

// כתובת שהטלפון צריך להביא במקום הקישור שבהודעה (אתרים שהדף שלהם נטען ב-JS ויש להם API)
const phoneUrl = (u: string) => u.replace('://digi.rami-levy.co.il/', '://digi-api.rami-levy.co.il/api/client/documents/');

// המסמך הרשמי (PDF) של אותה קבלה – נשמר בארכיון לצד הנתונים, לאחריות ולהחזרות
const originalUrl = (u: string) => { const m = u.match(/^https:\/\/digi-api\.rami-levy\.co\.il\/api\/client\/documents\/([\w-]+)$/); return m ? `https://digi.rami-levy.co.il/api/receipts/${m[1]}/pdf` : ''; };
const isOriginal = (u: string) => /^https:\/\/digi\.rami-levy\.co\.il\/api\/receipts\/[\w-]+\/pdf$/.test(u);

function docLinks(html: string, base: string) {
  const out: string[] = [];
  const abs = (h: string) => { try { return new URL(h.replace(/&amp;/g, '&').trim(), base).toString(); } catch { return ''; } };
  const add = (h: string) => { const a = abs(h); if (a && !out.includes(a)) out.push(a); };
  let m: RegExpExecArray | null;
  const re1 = /location(?:\.href)?\s*=\s*["']([^"']+)["']|http-equiv=["']?refresh["']?[^>]*url=([^"'>\s]+)/gi;
  while ((m = re1.exec(html))) add(m[1] || m[2]);
  const re2 = /(?:href|src|data)=["']([^"']+)["']/gi;
  // בודקים את הנתיב בלבד (לא את שם האתר), ומסננים קבצי קוד/עיצוב
  while ((m = re2.exec(html))) {
    const p = m[1].replace(/^https?:\/\/[^\/]+/i, '');
    if (/\.pdf\b|\/pdf\b|download|getfile|document|invoice|receipt|doc\b/i.test(p) && !/\.(js|mjs|png|jpe?g|gif|svg|css|ico|woff2?|ttf)(\?|$)/i.test(p)) add(m[1]);
  }
  const pri = (u: string) => /\.pdf\b|\/pdf\b|download|getfile/i.test(u) ? 0 : 1;
  return out.sort((a, b) => pri(a) - pri(b)).slice(0, 5);
}
// דף חסימת בוטים (Cloudflare וכד') – המסמך נפתח רק בדפדפן אמיתי
const BOT_WALL = /Enable JavaScript and cookies to continue|Just a moment\.\.\.|cf-chl-|Attention Required|Checking your browser|מוודאים שאינך רובוט/i;
const isPdf = (b64: string) => { try { return atob(b64.slice(0, 8)).startsWith('%PDF'); } catch { return false; } };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  const tok = (req.headers.get('x-source-token') || '').trim();
  if (tok.length < 32) { await sleep(1000); return json({ error: 'unauthorized' }, 401); }
  const [src] = await sql`select id, household_id from hh.sources where token_hash = ${await sha(tok)}`;
  if (!src) { await sleep(1000); return json({ error: 'unauthorized' }, 401); }
  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
  await sql`update hh.sources set last_seen_at = now() where id = ${src.id}`;
  if (body.kind === 'hello') {
    const [h] = await sql`select name from hh.households where id = ${src.household_id}`;
    return json({ ok: true, household: h?.name || 'שלך' });
  }
  // חיבור חדש של אותו בן משפחה שכבר שולח הודעות מחליף את החיבורים הקודמים שלו (התקנה מחדש) – שלא יישארו "טלפונים" ישנים ולא יישלחו עליהם התראות שקט.
  // לא ב-hello: אם המשתמש ביטל את החיבור באמצע, המפתח הישן עדיין בשימוש.
  await sql`with old as (select o.id from hh.sources o join hh.sources n on n.id = ${src.id}
      where o.kind = 'ios_shortcut' and n.kind = 'ios_shortcut' and o.id <> n.id and o.member_id = n.member_id and o.household_id = n.household_id)
    , a as (update hh.inbox set source_id = ${src.id} where source_id in (select id from old))
    , b as (update hh.purchases set source_id = ${src.id} where source_id in (select id from old))
    , c as (delete from hh.pending_text where source_id in (select id from old))
    delete from hh.sources where id in (select id from old)`;
  const kind = KINDS.has(body.kind) ? body.kind : 'sms';
  let text = String(body.text || '');
  // בדיקת חיבור מהאפליקציה ("בדיקת חיבור") – לא נכנסת לתור
  if (text.trim() === 'OBILI-PING') return json({ ok: true, pong: true });

  // סבב אחרון: הטלפון הביא את ה-PDF הרשמי של קבלה שכבר נכנסה לתור – מצמידים אותו אליה. לא נמצאה / לא PDF – מתעלמים, הקבלה כבר נקלטה.
  if (kind === 'sms' && isOriginal(String(body.url || ''))) {
    const b = String(body.b64 || '').replace(/\s/g, '');
    if (isPdf(b) && b.length < 8_000_000) {
      const fp0 = await sha(src.household_id + '|sms|' + text + '|' + (body.id || ''));
      await sql`update hh.inbox set payload = payload || ${sql.json({ original: b })}, archived_at = null, archive_tries = 0
        where household_id = ${src.household_id} and payload->>'_fp' = ${fp0} and not payload ? 'original'`;
    }
    return json({ ok: true });
  }

  if (kind === 'sms') {
    if (!text.trim() && !body.b64) return json({ ok: true, skipped: 'empty' });
    if (OTP.test(text) && text.length < 200) return json({ ok: true, skipped: 'otp' });
    let urls = text.match(/https?:\/\/[^\s"'<>]+/g) || [];
    const round = Number(body.round || 0);
    // final: הודעה שכבר עובדה במלואה במקור אחר (גשר מהמערכת הנוכחית) – בלי סבבי הורדה ובלי המתנה לקישור
    const fin = body.final === true;
    // סמס שהתפצל לשניים: טקסט בלי קישור וסכום נשמר 5 דקות, ומוצמד לקישור שמגיע מאותו טלפון
    if (!fin && !urls.length && !/₪|ש"ח|ש״ח|\d+[.,]\d{2}/.test(text) && /קבלה|חשבונית|תשלום|חיוב|הזמנה|תרומה|שובר|תו קני|תו שי|גיפט|כרטיס מתנה|קיבלת מתנה|buyme|gift|receipt|invoice/i.test(text)) {
      await sql`insert into hh.pending_text (source_id, text) values (${src.id}, ${text.slice(0, 900)})
        on conflict (source_id) do update set text = excluded.text, at = now()`;
      return json({ ok: true, waiting: 'link' });
    }
    if (!fin && urls.length && text.replace(urls[0], '').trim().length < 15) {
      const [pend] = await sql`select text from hh.pending_text where source_id = ${src.id} and at > now() - interval '5 minutes'`;
      if (pend) { text = pend.text + '\n' + text; body.text = text; }
    }
    // אין יותר סינון לפי מילים: כל הודעה נכנסת לתור, וה-AI מחליט (הודעה לא כספית נמחקת מהתור מיד אחרי הבדיקה)
    // סיבוב 0: מבקשים מהטלפון להביא את הקישור (אתרים חוסמים שרתים, לא טלפונים)
    if (!fin && urls.length && !body.b64 && round === 0) return json({ ok: true, need: phoneUrl(urls[0]), round: 1 });
    // דף בלי המסמך עצמו → מבקשים את הקישור למסמך (עד 3 סיבובים)
    if (!fin && body.b64 && !isPdf(String(body.b64)) && round > 0 && round < 4) {
      try {
        const html = new TextDecoder().decode(Uint8Array.from(atob(String(body.b64).replace(/\s/g, '')), c => c.charCodeAt(0)));
        const plain = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        if (BOT_WALL.test(html.slice(0, 30000))) body.blocked = true;
        else if (plain.length < 400) {
          const next = docLinks(html, body.url || urls[0]).find(u => u !== body.url && u !== urls[0]);
          if (next) return json({ ok: true, need: next, round: round + 1 });
        }
      } catch { /* not text – let the worker handle it */ }
    }
  }
  if (JSON.stringify(body).length > 8_000_000) return json({ error: 'too large' }, 413);
  // אותה הודעה לא נכנסת לתור פעמיים (למשל אוטומציה שרצה פעמיים)
  const fp = await sha(src.household_id + '|' + kind + '|' + (text || body.subject || '') + '|' + (body.id || ''));
  const [dup] = await sql`select id from hh.inbox where household_id = ${src.household_id} and payload->>'_fp' = ${fp} limit 1`;
  if (dup) return json({ ok: true, duplicate: true });
  const [row] = await sql`insert into hh.inbox (household_id, source_id, kind, payload)
    values (${src.household_id}, ${src.id}, ${kind}, ${sql.json({ ...body, kind, _fp: fp })}) returning id`;
  // לא מחזירים 'queued': הקיצור באייפון מציג התראה כשהמפתח הזה קיים, וכל הודעה (גם לא קבלה) נכנסת לתור.
  // התראה על קבלה אמיתית נשלחת מהאפליקציה (Push) אחרי שה-AI אישר אותה.
  const orig = kind === 'sms' && body.b64 && Number(body.round || 0) < 3 ? originalUrl(String(body.url || '')) : '';
  if (orig) return json({ ok: true, id: row.id, need: orig, round: Number(body.round || 0) + 1 });
  return json({ ok: true, id: row.id });
});
