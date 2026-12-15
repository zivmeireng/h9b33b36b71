// הופך מקורות שאינם קובץ (JSON של קבלה דיגיטלית, טקסט של מייל / SMS) לדף קריא עם כל הפרטים של הקבלה.
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const n2 = (x: unknown) => (Number(x) || 0).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Code128 (C לספרות, B לכל השאר) כ-SVG – כדי שאפשר יהיה לסרוק את הקבלה בשירות לקוחות
const W = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112').split(' ');
export function codes128(s: string): number[] | null {
  if (!s || s.length > 60 || !/^[\x20-\x7e]+$/.test(s)) return null;
  const c = /^\d+$/.test(s) && s.length % 2 === 0;
  const v = c ? [105, ...(s.match(/../g) || []).map(Number)] : [104, ...[...s].map(x => x.charCodeAt(0) - 32)];
  v.push(v.reduce((a, x, i) => a + x * (i || 1), 0) % 103, 106);
  return v;
}
export function barcode(s: string): string {
  const v = codes128(s); if (!v) return '';
  let x = 10, r = '';
  for (const k of v) [...W[k]].forEach((w, i) => { if (i % 2 === 0) r += `<rect x="${x}" y="0" width="${w}" height="60"/>`; x += +w; });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${x + 10} 60" width="100%" height="70" preserveAspectRatio="none" fill="#000">${r}</svg>`;
}

const CSS = `body{font-family:Arial,"Segoe UI",sans-serif;color:#111;background:#fff;margin:0;padding:18px;font-size:14px;line-height:1.5}
.b{max-width:560px;margin:0 auto}h1{font-size:20px;margin:0 0 4px;text-align:center}.c{text-align:center}.s{color:#555;font-size:12.5px}
table{width:100%;border-collapse:collapse;margin:14px 0}td,th{padding:6px 4px;border-bottom:1px solid #ddd;text-align:right;vertical-align:top}th{font-size:12px;color:#555}
td.n,th.n{text-align:left;white-space:nowrap;direction:ltr}.d td{color:#a33;font-size:12.5px;border-bottom:1px solid #eee}.t{font-size:18px;font-weight:700}pre{white-space:pre-wrap;font:inherit;margin:0}`;
export const page = (title: string, body: string) =>
  `<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><div class="b">${body}</div></body></html>`;

// קבלה דיגיטלית של רמי לוי (digi-api) – כל מה שמופיע בה, בלי אסימוני תשלום
export function digiReceipt(j: any): string | null {
  const d = j?.data; if (!d || !Array.isArray(d.items) || !d.payments) return null;
  const co = d.company || {}, when = d.created_at ? new Date(d.created_at).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' }) : '';
  const rows = d.items.map((i: any) => {
    const q = i.weight ? (Number(i.weight) / 1000) + ' ק״ג' : '×' + (i.quantity || 1);
    return `<tr><td>${esc(i.name)}<div class="s">${esc(i.code)}</div></td><td>${esc(q)}</td><td class="n">${n2(i.price)}</td><td class="n">${n2(i.total)}</td></tr>` +
      (i.additional_info || []).filter((a: any) => a?.value != null && !isNaN(Number(a.value))).map((a: any) => `<tr class="d"><td colspan="3">${esc(a.key)}</td><td class="n">${n2(a.value)}</td></tr>`).join('');
  }).join('');
  const pays = (d.payments.methods || []).map((m: any) => `<tr><td>${esc(m.name)}${m.info ? ' <bdi dir="ltr">**' + esc(m.info) + '</bdi>' : ''}</td><td class="n">${n2(m.amount)}</td></tr>`).join('');
  const bc = String(d.barcode || d.note_barcode || '');
  return page('קבלה – ' + (co.name || ''), `<h1>${esc(co.legal_name || co.name)}</h1>
<div class="c s">ח.פ ${esc(co.tax_id)} · סניף ${esc(d.branch?.name)}${co.customer_service?.branch_phone ? ' · שירות לקוחות <bdi dir="ltr">' + esc(co.customer_service.branch_phone) + '</bdi>' : ''}</div>
<p class="c">קבלה ${esc(d.transaction_id)} · קופה ${esc(d.pos_id)} · <bdi>${esc(when)}</bdi></p>
<table><tr><th>מוצר</th><th>כמות</th><th class="n">מחיר</th><th class="n">סה״כ</th></tr>${rows}</table>
<table>${pays}<tr><td>מתוכם מע״מ ${esc(d.payments.vat)}%</td><td class="n">${n2(d.payments.total_vat)}</td></tr><tr class="t"><td>סה״כ לתשלום</td><td class="n">₪${n2(d.payments.total)}</td></tr></table>
${bc ? '<div style="margin:18px 0 4px">' + barcode(bc) + '</div><div class="c s" dir="ltr">' + esc(bc) + '</div>' : ''}
<p class="c s">הודפס מנתוני הקבלה הדיגיטלית שנשלחה ב-SMS</p>`);
}

export const textPage = (title: string, meta: [string, unknown][], text: string) => page(title,
  `<table>${meta.filter(m => m[1]).map(m => `<tr><th>${esc(m[0])}</th><td>${esc(m[1])}</td></tr>`).join('')}</table><pre dir="auto">${esc(text)}</pre>`);
