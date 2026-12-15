// מנוע עיבוד: קורא מהתור (hh.inbox), מחלץ קבלה עם Gemini, ושומר אצל משק הבית של ההודעה בלבד.
// מופעל כל דקה על ידי pg_cron, עם סוד פנימי (hh.config.worker_secret).
import postgres from 'npm:postgres@3.4.4';
import { follow } from './follow.ts';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 2 });
const GEMINI_KEY = Deno.env.get('GEMINI_API_KEY') || '';
const MODELS = ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
// צילומי קבלות: רק מודלים חזקים בקריאת עברית מתמונה. המודלים הקלים ממציאים שמות מוצרים – אם כולם עמוסים, הקבלה חוזרת לתור.
const PHOTO_MODELS = ['gemini-3-flash-preview', 'gemini-flash-latest', 'gemini-3.5-flash', 'gemini-3.8-flash'];
const CATEGORIES = ['מזון', 'אלכוהול', 'ניקיון ובית', 'ביגוד והנעלה', 'צעצועים ומשחקים', 'בריאות ופארם', 'תשמישי קדושה',
  'אלקטרוניקה', 'כלי בית וריהוט', 'תחבורה ודלק', 'מסעדות ובתי קפה', 'בילוי ופנאי', 'חינוך', 'מנויים ושירותים', 'דיור וחשבונות', 'תרומה', 'אחר'];
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });

const PROMPT = (text: string) => `You are a receipt parser for an Israeli household. Analyze the message (and attached PDF or photo if any).
Return ONLY JSON:
{
  "type": "purchase" | "refund" | "donation" | "statement" | "charge_alert" | "unclear" | "not_receipt",
  "reason": string,
  "merchant": string,
  "date": "YYYY-MM-DD" | null,
  "total": number | null,
  "currency": "ILS" | "USD" | "EUR" | ...,
  "category": one of ${JSON.stringify(CATEGORIES)},
  "receipt_number": string | null,   // the unique number of THIS document (invoice / receipt / ticket number)
  "doc_kind": "order_confirmation" | "invoice" | "receipt" | "payment_confirmation" | "ticket" | "other",
  "ids": string[],               // EVERY number of THIS document: order, invoice, receipt, transaction, confirmation. NOT customer / account / contract / ID (ת.ז) / company (ח.פ, ע.מ) / phone numbers
  "needs_review": boolean,
  "voucher_paid": number,        // part of THIS total paid with prepaid shopping vouchers / gift cards (תו קנייה, תווי שי, שובר, גיפט קארד, כרטיס מתנה, BuyMe, Multipass, תו זהב) according to the payment-methods section. 0 if none
  "voucher_face": number,        // when THIS purchase is buying shopping vouchers / gift cards: their total face value (e.g. 3 vouchers "בשווי 300" = 900). 0 otherwise
  "vouchers": [{ "store": string, "code": string | null, "url": string | null, "face": number, "expires": "YYYY-MM-DD" | null }],  // one entry per voucher / gift card bought in THIS purchase (store = where it is redeemed, e.g. "רמי לוי"); [] otherwise
  "donation": { "organization": string, "section46": boolean, "reported_to_tax_authority": boolean } | null,
  "items": [{ "name": string, "normalized": string, "category": one of the categories, "subcategory": string,
    "for_whom": "ילדים" | "תינוקות" | "נשים" | "גברים" | "בית" | "לא ידוע",
    "quantity": number, "unit": "יח׳" | "ק״ג" | "ליטר" | "חבילה", "total_price": number, "pack_size": number,
    "line_date": "YYYY-MM-DD" | null }]
}
Rules:
- Decide only by content, never by sender name.
- "charge_alert": a bank/credit-card message that only reports a charge (amount + business), no itemised receipt.
- "refund": cancellation / credit note; total is the positive refunded amount.
- "unclear": looks like a payment but amount/details are missing.
- "not_receipt": marketing, shipping updates without prices, OTP codes, anything that is not a completed payment.
- Follow-up messages about an order that was already placed are "not_receipt" even when they repeat the items and the total: requests to write a review or rate the order ("איך הלך?", "כתבו ביקורת", "rate your order"), shipping / delivery / "your package arrived" updates, return-window or reminder emails. Only the original order confirmation, receipt or invoice counts as the purchase.
- "donation" ONLY when the document says it is a donation (תרומה / קבלה על תרומה / סעיף 46). Buying goods from a nonprofit shop is a purchase.
- Statements: every charge line in items with name = merchant, total_price = amount, line_date.
- section46 = true ONLY if the document itself says the institution is approved under סעיף 46. reported_to_tax_authority = true ONLY if it explicitly says the donation was reported to רשות המסים or shows a report number.
- A membership fee, a ticket, clothing or goods bought from a nonprofit are a purchase, not a donation.
- Category "מסעדות ובתי קפה" only for restaurants, cafés and prepared-food delivery. Alcoholic drinks (wine, beer, spirits) and liquor / wine shops are "אלכוהול" – also as the item category when bought in a supermarket. A supermarket, bakery or butcher is "מזון".
- Category "דיור וחשבונות" for home bills: ארנונה / municipality payments, electricity, water, gas, ועד בית, rent and mortgage.
- Free orders and benefits (total 0 – free tickets, birthday gifts, coupons), service or inspection reports without a charge, insurance policy documents and plain account notices are "not_receipt".
- When the message only says the receipt / invoice is at a link and the linked page or PDF is provided below, read the amount and items from it.
- Tickets and other per-person documents (flight / train / show tickets, one email per passenger) are each a separate purchase with their own price, even when several share one booking code (PNR / order): receipt_number = the ticket number, doc_kind = "ticket", the shared booking code goes in ids.
- Shopping vouchers / gift cards bought for a store (e.g. "תו קניה בשווי 300 ש\"ח לרשת רמי לוי" from a consumer club) are a purchase: total = the price paid, voucher_face = the face value, category = the category of the store they are for (supermarket = "מזון"). List every single voucher in "vouchers" with its own code / link exactly as printed (a code listed twice in the email is still one voucher).
- A gift card received as a present (BuyMe, תו שי from work) with no payment is not a purchase: type "not_receipt", but still fill "vouchers" so it is added to the household's voucher wallet.
- voucher_paid: read the payment methods (אמצעי תשלום / אופן תשלום / תשלום ב-) of the receipt. Sum only the lines paid with vouchers / gift cards; credit card, cash, bit and change are not vouchers. Never guess – 0 when the payment methods are not shown.
- Never invent items or numbers.
__KNOWN__
MESSAGE:
${text}`;

