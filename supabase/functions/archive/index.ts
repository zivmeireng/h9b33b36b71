// ארכיון קבלות: שומר את המקור של כל קבלה (PDF / צילום / מייל / דף) בתיקייה הפרטית של משק הבית –
// bucket "receipts", נתיב <household>/<purchase>/<hash>.<ext>, ורשומה ב-hh.receipt_files.
// מופעל על ידי pg_cron (hh-archive) רק כשיש מה לשמור. x-worker-secret חובה.
//   run  – קבלות חדשות מהתור, קבלות ישנות שיש להן קישור, וניקוי קבצים של רכישות שנמחקו
//   put  – העלאה חד-פעמית של קובץ לרכישה קיימת, עם מפתח זמני (hh.config: archive_put_token, פג אחרי שעה)
import postgres from 'npm:postgres@3.4.4';
import { follow } from '../process/follow.ts';
import { digiReceipt, textPage } from './render.ts';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 2 });
const URL_ = Deno.env.get('SUPABASE_URL')!, KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') || '795590900099-6mib98vtlo3c063g2439qffscmjldb2o.apps.googleusercontent.com';
const CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') || '';
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, x-put-token', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const MAX = 12_000_000;

type F = { bytes: Uint8Array; mime: string; role: 'pdf' | 'photo' | 'page' | 'email' | 'text'; title: string };
const un64 = (s: string) => Uint8Array.from(atob(String(s).replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const utf8 = (s: string) => new TextEncoder().encode(s);
const isPdf = (b: Uint8Array) => b[0] === 37 && b[1] === 80 && b[2] === 68 && b[3] === 70;
const pdf = (b: Uint8Array): F => ({ bytes: b, mime: 'application/pdf', role: 'pdf', title: 'קבלה' });
const html = (s: string, role: F['role'], title: string): F => ({ bytes: utf8(s), mime: 'text/html', role, title });
const plain = (h: string) => h.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
const clean = (h: string) => h.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<(iframe|object|embed|base)\b[^>]*>/gi, '');
// הדף באמת מכיל את הקבלה רק אם הסכום כתוב בו (דף כניסה של PayPal, דף שיווקי וכו' – לא נשמרים כ"מקור")
const hasTotal = (h: string, total: number) => { const t = plain(h).replace(/,/g, ''), a = Math.abs(total); return a > 0 && (t.includes(a.toFixed(2)) || (a % 1 === 0 && new RegExp('(^|[^\\d.])' + a + '($|[^\\d.])').test(t)) || (String(a).includes('.') && t.includes(String(a)))); };

const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'text/html': 'html' };
async function store(hid: string, pid: string, inbox: number | null, f: F) {
  if (!f.bytes.length || f.bytes.length > MAX || !EXT[f.mime]) return false;
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', f.bytes as any))].map(x => x.toString(16).padStart(2, '0')).join('');
  const [ex] = await sql`select 1 from hh.receipt_files where purchase_id = ${pid} and sha = ${sha}`;
  if (ex) return false;
  const path = `${hid}/${pid}/${sha.slice(0, 20)}.${EXT[f.mime]}`;
  const r = await fetch(`${URL_}/storage/v1/object/receipts/${path}`, { method: 'POST', headers: { Authorization: 'Bearer ' + KEY, apikey: KEY, 'Content-Type': f.mime, 'x-upsert': 'true' }, body: f.bytes as any });
  if (!r.ok) throw new Error('storage ' + r.status + ' ' + (await r.text()).slice(0, 150));
  await sql`insert into hh.receipt_files (household_id, purchase_id, inbox_id, path, mime, role, title, size, sha)
    values (${hid}, ${pid}, ${inbox}, ${path}, ${f.mime}, ${f.role}, ${f.title}, ${f.bytes.length}, ${sha}) on conflict do nothing`;
  return true;
}

