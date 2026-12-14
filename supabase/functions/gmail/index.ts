// OBILI – חיבור Gmail ישיר מתוך האפליקציה (לכל משתמש, גנרי, אייפון ואנדרואיד).
//   POST /gmail {action:'connect'}   (משתמש מחובר) → כתובת אישור של Google
//   GET  /gmail?code=…&state=…        (חזרה מ-Google) → שומר הרשאה ומפנה לדף "חובר"
//   POST /gmail {action:'sync'}      (pg_cron, x-worker-secret) → מושך קבלות לתור hh.inbox
// הרשאה: gmail.readonly בלבד – קריאה בלבד, לא משנה נקרא/לא נקרא ולא מוחק כלום.
import postgres from 'npm:postgres@3.4.4';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 2 });
const CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') || '795590900099-6mib98vtlo3c063g2439qffscmjldb2o.apps.googleusercontent.com';
const CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') || '';
const SELF = (Deno.env.get('SUPABASE_URL') || 'https://dsolzfolmpfkthgmtjph.supabase.co') + '/functions/v1/gmail';
const APP = 'https://obili.pages.dev/';
const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const WORDS = '{קבלה חשבונית "חשבונית מס" תרומה הזמנה "אישור הזמנה" "אישור תשלום" "אישור רכישה" "דף חשבון" "פירוט חיובים" "פירוט עסקאות" receipt invoice "order confirmation" "your order" "payment received" aliexpress שובר "תו קנייה" "תו קניה" "תו שי" "גיפט קארד" "כרטיס מתנה" buyme "gift card"}';
const BASEQ = WORDS + ' -in:chats -in:sent -in:spam -in:trash';
const PER_RUN = 30;                    // הודעות חדשות לכל חשבון בכל ריצה
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const go = (u: string) => new Response(null, { status: 302, headers: { Location: u } });

// מאמתים את המשתמש מול שרת ההתחברות (לא רק מפענחים את הטוקן)
async function userId(req: Request) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return '';
  const r = await fetch((Deno.env.get('SUPABASE_URL') || '') + '/auth/v1/user', { headers: { Authorization: auth, apikey: Deno.env.get('SUPABASE_ANON_KEY') || '' } });
  if (!r.ok) return '';
  return String((await r.json()).id || '');
}
const b64url = (s: string) => { try { return new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))); } catch { return ''; } };
const strip = (h: string) => h.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

// ---------- חיבור ----------
async function connect(req: Request) {
  const uid = await userId(req);
  const [m] = uid ? await sql`select id, household_id from hh.members where user_id = ${uid} order by created_at limit 1` : [];
  if (!m) return json({ error: 'no household' }, 401);
  if (!CLIENT_SECRET) return json({ error: 'not_configured' }, 503);
  const state = crypto.randomUUID() + crypto.randomUUID().slice(0, 8);
  await sql`delete from hh.oauth_states where created_at < now() - interval '1 hour'`;
  await sql`insert into hh.oauth_states (state, member_id, household_id) values (${state}, ${m.id}, ${m.household_id})`;
  const [u] = await sql`select email from auth.users where id = ${uid}`;
  const q = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: SELF, response_type: 'code', scope: SCOPE + ' email',
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state, ...(u?.email ? { login_hint: u.email } : {}) });
  return json({ url: 'https://accounts.google.com/o/oauth2/v2/auth?' + q });
}

async function callback(url: URL) {
  const code = url.searchParams.get('code'), state = url.searchParams.get('state') || '';
  const [st] = await sql`delete from hh.oauth_states where state = ${state} and created_at > now() - interval '1 hour' returning member_id, household_id`;
  if (!st) return go(APP + 'connected.html?r=expired');
  if (!code) return go(APP + 'connected.html?r=' + (url.searchParams.get('error') === 'access_denied' ? 'denied' : 'error'));
  const tr = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: SELF, grant_type: 'authorization_code' }) }).then(r => r.json());
  if (!tr.access_token) { console.log('token error', JSON.stringify(tr)); return go(APP + 'connected.html?r=error'); }
  if (!String(tr.scope || '').includes(SCOPE)) return go(APP + 'connected.html?r=scope');   // לא סימנו את התיבה של Gmail
  const prof = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { Authorization: 'Bearer ' + tr.access_token } }).then(r => r.json());
  const email = String(prof.emailAddress || '').toLowerCase();
  if (!email) return go(APP + 'connected.html?r=error');
  const [ex] = await sql`select id, source_id, refresh_token from hh.mail_accounts where household_id = ${st.household_id} and provider = 'gmail' and email = ${email}`;
  if (ex) {
    await sql`update hh.mail_accounts set member_id = ${st.member_id}, status = 'active', last_error = null,
      refresh_token = ${tr.refresh_token || ex.refresh_token} where id = ${ex.id}`;
    await sql`update hh.sources set member_id = ${st.member_id} where id = ${ex.source_id}`;
  } else {
    const [src] = await sql`insert into hh.sources (household_id, member_id, kind, label) values (${st.household_id}, ${st.member_id}, 'gmail', ${email}) returning id`;
    await sql`insert into hh.mail_accounts (household_id, member_id, source_id, email, refresh_token) values (${st.household_id}, ${st.member_id}, ${src.id}, ${email}, ${tr.refresh_token || null})`;
  }
  // מתחילים לסרוק מיד, בלי לחכות לתזמון
  // @ts-ignore EdgeRuntime
  EdgeRuntime.waitUntil(sync().catch(e => console.log('sync after connect', e)));
  return go(APP + 'connected.html?r=ok&e=' + encodeURIComponent(email));
}