const PHOTO_PROMPT = `You read photos of paper receipts for an Israeli household. The receipt is usually in Hebrew (right-to-left). Work in two steps.

STEP 1 – read. Transcribe the receipt into "transcript": every printed line, top to bottom, exactly as printed (Hebrew stays Hebrew, numbers exactly as printed). Do not translate, guess or skip lines.
STEP 2 – structure. Fill the other fields ONLY from what you wrote in "transcript".

Return ONLY JSON:
{
  "transcript": string,
  "type": "purchase" | "donation" | "unclear" | "not_receipt",
  "reason": string,              // one short Hebrew sentence, only when type = unclear
  "merchant": string | null,     // the business name printed at the top of the receipt (the big header line, usually near ח.פ./ע.מ./עוסק מורשה). Copy it as printed. Never a category, a product or a guess.
  "date": "YYYY-MM-DD" | null,   // printed purchase date (Israeli receipts print DD/MM/YY)
  "total": number | null,        // the final amount paid (סה"כ / לתשלום / total), not VAT and not a subtotal
  "currency": "ILS" | "USD" | ...,
  "category": one of ${JSON.stringify(CATEGORIES)},
  "receipt_number": string | null,
  "ids": string[],               // every reference number printed (receipt, invoice, transaction)
  "needs_review": boolean,
  "voucher_paid": number,        // part of the total paid with shopping vouchers / gift cards (תו קנייה, תו שי, שובר, גיפט קארד) per the printed payment lines. 0 if none or not printed
  "donation": { "organization": string, "section46": boolean, "reported_to_tax_authority": boolean, "report_number": string | null } | null,
  "items": [{
    "name": string,              // product name exactly as printed
    "normalized": string,        // short generic Hebrew name, singular, e.g. "חלב", "ביצים", "נייר טואלט", "חזה עוף"
    "category": one of ${JSON.stringify(CATEGORIES)},
    "subcategory": string,       // e.g. "מוצרי חלב", "ירקות", "חטיפים", "מוצרי ניקיון"
    "for_whom": "ילדים" | "תינוקות" | "נשים" | "גברים" | "בית" | "לא ידוע",
    "quantity": number,          // packages bought, or kg when sold by weight (e.g. "0.536 x 14.90" → 0.536, unit ק״ג)
    "unit": "יח׳" | "ק״ג" | "ליטר" | "חבילה",
    "unit_price": number | null,
    "total_price": number,       // the line amount as printed
    "pack_size": number          // units inside one package if printed (e.g. 12 eggs, 32 rolls), else 1
  }]
}
Rules:
- One item per product line. A quantity/weight line printed next to or under a product belongs to that product, it is not a separate item.
- Discount lines (הנחה, מבצע, with a minus) are separate items with a negative total_price.
- Ignore payment lines (cash, credit card, change, VAT, points, club) – they are not items.
- Check: the sum of item total_price should equal total (±1). If it does not, re-read the lines; if still different, set needs_review = true.
- If the photo is too blurry to read the total, type = "unclear" and say why in reason. If the merchant name cannot be read, merchant = null and needs_review = true.
- Donation receipts (קבלה על תרומה, סעיף 46) = donation, category "תרומה".
- The photo may be rotated (sideways or upside down): read the text in its correct orientation before transcribing.
- Several photos can be parts of ONE long receipt, photographed top to bottom. Join them into one transcript in order. Consecutive parts often overlap: lines at the bottom of one photo that appear again at the top of the next (same text, same price) are written and counted only once. Return one receipt.
- section46 = true ONLY if the document itself says the institution is approved under סעיף 46. reported_to_tax_authority = true ONLY if it explicitly says the donation was reported to רשות המסים or shows a report number.
- A membership fee, a ticket, clothing or goods bought from a nonprofit are a purchase, not a donation.
- Category "מסעדות ובתי קפה" only for restaurants, cafés and prepared-food delivery. Alcoholic drinks (wine, beer, spirits) and liquor / wine shops are "אלכוהול" – also as the item category when bought in a supermarket. A supermarket, bakery or butcher is "מזון".
- currency: read it from the receipt itself – € / EUR, $ / USD, £ / GBP, or a foreign address / VAT number (e.g. Cyprus, Greece) means that currency. ILS only for Israeli receipts (₪, ש"ח, Israeli address or ח.פ).
- date: copy the printed year exactly; if the year is printed with 2 digits (26), it is 20xx.
- Never invent text, items or numbers that are not printed.
`;

