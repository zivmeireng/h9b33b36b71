// סריקת קבלה מהאפליקציה: המשתמש המחובר מעלה תמונות של קבלה, והן נכנסות לתור של משק הבית שלו בלבד.
// ה-JWT נבדק על ידי Supabase (verify_jwt), וכאן רק קוראים ממנו את מזהה המשתמש.
import postgres from 'npm:postgres@3.4.4';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 2 });
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

function userId(req: Request) {
  try {
    const t = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').split('.')[1];
    const p = JSON.parse(atob(t.replace(/-/g, '+').replace(/_/g, '/')));
    return p.role === 'authenticated' ? String(p.sub) : null;
  } catch { return null; }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const uid = userId(req);
  if (!uid) return json({ error: 'sign in first' }, 401);
  const [m] = await sql`select id, household_id from hh.members where user_id = ${uid} order by created_at limit 1`;
  if (!m) return json({ error: 'no household' }, 403);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
  const images = (body.images || []).filter((i: any) => i && typeof i.data === 'string' && /^image\/(jpeg|png|webp|heic)$/.test(i.mime || 'image/jpeg')).slice(0, 8);
  const files = (body.files || []).filter((f: any) => f && typeof f.data === 'string' && f.mime === 'application/pdf').slice(0, 2);
  const isStmt = body.kind === 'statement' || body.kind === 'finance';
  const note = String(body.note || '').slice(0, isStmt ? 60000 : 1500);
  if (!images.length && !files.length && !(isStmt && note.trim())) return json({ error: 'no content' }, 400);
  if (JSON.stringify(images).length + JSON.stringify(files).length > 18_000_000) return json({ error: 'too large' }, 413);
  // אותו קובץ / אותה תמונה לא נכנסים פעמיים
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m.household_id + '|' + note.slice(0, 20000) + '|' + images.concat(files).map((x: any) => x.data.slice(0, 20000)).join('|')));
  const fp = [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
  const [dup] = await sql`select id from hh.inbox where household_id = ${m.household_id} and payload->>'_fp' = ${fp} limit 1`;
  if (dup) return json({ ok: true, duplicate: true });
  let [src] = await sql`select id from hh.sources where household_id = ${m.household_id} and member_id = ${m.id} and kind = 'app_scan' limit 1`;
  if (!src) [src] = await sql`insert into hh.sources (household_id, member_id, kind, label) values (${m.household_id}, ${m.id}, 'app_scan', 'סריקה מהאפליקציה') returning id`;
  await sql`update hh.sources set last_seen_at = now() where id = ${src.id}`;
  const [row] = await sql`insert into hh.inbox (household_id, source_id, kind, payload)
    values (${m.household_id}, ${src.id}, 'scan', ${sql.json({ kind: 'scan', doc: body.kind === 'finance' ? 'finance' : isStmt ? 'statement' : 'receipt', images, pdfs: files.map((f: any) => f.data), text: note, _fp: fp })}) returning id`;
  // מתחילים לעבד מיד (לא מחכים לסבב של כל דקה)
  const [cfg] = await sql`select value from hh.config where key = 'worker_secret'`;
  const kick = fetch(Deno.env.get('SUPABASE_URL') + '/functions/v1/process', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-worker-secret': cfg?.value || '' }, body: '{}' }).catch(() => {});
  try { (globalThis as any).EdgeRuntime?.waitUntil(kick); } catch { /* */ }
  return json({ ok: true, queued: row.id });
});