// ---------- Gmail (קריאה בלבד) ----------
const TOK = new Map<string, string | null>();
async function access(a: any) {
  if (TOK.has(a.id)) return TOK.get(a.id)!;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: a.refresh_token, grant_type: 'refresh_token' }) }).then(r => r.json()).catch(() => ({}));
  TOK.set(a.id, r.access_token || null);
  return r.access_token || null;
}
const gget = async (tok: string, path: string) => {
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/' + path, { headers: { Authorization: 'Bearer ' + tok }, signal: AbortSignal.timeout(20000) });
  return r.ok ? await r.json() : null;
};
async function mailFiles(tok: string, id: string, pdfOnly = false): Promise<F[]> {
  const m = await gget(tok, 'messages/' + id + '?format=full'); if (!m) return [];
  const hd = (n: string) => (m.payload?.headers || []).find((h: any) => h.name.toLowerCase() === n)?.value || '';
  const out: F[] = []; let h = '', t = ''; const att: any[] = [];
  const walk = (p: any) => {
    if (!p) return; const mt = String(p.mimeType || ''), fn = String(p.filename || '');
    if (p.body?.attachmentId && (/pdf/i.test(mt) || /\.pdf$/i.test(fn))) att.push({ p, mime: 'application/pdf', fn });
    // תמונה מצורפת (לא לוגו שמוטמע בגוף המייל)
    else if (p.body?.attachmentId && /^image\/(jpeg|png|webp)$/.test(mt) && (p.body.size || 0) > 30000 && (p.headers || []).some((x: any) => /content-disposition/i.test(x.name) && /^attachment/i.test(x.value))) att.push({ p, mime: mt, fn });
    else if (!fn && p.body?.data && mt === 'text/html') h += new TextDecoder().decode(un64(p.body.data));
    else if (!fn && p.body?.data && mt === 'text/plain') t += new TextDecoder().decode(un64(p.body.data));
    (p.parts || []).forEach(walk);
  };
  walk(m.payload);
  for (const a of att.slice(0, 4)) {
    if ((a.p.body.size || 0) > MAX) continue;
    const d = await gget(tok, 'messages/' + id + '/attachments/' + a.p.body.attachmentId); if (!d?.data) continue;
    out.push({ bytes: un64(d.data), mime: a.mime, role: a.mime === 'application/pdf' ? 'pdf' : 'photo', title: a.fn || 'קובץ מצורף' });
  }
  if (!pdfOnly && !out.length) {
    const head: [string, unknown][] = [['מאת', hd('from')], ['נושא', hd('subject')], ['תאריך', hd('date')]];
    if (h.trim()) {
      const bar = '<div dir="rtl" style="font:13px Arial;color:#444;border-bottom:1px solid #ccc;padding:10px;margin-bottom:10px">' + head.map(([k, v]) => '<b>' + k + ':</b> <bdi>' + String(v).replace(/</g, '&lt;') + '</bdi>').join('<br>') + '</div>';
      const c = clean(h);
      out.push(html(/<body[^>]*>/i.test(c) ? c.replace(/<body[^>]*>/i, x => x + bar) : '<!DOCTYPE html><meta charset="utf-8">' + bar + c, 'email', hd('subject') || 'המייל המקורי'));
    } else if (t.trim()) out.push(html(textPage(hd('subject'), head, t), 'email', hd('subject') || 'המייל המקורי'));
  }
  return out;
}