// תלוש שכר / צילום או קובץ מהבנק – הכנסות ותנועות שאינן קבלות (משכורת, ביט, הוראות קבע, משיכת מזומן, תשלום כרטיס אשראי)
const FIN_PROMPT = `You read Israeli household finance documents: a payslip (תלוש שכר) or a bank account statement / screenshot of the bank app (עובר ושב). Hebrew, right-to-left.
Return ONLY JSON:
{
  "doc": "payslip" | "bank" | "other",
  "account": string | null,              // bank + last digits of the account if shown, e.g. "לאומי 1234"
  "payslip": { "employer": string, "person": string | null, "month": "YYYY-MM", "gross": number, "net": number, "pay_date": "YYYY-MM-DD" | null } | null,
  "lines": [{                            // bank only: EVERY transaction line shown, none invented
    "date": "YYYY-MM-DD",
    "description": string,               // exactly as printed
    "amount": number,                    // positive number
    "direction": "in" | "out",           // in = credit / זכות / money received; out = debit / חובה / money paid
    "kind": "salary" | "benefit" | "refund" | "transfer_in" | "card_bill" | "transfer_out" | "standing_order" | "cash" | "check" | "fee" | "bit" | "loan" | "savings" | "other",
    "category": string                   // for money out: one of ${JSON.stringify(CATEGORIES)}; for money in: "משכורת" | "קצבאות" | "החזרים" | "העברות" | "אחר"
  }]
}
Rules:
- payslip: net = the amount actually paid (נטו לתשלום / סכום בבנק), gross = ברוטו. month = the salary month.
- card_bill = a credit-card company charge (ישראכרט, מקס, כאל, ויזה, אמריקן אקספרס, לאומי קארד, דיינרס) – the monthly card bill.
- benefit = ביטוח לאומי / קצבת ילדים / מענק. salary = משכורת from an employer.
- savings = deposit to savings / investment / פיקדון / קרן השתלמות; loan = הלוואה payment.
- Ignore balance columns (יתרה) and totals – only real transactions.
- If the image shows dates without a year, use the year printed elsewhere on the page; if none, null is not allowed – use the most recent past date.
- Never invent lines or numbers.
`;

async function geminiFin(text: string, pdfs: string[], images: { mime: string, data: string }[]) {
  const parts: any[] = [{ text: FIN_PROMPT + (text.trim() ? '\n\nFILE CONTENT / NOTE:\n' + text.slice(0, 60000) : '') }];
  pdfs.slice(0, 2).forEach(d => parts.push({ inline_data: { mime_type: 'application/pdf', data: d } }));
  images.slice(0, 8).forEach(i => parts.push({ inline_data: { mime_type: i.mime || 'image/jpeg', data: i.data } }));
  const body = JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } });
  let last = '';
  for (const m of PHOTO_MODELS) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${GEMINI_KEY}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(90000) }).catch(e => ({ status: 504, ok: false, text: async () => String(e) } as any));
    if (r.status === 429 || r.status >= 500 || r.status === 404) { last = `${m} ${r.status}`; continue; }
    if (!r.ok) throw new Error(`gemini ${r.status} ${(await r.text()).slice(0, 200)}`);
    const out = await r.json();
    const raw = (out?.candidates?.[0]?.content?.parts || []).map((x: any) => x.text || '').join('') || '{}';
    try { return JSON.parse(raw.replace(/^```json\s*|```$/g, '')); } catch { last = `${m} bad json`; continue; }
  }
  throw new Error('gemini busy: ' + last);
}