// ---------- סנכרון ----------
async function access(a: any) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: a.refresh_token, grant_type: 'refresh_token' }) }).then(r => r.json());
  if (r.access_token) return r.access_token as string;
  const reauth = r.error === 'invalid_grant' || r.error === 'unauthorized_client';
  await sql`update hh.mail_accounts set status = ${reauth ? 'needs_reauth' : 'active'}, last_error = ${JSON.stringify(r).slice(0, 300)} where id = ${a.id}`;
  return null;
}

async function gget(tok: string, path: string) {
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/' + path, { headers: { Authorization: 'Bearer ' + tok } });
  if (!r.ok) throw new Error('gmail ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return r.json();
}

function walk(part: any, out: { plain: string[]; html: string[]; pdfs: any[] }) {
  if (!part) return;
  const mt = String(part.mimeType || ''), fn = String(part.filename || '');
  if (part.body?.attachmentId && (/pdf/i.test(mt) || /\.pdf$/i.test(fn))) out.pdfs.push(part);
  else if (mt === 'text/plain' && part.body?.data && !fn) out.plain.push(b64url(part.body.data));
  else if (mt === 'text/html' && part.body?.data && !fn) out.html.push(b64url(part.body.data));
  (part.parts || []).forEach((p: any) => walk(p, out));
}

// מסמך שנשלח כקישור ("לצפייה במסמך לחץ כאן") – מורידים אותו בשרת: PDF מצורף לעיבוד, דף רגיל נשלח כתוכן הדף
async function linkedDoc(html: string, text: string) {
  if (!/מסמך|קבלה|חשבונית|invoice|receipt|document/i.test(text + html.slice(0, 20000))) return null;
  const cands: string[] = [];
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1].replace(/&amp;/g, '&'), label = strip(m[2]);
    if (!/^https?:/i.test(href) || /unsubscribe|הסרה|privacy|facebook|instagram|twitter|linkedin|whatsapp|mailto:/i.test(href + ' ' + label)) continue;
    if (/מסמך|קבלה|חשבונית|לצפי|להורד|לחץ כאן|הורדה|invoice|receipt|document|download|pdf|view/i.test(label + ' ' + href)) cands.push(href);
  }
  for (const u of [...new Set(cands)].slice(0, 3)) {
    try {
      const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) continue;
      const ct = r.headers.get('content-type') || '';
      const buf = new Uint8Array(await r.arrayBuffer());
      if (!buf.length || buf.length > 6_000_000) continue;
      const isPdf = /pdf/i.test(ct) || (buf[0] === 37 && buf[1] === 80 && buf[2] === 68 && buf[3] === 70);
      if (!isPdf && !/html|text/i.test(ct)) continue;
      let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      return { url: u, pdf: isPdf, b64: btoa(bin) };
    } catch { /* ננסה את הקישור הבא */ }
  }
  return null;
}

async function enqueue(a: any, tok: string, id: string, updateRow?: number) {
  const m = await gget(tok, 'messages/' + id + '?format=full');
  const hd = (n: string) => (m.payload?.headers || []).find((h: any) => h.name.toLowerCase() === n)?.value || '';
  const out = { plain: [] as string[], html: [] as string[], pdfs: [] as any[] };
  walk(m.payload, out);
  const pdfs: string[] = [];
  for (const p of out.pdfs.slice(0, 2)) {
    if ((p.body?.size || 0) > 6_000_000) continue;
    const att = await gget(tok, 'messages/' + id + '/attachments/' + p.body.attachmentId);
    pdfs.push(String(att.data || '').replace(/-/g, '+').replace(/_/g, '/'));
  }
  const html = out.html.join('\n');
  let text = out.plain.join('\n').trim();
  if (text.length < 80 && html) text = strip(html);
  const date = new Date(Number(m.internalDate) || Date.now()).toLocaleDateString('sv-SE', { timeZone: 'Asia/Jerusalem' });
  const payload: any = { kind: 'email', id, from: hd('from'), subject: hd('subject'), date, text: text.slice(0, 25000), pdfs };
  if (!pdfs.length) {
    const doc = await linkedDoc(html || text, text);
    if (doc) { payload.url = doc.url; if (doc.pdf) payload.pdfs = [doc.b64]; else payload.b64 = doc.b64; }
  }
  if (updateRow) await sql`update hh.inbox set payload = ${sql.json(payload)}, status = 'new', result = null where id = ${updateRow}`;
  else await sql`insert into hh.inbox (household_id, source_id, kind, payload) values (${a.household_id}, ${a.source_id}, 'email', ${sql.json(payload)})`;
}