// ---------- הודעה מהתור ----------
async function fromInbox(row: any, total: number): Promise<F[]> {
  const p = row.payload || {}, out: F[] = [];
  for (const d of (p.pdfs || [])) { const b = un64(d); if (isPdf(b)) out.push(pdf(b)); }
  (p.images || []).forEach((i: any, n: number, a: any[]) => { if (i?.data) out.push({ bytes: un64(i.data), mime: i.mime || 'image/jpeg', role: 'photo', title: a.length > 1 ? 'צילום ' + (n + 1) : 'צילום הקבלה' }); });
  if (p.original) { const b = un64(p.original); if (isPdf(b)) out.push(pdf(b)); }       // ה-PDF הרשמי של החנות, שהטלפון הביא
  if (p.b64) {
    const b = un64(p.b64);
    if (isPdf(b)) out.push(pdf(b));
    else {
      const s = new TextDecoder().decode(b); let j: any = null; try { j = JSON.parse(s); } catch { /* */ }
      if (j) { const h = digiReceipt(j); if (h) out.push(html(h, 'page', 'הקבלה הדיגיטלית')); }
      else {
        const doc = await follow(s, String(p.url || ''));
        if (doc.pdf) out.push(pdf(un64(doc.pdf)));
        else if (doc.page && hasTotal(doc.page, total)) out.push(html(clean(doc.page), 'page', 'דף הקבלה'));
      }
    }
  }
  if (!out.length && p.kind === 'email') {
    const [a] = await sql`select * from hh.mail_accounts where source_id = ${row.source_id} and household_id = ${row.household_id} and refresh_token is not null limit 1`;
    const tok = a && p.id ? await access(a) : null;
    if (tok) out.push(...await mailFiles(tok, p.id));
    if (!out.length && p.text) out.push(html(textPage(p.subject || 'מייל', [['מאת', p.from], ['נושא', p.subject], ['תאריך', p.date]], p.text), 'email', p.subject || 'המייל המקורי'));
  }
  if (!out.length && row.kind !== 'email' && p.text) out.push(html(textPage('הודעת SMS', [['התקבלה', new Date(row.received_at).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' })]], p.text), 'text', 'הודעת ה-SMS'));
  return out;
}

// ---------- קבלות ישנות (מהגיליון הקודם): אין הודעה בתור, רק קישור ----------
async function fromLink(p: any): Promise<F[]> {
  const link = String(p.link || '');
  const accts = await sql`select a.* from hh.mail_accounts a where a.household_id = ${p.household_id} and a.refresh_token is not null order by (a.member_id = ${p.member_id}) desc nulls last`;
  const mid = link.match(/mail\.google\.com\/.*#(?:all|inbox)\/([0-9a-f]{12,})/i)?.[1];
  if (mid) { for (const a of accts) { const tok = await access(a); if (!tok) continue; const f = await mailFiles(tok, mid); if (f.length) return f; } return []; }
  if (/^https:/.test(link) && !/drive\.google|rami-levy/.test(link)) {
    const r = await fetch(link, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'Mozilla/5.0' } }).catch(() => null);
    if (r?.ok) {
      const b = new Uint8Array(await r.arrayBuffer()); if (isPdf(b)) return [pdf(b)];
      const s = new TextDecoder().decode(b); if (hasTotal(s, p.total)) return [html(clean(s), 'page', 'דף הקבלה')];
    }
    return [];
  }
  if (/^https:/.test(link) && /rami-levy/.test(link)) return [];
  if (link === 'manual' || !p.date || Number(p.total) <= 0) return [];
  // בלי קישור: מחפשים במייל לפי מספר מסמך, ואם אין – לפי הסכום המדויק ימים בודדים מסביב. רק התאמה יחידה נחשבת.
  const day = (n: number) => new Date(new Date(p.date).getTime() + n * 864e5).toISOString().slice(0, 10).replace(/-/g, '/');
  const t = Number(p.total), qs = [...(p.doc_ids || []).filter((x: string) => x.length >= 6).slice(0, 2).map((x: string) => `"${x}"`), `"${t.toFixed(2)}"`];
  for (const q of qs) for (const a of accts) {
    const tok = await access(a); if (!tok) continue;
    const l = await gget(tok, 'messages?maxResults=3&q=' + encodeURIComponent(`${q} after:${day(-3)} before:${day(5)} -in:chats -in:sent`));
    if (l?.messages?.length === 1) { const f = await mailFiles(tok, l.messages[0].id); if (f.length) return f; }
  }
  return [];
}

async function run(limit: number) {
  const deadline = Date.now() + 100_000, out: any = { saved: 0, inbox: 0, legacy: 0, removed: 0, errors: [] };
  // רכישה נמחקה → גם הקבצים שלה
  const dead = await sql`select id, path from hh.receipt_files where purchase_id is null limit 100`;
  if (dead.length) {
    const r = await fetch(`${URL_}/storage/v1/object/receipts`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + KEY, apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: dead.map((x: any) => x.path) }) });
    if (r.ok) { await sql`delete from hh.receipt_files where id = any(${sql.array(dead.map((x: any) => x.id))}::uuid[])`; out.removed = dead.length; }
  }
  const ids = await sql`select id from hh.inbox where status = 'done' and archived_at is null and archive_tries < 4 and (result ? 'purchase' or result ? 'duplicate') order by id desc limit ${limit}`;
  for (const { id } of ids) {
    if (Date.now() > deadline) return out;
    try {
      const [row] = await sql`update hh.inbox set archive_tries = archive_tries + 1 where id = ${id} returning *`;
      const [pu] = await sql`select id, total from hh.purchases where id = ${row.result.purchase || row.result.duplicate} and household_id = ${row.household_id}`;
      if (pu) for (const f of await fromInbox(row, Number(pu.total))) if (await store(row.household_id, pu.id, row.id, f)) out.saved++;
      await sql`update hh.inbox set archived_at = now() where id = ${id}`; out.inbox++;
    } catch (e) { out.errors.push(id + ': ' + String(e).slice(0, 200)); }
  }
  const old = await sql`select p.* from hh.purchases p where p.inbox_id is null and p.archive_tries < 2 and coalesce(p.link, '') not in ('manual', '') and p.link not like '%rami-levy%' and p.link not like '%drive.google%'
    and not exists (select 1 from hh.receipt_files f where f.purchase_id = p.id) order by p.date desc limit ${limit}`;
  for (const p of old) {
    if (Date.now() > deadline) return out;
    try {
      await sql`update hh.purchases set archive_tries = archive_tries + 1 where id = ${p.id}`;
      p.date = new Date(p.date).toISOString();
      for (const f of await fromLink(p)) if (await store(p.household_id, p.id, null, f)) out.saved++;
      out.legacy++;
    } catch (e) { out.errors.push(p.id + ': ' + String(e).slice(0, 200)); }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  let body: any = {}; try { body = await req.json(); } catch { /* */ }
  if (body.action === 'put') {
    const t = req.headers.get('x-put-token') || '';
    const [c] = await sql`select value from hh.config where key = 'archive_put_token'`;
    const [tok, hid, exp] = String(c?.value || '').split('|');
    if (t.length < 32 || t !== tok || !(Number(exp) > Date.now())) return json({ error: 'unauthorized' }, 401);
    const [pu] = await sql`select id from hh.purchases where household_id = ${hid} and link = ${String(body.link || '')}`;
    if (!pu) return json({ error: 'no purchase' }, 404);
    const b = un64(body.b64 || ''); if (!isPdf(b)) return json({ error: 'pdf only' }, 400);
    return json({ saved: await store(hid, pu.id, null, pdf(b)) });
  }
  const [cfg] = await sql`select value from hh.config where key = 'worker_secret'`;
  if (!cfg?.value || req.headers.get('x-worker-secret') !== cfg.value) return json({ error: 'unauthorized' }, 401);
  return json(await run(Math.min(Number(body.limit) || 15, 40)));
});