async function finance(row: any, p: any) {
  const { pdfs, images } = await material({ ...p, text: '' });
  const d = await geminiFin(String(p.text || ''), pdfs, images);
  const [src] = await sql`select member_id from hh.sources where id = ${row.source_id}`;
  const member = src?.member_id ?? null, hid = row.household_id;
  const isDay = (x: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
  let added = 0, linked = 0, skipped = 0;
  const put = async (date: string, desc: string, amount: number, kind: string, category: string | null, source: string, meta: any) => {
    // אותה הכנסה מתלוש ומהבנק (או צילום שהועלה פעמיים) – לא נכנסת פעמיים
    const [same] = await sql`select id from hh.transactions where household_id = ${hid} and abs(amount - ${amount}) <= 2 and abs(date - ${date}::date) <= 10
      and sign(amount) = sign(${amount}::numeric) and (source <> ${source} or (date = ${date}::date and amount = ${amount})) limit 1`;
    if (same) { skipped++; return; }
    // הוצאה שכבר רשומה כקבלה (חשבון חשמל, ארנונה) – נשמרת מקושרת ולא נספרת שוב
    let pid: string | null = null;
    if (amount < 0 && kind === 'expense') {
      const [pu] = await sql`select id from hh.purchases where household_id = ${hid} and abs(coalesce(total_ils, total) - ${-amount}) <= 1 and abs(date - ${date}::date) <= 6
        and not exists (select 1 from hh.transactions t where t.purchase_id = purchases.id) order by abs(date - ${date}::date) limit 1`;
      if (pu) { pid = pu.id; linked++; }
    }
    const r = await sql`insert into hh.transactions (household_id, member_id, inbox_id, date, description, amount, kind, category, source, account, purchase_id, meta)
      values (${hid}, ${member}, ${row.id}, ${date}, ${desc}, ${amount}, ${kind}, ${category}, ${source}, ${d.account || null}, ${pid}, ${sql.json(meta || {})})
      on conflict do nothing returning id`;
    if (r.length) added++; else skipped++;
  };
  if (d.doc === 'payslip' && d.payslip && num(d.payslip.net) > 0) {
    const ps = d.payslip;
    const m = /^\d{4}-\d{2}$/.test(ps.month || '') ? ps.month : new Date(row.received_at).toISOString().slice(0, 7);
    const date = isDay(ps.pay_date) ? ps.pay_date : new Date(new Date(m + '-01').getFullYear(), new Date(m + '-01').getMonth() + 1, 1).toISOString().slice(0, 10);
    await put(date, 'משכורת – ' + (ps.employer || '') + (ps.person ? ' (' + ps.person + ')' : ''), Math.abs(num(ps.net)), 'income', 'משכורת', 'payslip', { gross: num(ps.gross), month: m });
  } else if (d.doc === 'bank') {
    const KIND: Record<string, string> = { card_bill: 'transfer', savings: 'transfer', refund: 'refund' };
    for (const l of (d.lines || [])) {
      if (!isDay(l.date) || !(num(l.amount) > 0)) continue;
      const out = l.direction === 'out', amt = Math.abs(num(l.amount)) * (out ? -1 : 1);
      const kind = KIND[l.kind] || (out ? 'expense' : 'income');
      const cat = out ? (CATEGORIES.includes(l.category) ? l.category : (l.kind === 'card_bill' ? 'כרטיס אשראי' : 'אחר')) : (l.category || 'אחר');
      await put(l.date, String(l.description || '').slice(0, 200), amt, kind, cat, 'bank', { kind: l.kind });
    }
  } else return { status: 'skipped', result: { why: 'not_finance', doc: d.doc } };
  return { status: 'done', result: { finance: d.doc, added, linked, skipped } };
}

// שמות עסקים שכבר קיימים אצל משק הבית – כדי שאותו עסק לא יופיע בשני שמות (נקסט / Next)
async function knownNote(hid: string) {
  const rows = await sql`select merchant from hh.purchases where household_id = ${hid} and merchant is not null group by merchant order by count(*) desc limit 150`;
  const list = rows.map((r: any) => r.merchant).join(' | ');
  return list ? `Businesses already in this household's records: ${list}. If this business is one of them (even when written in another language or spelling, e.g. נקסט = Next), return exactly that existing name.\n` : '';
}

async function gemini(text: string, pdfs: string[], images: { mime: string, data: string }[] = [], known = '') {
  const photo = images.length > 0 && !/^Credit card monthly statement/.test(text);
  const parts: any[] = [{ text: photo ? PHOTO_PROMPT + known + (text.replace(/^Photo of a paper receipt[^\n]*\n*/, '').trim() ? '\n\nNote from the user: ' + text.replace(/^Photo of a paper receipt[^\n]*\n*/, '').slice(0, 1500) : '') : PROMPT(text).replace('__KNOWN__', known) }];
  pdfs.slice(0, 2).forEach(d => parts.push({ inline_data: { mime_type: 'application/pdf', data: d } }));
  images.slice(0, 8).forEach(i => parts.push({ inline_data: { mime_type: i.mime || 'image/jpeg', data: i.data } }));
  const body = JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } });
  let last = '';
  for (const m of (images.length ? PHOTO_MODELS : MODELS)) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${GEMINI_KEY}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(70000) }).catch(e => ({ status: 504, ok: false, text: async () => String(e), json: async () => ({}) } as any));
    if (r.status === 429 || r.status >= 500 || r.status === 404) { last = `${m} ${r.status}`; continue; }
    if (r.status === 400 && (pdfs.length || images.length)) {
      // קובץ שלא נפתח (למשל PDF מוגן בסיסמה) – ממשיכים לפי הטקסט בלבד
      return gemini(text + '\n\n(The attached file could not be opened.)', [], [], known);
    }
    if (!r.ok) throw new Error(`gemini ${r.status} ${(await r.text()).slice(0, 200)}`);
    const out = await r.json();
    const raw = (out?.candidates?.[0]?.content?.parts || []).map((x: any) => x.text || '').join('') || '{}';
    let d: any;
    try { d = JSON.parse(raw.replace(/^```json\s*|```$/g, '')); } catch { last = `${m} bad json`; continue; }   // תשובה פגומה – מנסים את המודל הבא
    if (d && typeof d === 'object') { delete d.transcript; d._model = m; }
    return d;
  }
  throw new Error('gemini busy: ' + last);
}

// ת.ז / ח.פ / ע.מ (9 ספרות עם ספרת ביקורת) מזהים אדם או עסק – לא מסמך, ולכן לא משמשים לזיהוי כפילויות
const isIsraeliId = (x: string) => /^\d{8,9}$/.test(x) && x.padStart(9, '0').split('').reduce((s, c, i) => { const v = +c * (i % 2 + 1); return s + (v > 9 ? v - 9 : v); }, 0) % 10 === 0;
// מספרי מסמך: בלי אפסים מובילים (028827781 = 28827781)
const normIds = (a: unknown[]) => [...new Set(a.map(x => String(x ?? '').replace(/[^0-9A-Za-z]/g, '').toUpperCase().replace(/^0+(?=\d{4})/, '')).filter(x => x.length >= 4 && !isIsraeliId(x)))];
const num = (x: unknown) => { const n = Number(String(x ?? '').replace(/[^\d.-]/g, '')); return isFinite(n) ? n : 0; };
const strip = (h: string) => h.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');

