// OBILI – התראות לטלפון (Web Push) ותג אדום על אייקון האפליקציה.
//   {action:'daily'}              (pg_cron פעם ביום) → שוברים שפג תוקפם בעוד חודש / שבועיים
//   {action:'forgot', purchase}   (process, אחרי רכישה חדשה) → "יש לכם שובר בחנות הזאת ולא השתמשתם בו"
//   {action:'receipt', purchase}  (trigger אחרי רכישה חדשה מסמס/מייל) → "🧾 קבלה חדשה" – רק לבן המשפחה שהקבלה שלו, ורק אם לא כיבה בהגדרות
//   {action:'missing', inbox, merchant} (process) → הגיעה קבלה שלא נמצא בה סכום – רק לבעל הקבלה, לפי אותה הגדרה
//   {action:'test', household}    → התראת בדיקה
// כולן מוגנות בסוד הפנימי (x-worker-secret). המפתחות (VAPID) שמורים ב-hh.config.
import postgres from 'npm:postgres@3.4.4';
import webpush from 'npm:web-push@3.6.7';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 2 });
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });
const ils = (n: number) => '₪' + (Math.round(n * 100) / 100).toLocaleString('he-IL');
const dmy = (d: string) => String(d).slice(0, 10).split('-').reverse().join('/');

let ready = false;
async function init() {
  if (ready) return;
  const cfg = Object.fromEntries((await sql`select key, value from hh.config where key like 'vapid_%'`).map((r: any) => [r.key, r.value]));
  webpush.setVapidDetails(cfg.vapid_subject, cfg.vapid_public, cfg.vapid_private);
  ready = true;
}

// כמה שוברים פגים בתוך שבועיים – המספר שמופיע בתג האדום על האייקון
async function badgeCount(hid: string) {
  const [r] = await sql`select count(*)::int n from hh.vouchers where household_id = ${hid} and coalesce(balance, face) > 0
    and expires is not null and expires between current_date and current_date + 14`;
  return r?.n || 0;
}

async function push(hid: string, msg: { title: string; body: string; url?: string; tag?: string }, member: string | null = null) {
  await init();
  const badge = await badgeCount(hid);
  const subs = member
    ? await sql`select id, endpoint, p256dh, auth from hh.push_subs where household_id = ${hid} and member_id = ${member}`
    : await sql`select id, endpoint, p256dh, auth from hh.push_subs where household_id = ${hid}`;
  let sent = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ ...msg, badge, url: msg.url || '/?v=wallet' }), { TTL: 86400 });
      await sql`update hh.push_subs set last_ok_at = now() where id = ${s.id}`; sent++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await sql`delete from hh.push_subs where id = ${s.id}`;   // המנוי בוטל בטלפון
      else console.log('push error', e?.statusCode, String(e?.body || e).slice(0, 200));
    }
  }
  return sent;
}
// כל התראה נשלחת פעם אחת בלבד
const once = async (hid: string, ref: string, kind: string) =>
  (await sql`insert into hh.notify_log (household_id, ref, kind) values (${hid}, ${ref}, ${kind}) on conflict do nothing returning id`).length > 0;

async function daily() {
  const out: any[] = [];
  const rows = await sql`select id, household_id, coalesce(title, store) name, coalesce(balance, face) bal, expires, (expires - current_date) d
    from hh.vouchers where coalesce(balance, face) > 0 and expires is not null and expires between current_date and current_date + 30 order by expires`;
  for (const v of rows) {
    const kind = v.d <= 14 ? 'exp14' : 'exp30';
    if (!(await once(v.household_id, v.id, kind))) continue;
    const when = v.d === 0 ? 'היום' : v.d === 1 ? 'מחר' : 'בעוד ' + v.d + ' ימים';
    const sent = await push(v.household_id, { title: (v.d <= 14 ? '⏰ ' : '') + 'שובר ' + v.name + ' פג ' + when,
      body: 'נשארו ' + ils(Number(v.bal)) + ' – בתוקף עד ' + dmy(v.expires) + '. כדאי לממש לפני שהכסף הולך לאיבוד.', tag: 'exp-' + v.id });
    out.push({ voucher: v.id, kind, sent });
  }
  // טלפון שהפסיק לשלוח: הקיצור נשלח בכל הודעה נכנסת, אז שקט של 3 ימים כמעט תמיד אומר שמשהו נשבר
  // (הקיצור נמחק, האוטומציה כבויה). התראה אחת לכל "שקט", עם קישור לבדיקה בכרטיס הטלפון.
  const stalled = await sql`select id, household_id, label, last_seen_at, (current_date - last_seen_at::date) d from hh.sources
    where kind = 'ios_shortcut' and last_seen_at is not null and last_seen_at < now() - interval '3 days' and last_seen_at > now() - interval '30 days'`;
  for (const s of stalled) {
    if (!(await once(s.household_id, s.id + '@' + String(s.last_seen_at).slice(0, 10), 'stall'))) continue;
    const sent = await push(s.household_id, { title: '📱 קבלות ה-SMS לא מגיעות',
      body: 'כבר ' + s.d + ' ימים לא הגיע כלום מ' + (s.label || 'הטלפון') + '. אולי הקיצור נמחק או שהאוטומציה כבויה – לחצו לבדיקה.', url: '/?v=phone', tag: 'stall-' + s.id });
    out.push({ stall: s.id, sent });
  }
  return out;
}

