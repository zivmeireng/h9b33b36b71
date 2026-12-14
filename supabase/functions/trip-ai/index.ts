// OBILI – שיוך רכישות לחופשה לפי הקשר (AI), לא רק לפי תאריך ומטבע.
//   {purchase}  – רכישה חדשה (מה-trigger אחרי הוספה, כשיש חופשה בטווח)
//   {trip}      – כל הרכישות בטווח של חופשה (אחרי יצירה / עריכה של חופשה)
// שיוך ידני (trip_src = 'manual') אף פעם לא משתנה.
import postgres from 'npm:postgres@3.4.4';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 2 });
const KEY = Deno.env.get('GEMINI_API_KEY') || '';
const MODELS = ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });

async function ask(prompt: string) {
  for (const m of MODELS) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(60000),
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } }),
    }).catch(() => null);
    if (!r || !r.ok) { console.log('gemini', m, r?.status, r ? (await r.text()).slice(0, 200) : 'no response'); continue; }
    const out = await r.json();
    const raw = (out?.candidates?.[0]?.content?.parts || []).map((x: any) => x.text || '').join('');
    try { return JSON.parse(raw.replace(/^```json\s*|```$/g, '')); } catch { console.log('bad json', m, raw.slice(0, 200)); continue; }
  }
  return null;
}

// כל הרכישות שמועמדות (בטווח של חופשה כלשהי), בקבוצות של עד 25 בקריאה אחת
async function classify(hid: string, ids: string[]) {
  const trips = await sql`select id, name, start_date::text s, end_date::text e, currency from hh.trips where household_id = ${hid}`;
  if (!trips.length || !ids.length) return 0;
  const ps = await sql`select p.id, p.date::text d, p.merchant, p.total, p.currency, p.category, p.doc_kind, p.trip_id, p.trip_src,
      left(coalesce(i.payload->>'subject','') || ' ' || coalesce(i.payload->>'text',''), 600) ctx,
      (select string_agg(it.name, ', ') from (select name from hh.items where purchase_id = p.id limit 12) it) items
    from hh.purchases p left join hh.inbox i on i.id = p.inbox_id where p.id = any(${sql.array(ids)}::uuid[]) and p.total > 0`;
  let n = 0;
  for (let k = 0; k < ps.length; k += 20) {
    const batch = ps.slice(k, k + 20);
    const prompt = `An Israeli household tracks spending per vacation. Decide for EACH purchase whether it is part of one of these trips.
Trips: ${JSON.stringify(trips.map((t: any) => ({ id: t.id, name: t.name, from: t.s, to: t.e, currency: t.currency })))}
A purchase belongs to a trip when it was spent FOR the trip or DURING it: flights, lodging, car rental, travel insurance, eSIM, taxi / parking / train to or from the airport,
duty free, restaurants, attractions, shopping and groceries at the destination, Shabbat meals booked there, bookings made in advance for it.
It does NOT belong when it is ordinary home life that happened on those days: Israeli supermarket / pharmacy at home, bills, subscriptions, online orders shipped home,
kindergarten, donations – unless the content clearly ties it to the trip.
Use everything: merchant, items, category, currency, place / address / country in the text, and the date relative to the trip.
Return ONLY JSON: {"decisions":[{"id": purchase id, "trip": trip id or null, "why": short Hebrew reason}]}
Purchases: ${JSON.stringify(batch.map((p: any) => ({ id: p.id, date: p.d, merchant: p.merchant, total: Number(p.total), currency: p.currency, category: p.category, kind: p.doc_kind, items: p.items, text: (p.ctx || '').replace(/\s+/g, ' ').trim() })))}`;
    const r = await ask(prompt);
    for (const dcs of (r?.decisions || [])) {
      const p = batch.find((x: any) => x.id === dcs.id); if (!p || p.trip_src === 'manual') continue;
      const tid = trips.some((t: any) => t.id === dcs.trip) ? dcs.trip : null;
      await sql`update hh.purchases set trip_id = ${tid}, trip_src = 'ai', trip_why = ${String(dcs.why || '').slice(0, 200)} where id = ${p.id} and trip_src is distinct from 'manual'`;
      n++;
    }
  }
  return n;
}

Deno.serve(async (req) => {
  const [cfg] = await sql`select value from hh.config where key = 'worker_secret'`;
  if (req.headers.get('x-worker-secret') !== cfg?.value) return json({ error: 'unauthorized' }, 401);
  let b: any = {}; try { b = await req.json(); } catch { /* */ }
  try {
    if (b.purchase) {
      await new Promise(r => setTimeout(r, 6000));   // המוצרים נכתבים רגע אחרי הרכישה
      const [p] = await sql`select household_id from hh.purchases where id = ${b.purchase}`;
      if (!p) return json({ skip: true });
      return json({ done: await classify(p.household_id, [b.purchase]) });
    }
    if (b.trip) {
      const [t] = await sql`select household_id, start_date, end_date from hh.trips where id = ${b.trip}`;
      if (!t) return json({ skip: true });
      const ids = (await sql`select id from hh.purchases where household_id = ${t.household_id} and total > 0
        and date between ${t.start_date}::date - 90 and ${t.end_date}::date + 2 and trip_src is distinct from 'manual'`).map((r: any) => r.id);
      return json({ done: await classify(t.household_id, ids), of: ids.length });
    }
  } catch (e) { return json({ error: String(e) }, 500); }
  return json({ error: 'unknown' }, 400);
});