// "היום 27/11" בלי שנה: אם השנה לא מופיעה בטקסט – השנה של קבלת ההודעה (ואם יוצא בעתיד – השנה הקודמת)
function fixDates(d: any, text: string, received: string) {
  if (!d) return;
  const ref = new Date(received || Date.now()), ry = ref.getFullYear();
  const fix = (s: any) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return s;
    const y = String(s).slice(0, 4);
    if (y === String(ry) || text.includes(y)) return s;
    let out = ry + String(s).slice(4);
    if (new Date(out).getTime() > ref.getTime() + 2 * 86400000) out = (ry - 1) + String(s).slice(4);
    return out;
  };
  d.date = fix(d.date);
  (d.items || []).forEach((it: any) => { if (it.line_date) it.line_date = fix(it.line_date); });
}

async function fxRate(cur: string, day: string) {
  cur = (cur || 'ILS').toUpperCase(); if (cur === 'ILS' || cur === 'NIS') return 1;
  const [c] = await sql`select rate from hh.fx where cur = ${cur} and day = ${day}`;
  if (c) return Number(c.rate);
  try {
    const r = await (await fetch(`https://api.frankfurter.app/${day}?from=${cur}&to=ILS`)).json();
    const rate = r?.rates?.ILS; if (!rate) return null;
    await sql`insert into hh.fx (cur, day, rate) values (${cur}, ${day}, ${rate}) on conflict do nothing`;
    return rate;
  } catch { return null; }
}

// בונה טקסט + PDFים מתוך ההודעה (סמס / מייל / התראה)
async function material(p: any) {
  const pdfs: string[] = [...(p.pdfs || [])];
  let page = '';
  if (p.b64) {
    const bytes = Uint8Array.from(atob(String(p.b64).replace(/\s/g, '')), c => c.charCodeAt(0));
    if (bytes[0] === 37 && bytes[1] === 80 && bytes[2] === 68 && bytes[3] === 70) pdfs.push(String(p.b64).replace(/\s/g, ''));
    else {
      const doc = await follow(new TextDecoder().decode(bytes), String(p.url || ''));   // דף ביניים שמפנה ב-JS למסמך
      if (doc.pdf) pdfs.push(doc.pdf); else page = doc.page || '';
    }
  }
  const images = (p.images || []).filter((i: any) => i && i.data);
  const head = p.doc === 'statement' ? 'Credit card monthly statement uploaded by the user (PDF / photo / spreadsheet CSV). Return type "statement": merchant = card company or bank, and EVERY charge line in items (name = business, total_price = charged amount in ILS, line_date).\n\n' : p.kind === 'scan' ? 'Photo of a paper receipt taken by the user (one or more pages). Treat it as a completed purchase unless it clearly is not.\n\n' : p.kind === 'email' ? `From: ${p.from}\nSubject: ${p.subject}\nDate: ${p.date}\n\n` : '';
  const text = head + String(p.text || '').slice(0, p.doc === 'statement' ? 60000 : 25000) + (page ? '\n\nLinked page content:\n' + strip(page).slice(0, 25000) : '');
  return { text, pdfs, images };
}

// ארנק שוברים: כל תו / גיפט קארד שנקנה (או התקבל במתנה) נשמר עם הקוד, הקישור, השווי והתוקף
async function addVouchers(row: any, d: any, purchaseId: string | null, day: string, paid: number) {
  const list = (Array.isArray(d.vouchers) ? d.vouchers : []).filter((v: any) => v && num(v.face) > 0);
  if (!list.length) return 0;
  const [src] = await sql`select member_id from hh.sources where id = ${row.source_id}`;
  let n = 0;
  for (const v of list) {
    const code = v.code ? String(v.code).trim() : null;
    const exp = /^\d{4}-\d{2}-\d{2}$/.test(v.expires || '') ? v.expires : null;
    const r = await sql`insert into hh.vouchers (household_id, purchase_id, member_id, store, issuer, code, url, face, cost, balance, balance_at, balance_src, expires, created_at)
      values (${row.household_id}, ${purchaseId}, ${src?.member_id ?? null}, ${String(v.store || d.merchant || 'שובר').trim()}, ${d.merchant || null}, ${code}, ${v.url || null},
        ${num(v.face)}, ${paid > 0 ? Math.round(paid / list.length * 100) / 100 : 0}, ${num(v.face)}, now(), 'purchase', ${exp}, ${day})
      on conflict do nothing returning id`;
    n += r.length;
  }
  return n;
}

// קבלה ודאית (תרומה / מסמך מסוג קבלה) שלא נמצא בה סכום לא נעלמת בשקט – התראה לבעל הקבלה. notify מסנן כפולות ומי שכיבה התראות.
async function alertMissing(row: any, d: any) {
  if (row.kind === 'scan' || !d?.merchant || !(d.type === 'donation' || d.donation || d.doc_kind === 'receipt')) return;
  try {
    const [cfg] = await sql`select value from hh.config where key = 'worker_secret'`;
    await fetch(Deno.env.get('SUPABASE_URL') + '/functions/v1/notify', { method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', 'x-worker-secret': cfg?.value || '' },
      body: JSON.stringify({ action: 'missing', inbox: Number(row.id), merchant: String(d.merchant).slice(0, 80) }) });
  } catch (e) { console.log('missing alert', String(e)); }
}