async function syncAccount(a: any, deadline: number) {
  const tok = await access(a); if (!tok) return { email: a.email, status: 'needs_reauth' };
  let added = 0;
  const seen = async (id: string) => (await sql`insert into hh.mail_seen (account_id, msg_id) values (${a.id}, ${id}) on conflict do nothing returning 1`).length === 0;
  const take = async (ids: string[]) => {
    for (const id of ids) {
      if (added >= PER_RUN || Date.now() > deadline) return false;
      const [s] = await sql`select 1 from hh.mail_seen where account_id = ${a.id} and msg_id = ${id}`;
      if (s) continue;
      await enqueue(a, tok, id); await seen(id); added++;
    }
    return true;
  };
  // 1) חדשים (תמיד)
  const fresh = await gget(tok, 'messages?maxResults=50&q=' + encodeURIComponent(BASEQ + ' newer_than:3d'));
  await take((fresh.messages || []).map((x: any) => x.id));
  // 2) השנה האחרונה, עמוד אחרי עמוד עד שמשלים
  let token = a.backfill_token, done = a.backfill_done;
  while (!done && added < PER_RUN && Date.now() < deadline) {
    const since = new Date(a.since).toISOString().slice(0, 10).replace(/-/g, '/');
    const page = await gget(tok, 'messages?maxResults=50&q=' + encodeURIComponent(BASEQ + ' after:' + since) + (token ? '&pageToken=' + token : ''));
    const complete = await take((page.messages || []).map((x: any) => x.id));
    if (!complete) break;                       // נגמר התקציב באמצע העמוד – ממשיכים מאותו עמוד בפעם הבאה
    token = page.nextPageToken || null;
    if (!token) done = true;
  }
  await sql`update hh.mail_accounts set backfill_token = ${token}, backfill_done = ${done}, scanned = scanned + ${added},
    last_sync_at = now(), last_error = null, status = 'active' where id = ${a.id}`;
  await sql`update hh.sources set last_seen_at = now() where id = ${a.source_id}`;
  return { email: a.email, added, backfill_done: done };
}

async function sync() {
  const deadline = Date.now() + 110_000;
  const accts = await sql`select * from hh.mail_accounts where status = 'active' and refresh_token is not null order by last_sync_at nulls first`;
  const out = [];
  for (const a of accts) {
    if (Date.now() > deadline) break;
    try { out.push(await syncAccount(a, deadline)); }
    catch (e) { await sql`update hh.mail_accounts set last_error = ${String(e).slice(0, 300)} where id = ${a.id}`; out.push({ email: a.email, error: String(e) }); }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const url = new URL(req.url);
  if (req.method === 'GET' && (url.searchParams.has('state') || url.searchParams.has('code'))) return callback(url);
  let body: any = {}; try { body = await req.json(); } catch { /* */ }
  if (body.action === 'connect') return connect(req);
  if (body.action === 'refetch') {   // שליפה מחדש של מיילים שכבר בתור (למשל אחרי שיפור בחילוץ)
    const [cfg] = await sql`select value from hh.config where key = 'worker_secret'`;
    if (req.headers.get('x-worker-secret') !== cfg?.value) return json({ error: 'unauthorized' }, 401);
    const out = [];
    for (const r of await sql`select a.*, i.id as inbox_id, i.payload->>'id' as mid from hh.inbox i join hh.mail_accounts a on a.source_id = i.source_id where i.id = any(${sql.array((body.ids || []).map(Number))}::bigint[])`) {
      try { const tok = await access(r); if (tok) { await enqueue(r, tok, r.mid, Number(r.inbox_id)); out.push(r.inbox_id); } } catch (e) { out.push(String(e)); }
    }
    return json({ refetched: out });
  }
  if (body.action === 'sync') {
    const [cfg] = await sql`select value from hh.config where key = 'worker_secret'`;
    if (req.headers.get('x-worker-secret') !== cfg?.value) return json({ error: 'unauthorized' }, 401);
    if (!CLIENT_SECRET) return json({ error: 'GOOGLE_CLIENT_SECRET secret is not set' }, 500);
    return json({ synced: await sync() });
  }
  return json({ error: 'unknown' }, 400);
});