async function forgot(purchaseId: string) {
  const [p] = await sql`select id, household_id, merchant, total, voucher_paid, date from hh.purchases where id = ${purchaseId}`;
  if (!p || Number(p.total) <= 0 || Number(p.voucher_paid) > 0 || p.date < new Date(Date.now() - 3 * 864e5)) return { skip: true };
  const vs = await sql`select coalesce(title, store) name, coalesce(balance, face) bal from hh.vouchers v
    where household_id = ${p.household_id} and coalesce(balance, face) > 0 and (expires is null or expires >= current_date)
      and (hh.voucher_store_key(${p.merchant}) like '%' || hh.voucher_store_key(store) || '%'
        or (where_text is not null and position(hh.voucher_store_key(split_part(${p.merchant || ''}, ' ', 1)) in hh.voucher_store_key(where_text)) > 0))
    order by coalesce(balance, face) desc`;
  if (!vs.length || !(await once(p.household_id, p.id, 'forgot'))) return { skip: true };
  const tot = vs.reduce((a: number, v: any) => a + Number(v.bal), 0);
  const sent = await push(p.household_id, { title: 'שכחתם להשתמש בשובר?',
    body: 'שילמתם ' + ils(Number(p.total)) + ' ב' + p.merchant + ', ויש לכם שם ' + (vs.length === 1 ? 'שובר' : vs.length + ' שוברים') + ' עם ' + ils(tot) + '. בפעם הבאה – להציג בקופה מהארנק.',
    tag: 'forgot-' + p.id });
  return { sent };
}

const CUR: Record<string, string> = { ILS: '₪', USD: '$', EUR: '€', GBP: '£' };
async function receipt(purchaseId: string) {
  const [p] = await sql`select p.id, p.household_id, p.member_id, p.merchant, p.total, p.currency, coalesce(m.push_receipts, true) on_
    from hh.purchases p left join hh.members m on m.id = p.member_id where p.id = ${purchaseId}`;
  if (!p || !p.on_ || !p.member_id) return { skip: true };
  if (!(await once(p.household_id, p.id, 'receipt'))) return { skip: true };
  const amt = (CUR[p.currency] || (p.currency ? p.currency + ' ' : '₪')) + (Math.round(Math.abs(Number(p.total)) * 100) / 100).toLocaleString('he-IL');
  const sent = await push(p.household_id, { title: '🧾 ' + (p.merchant || 'קבלה חדשה'), body: (Number(p.total) < 0 ? 'זיכוי ' : '') + amt, url: '/', tag: 'receipt-' + p.id }, p.member_id);
  return { sent };
}

// קבלה שזוהתה אבל לא נרשמה. אם כבר יש רכישה מאותו עסק באותם ימים – הסכום ידוע, ולא מטרידים.
async function missing(inboxId: number, merchant: string) {
  const [i] = await sql`select i.id, i.household_id, s.member_id, coalesce(m.push_receipts, true) on_,
      exists (select 1 from hh.purchases p where p.household_id = i.household_id and lower(p.merchant) = lower(${merchant}) and abs(p.date - i.received_at::date) <= 3) known
    from hh.inbox i join hh.sources s on s.id = i.source_id left join hh.members m on m.id = s.member_id
    where i.id = ${inboxId} and i.received_at > now() - interval '7 days'`;
  if (!i || !i.on_ || !i.member_id || i.known) return { skip: true };
  if (!(await once(i.household_id, 'inbox-' + i.id, 'missing'))) return { skip: true };
  const sent = await push(i.household_id, { title: '🧾 קבלה בלי סכום: ' + merchant, body: 'הגיעה קבלה אבל לא הצלחנו לקרוא ממנה את הסכום, ולכן היא לא נרשמה. אפשר לצלם אותה באפליקציה.', url: '/', tag: 'missing-' + i.id }, i.member_id);
  return { sent };
}

Deno.serve(async (req) => {
  const [cfg] = await sql`select value from hh.config where key = 'worker_secret'`;
  if (req.headers.get('x-worker-secret') !== cfg?.value) return json({ error: 'unauthorized' }, 401);
  let body: any = {}; try { body = await req.json(); } catch { /* */ }
  try {
    if (body.action === 'daily') return json({ daily: await daily() });
    if (body.action === 'receipt') return json(await receipt(String(body.purchase)));
    if (body.action === 'missing') return json(await missing(Number(body.inbox), String(body.merchant || '')));
    if (body.action === 'forgot') return json(await forgot(String(body.purchase)));
    if (body.action === 'test') return json({ sent: await push(String(body.household), { title: 'OBILI', body: body.text || 'ההתראות עובדות ✓', url: '/' }) });
  } catch (e) { return json({ error: String(e) }, 500); }
  return json({ error: 'unknown' }, 400);
});