// הקבלה הגיעה אחרי אישור התשלום: הרכישה כבר רשומה, אבל פרטי סעיף 46 והדיווח מופיעים רק בקבלה – משלימים אותם. רק מ"לא" ל"כן", אף פעם לא להפך.
async function mergeDonation(row: any, d: any, dupId: string) {
  if (d.type !== 'donation' || !(d.donation?.section46 || d.donation?.reported_to_tax_authority)) return;
  await sql`update hh.donations set section46 = case when ${!!d.donation?.section46} then 'כן' else section46 end,
      reported = case when ${!!d.donation?.reported_to_tax_authority} then 'כן' else reported end
    where id = (select n.id from hh.donations n join hh.purchases p on p.id = ${dupId} and p.household_id = n.household_id
      where n.household_id = ${row.household_id} and n.total = p.total and abs(n.date - p.date) <= 3
        and lower(n.org) in (lower(coalesce(p.merchant, '')), lower(${d.donation?.organization || d.merchant || ''}))
      order by abs(n.date - p.date), n.created_at desc limit 1)`;
}

async function handle(row: any) {
  const p = row.payload || {};
  if (!String(p.text || p.subject || '').trim() && !p.b64 && !(p.pdfs || []).length && !(p.images || []).length) return { status: 'skipped', result: { why: 'empty' } };
  if (/(קוד|code)[^0-9]{0,20}\d{4,8}/i.test(String(p.text || '')) && String(p.text || '').length < 200) return { status: 'skipped', result: { why: 'otp' } };
  if (p.doc === 'finance') return await finance(row, p);
  const { text, pdfs, images } = await material(p);
  // בלי "לבדיקה": מה שאין בו סכום ודאי מסומן כמדולג, והמשתמש לא צריך לאשר כלום. רק צילום שלא נקרא חוזר אליו מיד כדי לצלם שוב.
  const hold = (result: any) => ({ status: row.kind === 'scan' ? 'review' : 'skipped', result: { ...result, why: result?.why || 'no_amount' } });
  if (p.blocked && !pdfs.length && !images.length) return hold({ reason: 'האתר חוסם הורדה אוטומטית' });
  const d = await gemini(text, pdfs, images, await knownNote(row.household_id).catch(() => ''));
  if (!pdfs.length && !images.length) fixDates(d, text, row.received_at);   // במסמך מצורף השנה כתובה בו
  else if (images.length && d && /^\d{4}-\d{2}-\d{2}$/.test(d.date || '')) {
    // צילום קבלה: הקבלה צולמה עכשיו – תאריך של יותר משנה אחורה הוא כמעט תמיד שנה שנקראה לא נכון (2023 במקום 2026)
    const rec = new Date(row.received_at), dd = new Date(d.date);
    if ((rec.getTime() - dd.getTime()) / 864e5 > 300) { const fx = rec.getFullYear() + d.date.slice(4); d.date = new Date(fx) <= new Date(rec.getTime() + 2 * 864e5) ? fx : (rec.getFullYear() - 1) + d.date.slice(4); }
  }
  if (d && d.type === 'not_receipt' && Array.isArray(d.vouchers) && d.vouchers.length) {
    const added = await addVouchers(row, d, null, new Date(row.received_at).toISOString().slice(0, 10), 0);
    return { status: added ? 'done' : 'skipped', result: { ...d, vouchers_added: added } };
  }
  if (!d || d.type === 'not_receipt') return { status: 'skipped', result: d };
  if (d.type === 'unclear' || (!num(d.total) && d.type !== 'statement')) { await alertMissing(row, d); return hold(d); }

  const day = /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? d.date : new Date(row.received_at).toISOString().slice(0, 10);
  const [src] = await sql`select member_id from hh.sources where id = ${row.source_id}`;
  const member = src?.member_id ?? null;
  const cur = (d.currency || 'ILS').toUpperCase();

  if (d.type === 'charge_alert' || d.type === 'statement') {
    const lines = d.type === 'charge_alert' ? [{ name: d.merchant, total_price: d.total, line_date: day }] : (d.items || []);
    for (const l of lines) {
      const ld = /^\d{4}-\d{2}-\d{2}$/.test(l.line_date || '') ? l.line_date : day;
      const rate = await fxRate(cur, ld);
      await sql`insert into hh.charges (household_id, member_id, inbox_id, date, merchant, amount, currency, amount_ils, issuer)
        values (${row.household_id}, ${member}, ${row.id}, ${ld}, ${l.name}, ${num(l.total_price)}, ${cur},
                ${rate ? Math.round(num(l.total_price) * rate * 100) / 100 : null}, ${d.type === 'statement' ? d.merchant : null})`;
    }
    return { status: 'done', result: { charges: lines.length } };
  }

  const ids = normIds([d.receipt_number, ...(d.ids || [])]);
  const docNo = normIds([d.receipt_number])[0] || null;
  const kind = ['order_confirmation', 'invoice', 'receipt', 'payment_confirmation', 'ticket'].includes(d.doc_kind) ? d.doc_kind : null;
  let total = Math.abs(num(d.total));
  if (d.type === 'refund') total = -total;
  // כפילות ודאית: מספר מסמך משותף + אותו סכום (בתוך אותו משק בית בלבד)
  // לא מעתיקים מספרים מרשומה כפולה לרשומה הקיימת – אחרת רשומה אחת "בולעת" מספרים ומתחילה להתאים לכל עסקה של אותו עסק. רק פרטי תרומה מושלמים (mergeDonation)
  if (ids.length) {
    // אותו מספר מסמך, או מספר שמכיל את השני (980037640 / 9800376401 – אישור הזמנה וחשבונית של אותה הזמנה), בטווח של חודש.
    // מספר שמופיע כבר בשתי רכישות שונות או יותר הוא קבוע של העסק (מסוף, סניף), לא מספר מסמך – לא מתאימים לפיו.
    const long = ids.filter(x => x.length >= 8);
    const [dup] = await sql`select p.id from hh.purchases p where p.household_id = ${row.household_id} and abs(p.total) = ${Math.abs(total)}
      and abs(p.date - ${day}::date) <= 31
      and exists (select 1 from unnest(p.doc_ids) e
        where (e = any(${sql.array(ids)}::text[]) or (length(e) >= 8 and exists (select 1 from unnest(${sql.array(long)}::text[]) n where e like n || '%' or n like e || '%')))
          and (select count(*) from hh.purchases q where q.household_id = p.household_id and e = any(q.doc_ids)) < 2)
      -- אותו סוג מסמך עם מספר שונה (שני כרטיסי טיסה באותה הזמנה) = שתי רכישות, גם כשקוד ההזמנה משותף
      and not (${kind}::text is not null and p.doc_kind = ${kind} and p.doc_no is not null and ${docNo}::text is not null and p.doc_no <> ${docNo})
      limit 1`;
    if (dup) { await mergeDonation(row, d, dup.id); return { status: 'done', result: { duplicate: dup.id, ids } }; }
  }
  // אותו עסק ואותו סכום בטווח 3 ימים, כשלאחת הרשומות אין פירוט פריטים (למשל חשבון שנרשם פעמיים ממקורות שונים)
  {
    const noItems = !(d.items || []).some((it: any) => num(it.total_price));
    const [dup3] = await sql`select p.id from hh.purchases p where p.household_id = ${row.household_id}
      and abs(p.total) = ${Math.abs(total)} and abs(p.date - ${day}::date) <= 3
      and (lower(coalesce(p.merchant,'')) = lower(${d.merchant || ''}) or replace(replace(coalesce(p.merchant,''),'ה',''),' בע"מ','') = replace(replace(${d.merchant || ''},'ה',''),' בע"מ',''))
      and (${noItems} or not exists (select 1 from hh.items i where i.purchase_id = p.id))
      and (cardinality(p.doc_ids) = 0 or ${ids.length} = 0)   -- שתי רשומות עם מספרי הזמנה שונים = רכישות נפרדות (תשלום חוזר, שתי הרשמות לחוג)
      limit 1`;
    if (dup3) { await mergeDonation(row, d, dup3.id); return { status: 'done', result: { duplicate: dup3.id, by: 'merchant+total+date, no items', ids } }; }
  }
  // רשומה ישנה (מהגיליון הקודם, בלי מספרי מסמך) של אותה עסקה: אותו עסק, אותו סכום, באותו יום או יום אחרי
  {
    const [dupL] = await sql`select p.id from hh.purchases p where p.household_id = ${row.household_id} and p.legacy_id is not null
      and cardinality(p.doc_ids) = 0 and abs(p.total) = ${Math.abs(total)} and abs(p.date - ${day}::date) <= 1
      and lower(coalesce(p.merchant,'')) = lower(${d.merchant || ''}) limit 1`;
    if (dupL) { await mergeDonation(row, d, dupL.id); return { status: 'done', result: { duplicate: dupL.id, by: 'legacy same day', ids } }; }
  }
  const rate = await fxRate(cur, day);
  const ratio = rate ?? 1;
  // מסמך אחד שמכסה כמה מסמכים (קבלת תשלום על שני כרטיסי טיסה, חשבונית מרוכזת):
  // (א) המסמך הזה כבר כלול ברכישה קיימת – מספר המסמך שלנו מופיע ברשימת המספרים שלה והסכום שלה גדול או שווה → לא רוכשים שוב.
  // (ב) המסמך הזה מכסה 2 רכישות קיימות או יותר – מספרי המסמך שלהן מופיעים אצלנו והסכום שלנו ≈ סכומן (±6%, הפרשי שער) → הוא האמיתי, והן נמחקות.
  if (total > 0 && rate) {
    const ils = total * rate;
    if (docNo && docNo.length >= 8) {
      const [cov] = await sql`select p.id from hh.purchases p where p.household_id = ${row.household_id} and abs(p.date - ${day}::date) <= 31
        and p.doc_no is distinct from ${docNo} and ${docNo} = any(p.doc_ids) and cardinality(p.doc_ids) >= 2
        and coalesce(p.total_ils, p.total) >= ${ils} * 0.94 limit 1`;
      if (cov) return { status: 'done', result: { duplicate: cov.id, by: 'covered by combined document', ids } };
    }
    const long = ids.filter(x => x.length >= 8);
    if (long.length >= 2) {
      const parts = await sql`select p.id, coalesce(p.total_ils, p.total) ils from hh.purchases p where p.household_id = ${row.household_id}
        and abs(p.date - ${day}::date) <= 31 and p.total > 0 and p.doc_no = any(${sql.array(long)}::text[]) and p.doc_no is distinct from ${docNo}
        and not exists (select 1 from hh.purchases r where r.refund_of = p.id)`;
      const sum = parts.reduce((a: number, x: any) => a + Number(x.ils), 0);
      if (parts.length >= 2 && Math.abs(sum - ils) <= ils * 0.06) {
        await sql`delete from hh.purchases where id = any(${sql.array(parts.map((x: any) => x.id))}::uuid[])`;
        console.log('combined document replaced', parts.length, 'parts');
      }
    }
  }
  let refundOf: string | null = null;
  if (total < 0 && ids.length) {
    const [o] = await sql`select id from hh.purchases where household_id = ${row.household_id} and total > 0 and doc_ids && ${sql.array(ids)}::text[] order by date desc limit 1`;
    refundOf = o?.id ?? null;
  }
  // תווי קנייה: נספרים כהוצאה ברגע הקנייה (voucher_face); בקבלה שמומשה בתווים – החלק הזה לא נספר שוב (voucher_paid)
  const vPaid = total > 0 ? Math.min(Math.max(num(d.voucher_paid) || 0, 0), total) : 0;
  const vFace = total > 0 ? Math.max(num(d.voucher_face) || 0, 0) : 0;
  const category = d.type === 'donation' ? 'תרומה' : (CATEGORIES.includes(d.category) ? d.category : 'אחר');
  const [pur] = await sql`insert into hh.purchases (household_id, member_id, source_id, inbox_id, date, merchant, total, currency, total_ils,
      category, doc_ids, link, needs_review, refund_of, doc_kind, doc_no, voucher_paid, voucher_face)
    values (${row.household_id}, ${member}, ${row.source_id}, ${row.id}, ${day}, ${d.merchant || null}, ${total}, ${cur},
      ${rate ? Math.round(total * rate * 100) / 100 : null}, ${category}, ${sql.array(ids)}::text[], ${p.url || p.link || null},
      ${!!d.needs_review || !rate}, ${refundOf}, ${kind}, ${docNo}, ${vPaid}, ${vFace}) returning id`;
  for (const it of (d.items || [])) {
    const qty = num(it.quantity) || 1, pack = num(it.pack_size) || 1;
    await sql`insert into hh.items (household_id, purchase_id, name, norm, category, sub, for_whom, qty, unit, price, units)
      values (${row.household_id}, ${pur.id}, ${it.name}, ${it.normalized}, ${it.category}, ${it.subcategory}, ${it.for_whom},
        ${qty}, ${it.unit}, ${Math.round(num(it.total_price) * ratio * 100) / 100}, ${qty * pack})`;
  }
  if (vFace > 0) await addVouchers(row, d, pur.id, day, total);
  if (vPaid > 0) await sql`select hh.voucher_redeem(${pur.id})`;
  if (d.type === 'donation') {
    await sql`insert into hh.donations (household_id, member_id, date, org, total, section46, reported)
      values (${row.household_id}, ${member}, ${day}, ${d.donation?.organization || d.merchant}, ${total},
        ${d.donation?.section46 ? 'כן' : 'לא'}, ${d.donation?.reported_to_tax_authority ? 'כן' : 'לא'})`;
  }
  return { status: 'done', result: { purchase: pur.id, merchant: d.merchant, total, currency: cur, total_ils: rate ? Math.round(total * rate * 100) / 100 : null } };
}

