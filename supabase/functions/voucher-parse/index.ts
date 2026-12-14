// OBILI – מילוי אוטומטי של שובר: המשתמש מדביק הודעה / מייל / קישור או מצרף צילום מסך,
// וה-AI מחזיר את כל השדות (שם, איפה מממשים, יתרה, תוקף, קוד, PIN, קישורים).
// קישורים שבטקסט נפתחים בשרת כדי לקרוא מהם פרטים (דף השובר, רשימת בתי העסק).
const GEMINI_KEY = Deno.env.get('GEMINI_API_KEY') || '';
const MODELS = ['gemini-3-flash-preview', 'gemini-flash-latest', 'gemini-2.5-flash'];
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const strip = (h: string) => h.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

async function userOk(req: Request) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  const r = await fetch((Deno.env.get('SUPABASE_URL') || '') + '/auth/v1/user', { headers: { Authorization: auth, apikey: Deno.env.get('SUPABASE_ANON_KEY') || '' } });
  return r.ok;
}

async function pages(text: string) {
  const urls = [...new Set(text.match(/https?:\/\/[^\s"'<>]+/g) || [])].slice(0, 3);
  const out: string[] = [];
  for (const u of urls) {
    try {
      const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' } });
      if (!r.ok || !/html|text/i.test(r.headers.get('content-type') || '')) continue;
      const t = strip(await r.text()).slice(0, 8000);
      if (t.length > 80) out.push('PAGE ' + u + ':\n' + t);
    } catch { /* דף שלא נפתח – ממשיכים */ }
  }
  return out.join('\n\n');
}

const PROMPT = (text: string, extra: string) => `You help an Israeli family keep their vouchers and gift cards (שוברים, תווי קנייה, גיפט קארד) in a wallet app.
From the message, the attached screenshot(s) and the linked pages, return ONLY JSON:
{
  "title": string,          // short name of the voucher as people call it, e.g. "Swish Plus", "BuyMe", "תו רמי לוי", "שובר ספארי"
  "store": string,          // where it is redeemed: one chain name, or the brand of a multi-chain gift card (e.g. "Swish Plus", "BuyMe All")
  "issuer": string | null,  // who gave / sold it, e.g. "מד״א", "אשמורת", "העבודה"
  "kind": "balance" | "item",   // balance = money value that can be used in parts; item = one product / service / entry
  "face": number | null,    // original value in ILS
  "balance": number | null, // remaining value if shown, else the face value for a new voucher
  "expires": "YYYY-MM-DD" | null,
  "code": string | null,    // voucher / card number exactly as printed
  "pin": string | null,     // PIN / CVV / security code if printed separately
  "url": string | null,     // the personal link that shows THIS voucher (to show at the checkout)
  "where_url": string | null,   // a public page that lists where it can be used, if there is one
  "where_text": string | null,  // short Hebrew summary of where it can be used: up to ~12 main chains / categories, comma separated
  "note": string | null     // one short line of important terms (e.g. "לא בתוקף במבצעי מועדון"), else null
}
Rules: never invent codes, values or dates – null when not shown. Dates in Israel are DD/MM/YYYY. "5 שנים מהרכישה" with a purchase date → compute the date.
MESSAGE:
${text || '(no text – see the screenshot)'}
${extra ? '\nLINKED PAGES:\n' + extra : ''}`;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (!(await userOk(req))) return json({ error: 'unauthorized' }, 401);
  let body: any = {}; try { body = await req.json(); } catch { /* */ }
  const text = String(body.text || '').slice(0, 15000);
  const images = (body.images || []).filter((i: any) => i && i.data).slice(0, 3);
  if (!text.trim() && !images.length) return json({ error: 'empty' }, 400);
  const parts: any[] = [{ text: PROMPT(text, await pages(text)) }];
  images.forEach((i: any) => parts.push({ inline_data: { mime_type: i.mime || 'image/jpeg', data: i.data } }));
  for (const m of MODELS) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${GEMINI_KEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } }), signal: AbortSignal.timeout(60000) }).catch(() => null);
    if (!r || !r.ok) continue;
    const out = await r.json();
    const raw = (out?.candidates?.[0]?.content?.parts || []).map((x: any) => x.text || '').join('');
    try { return json({ ok: true, voucher: JSON.parse(raw.replace(/^```json\s*|```$/g, '')) }); } catch { continue; }
  }
  return json({ error: 'busy' }, 503);
});