Deno.serve(async (req) => {
  const [cfg] = await sql`select value from hh.config where key = 'worker_secret'`;
  if (req.headers.get('x-worker-secret') !== cfg?.value) return json({ error: 'unauthorized' }, 401);
  if (!GEMINI_KEY) return json({ error: 'GEMINI_API_KEY secret is not set' }, 500);
  // פריט שנתקע באמצע עיבוד (למשל נפל בזמן) חוזר לתור
  await sql`update hh.inbox set status = 'new' where status = 'processing' and coalesce(processed_at, received_at) < now() - interval '5 minutes'`;
  const rows = await sql`update hh.inbox set status = 'processing', processed_at = now() where id in (
      select id from hh.inbox where status = 'new' order by (kind = 'scan') desc, received_at limit 3 for update skip locked)
    returning *`;
  const out = [];
  for (const row of rows) {
    try {
      const r = await handle(row);
      if (row.kind === 'sms' && r.status === 'skipped')   // פרטיות: הודעה שאינה כספית לא נשמרת – רק טביעת אצבע למניעת כפילות
        await sql`update hh.inbox set status = 'skipped', payload = ${sql.json({ kind: 'sms', _fp: row.payload?._fp || null, scrubbed: true })},
          result = ${sql.json({ why: (r.result as any)?.why || (r.result as any)?.type || 'not_receipt' })}, processed_at = now() where id = ${row.id}`;
      else if (row.kind === 'email' && r.status === 'skipped' && (r.result as any)?.type === 'not_receipt')   // גם מייל שאינו קבלה לא נשמר (מדיניות הפרטיות) – רק מזהה ההודעה
        await sql`update hh.inbox set status = 'skipped', payload = ${sql.json({ kind: 'email', id: row.payload?.id || null, scrubbed: true })},
          result = ${sql.json({ type: 'not_receipt', why: 'not_receipt' })}, processed_at = now() where id = ${row.id}`;
      else await sql`update hh.inbox set status = ${r.status}, result = ${sql.json(r.result ?? {})}, processed_at = now() where id = ${row.id}`;
      out.push({ id: row.id, status: r.status });
    } catch (e) {
      const busy = /busy|429|5\d\d/.test(String(e));
      await sql`update hh.inbox set status = ${busy ? 'new' : 'error'}, result = ${sql.json({ error: String(e) })}, processed_at = now() where id = ${row.id}`;
      out.push({ id: row.id, error: String(e) });
    }
  }
  return json({ processed: out });
});
