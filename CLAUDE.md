# OBILI – מפה מהירה (לקרוא לפני כל עבודה, במקום לקרוא שיחות ישנות)

מצב עדכני ורשימת משימות: מסמך הפרויקט `claude/status-and-todo.md` (Project "Fanatical Summeri"). לעדכן אותו בסוף כל עבודה.

## איפה מה
- **אפליקציה (PWA):** `app/index.html` – קובץ אחד (HTML+CSS+JS). מתפרסם לבד ל-`https://obili.pages.dev` (Cloudflare Pages) אחרי `git push` ל-`main`. רק התיקייה `app/` מוגשת.
- **שרת:** Supabase `dsolzfolmpfkthgmtjph` (שם בלוח: spr-predict), ארגון `obilimng@gmail.com's Org`. schema `hh`. RPC ציבוריים `public.hh_*`.
- **פונקציות Edge:** המקור ב-`supabase/functions/<name>/index.ts` – זה המקור האמת. לפרוס עם Supabase MCP `deploy_edge_function` (verify_jwt=false לכולן חוץ מ-`scan`). `process`, `notify`, `ingest`, `archive` ו-`chat` נפרסות מקומיט: קודם `git push`, ואז פורסים `index.ts` של שורה אחת: `import 'https://raw.githubusercontent.com/zivmeireng/h9b33b36b71/<commit-sha>/supabase/functions/<name>/index.ts';` (זהה למאגר, בלי להקליד את כל הקובץ). שאר הפונקציות – אחרי פריסה לעשות commit.
  - `ingest` קליטה מהקיצור/מייל → `hh.inbox`. לא להחזיר את המפתח `queued` (הקיצור מציג עליו התראה).
  - `process` (cron כל דקה) – Gemini מפענח → `hh.purchases`/`hh.items`; גם תלושים/בנק → `hh.transactions`.
    - `follow.ts`: קישור שמחזיר דף ביניים עם הפניית JS (`ezcount`) – ממשיך ל-PDF. קבלה שמגיעה אחרי אישור תשלום משלימה סעיף 46/דיווח (`mergeDonation`). קבלה בלי סכום → `notify` action `missing`.
  - `archive` (cron `hh-archive` כל 2 דק', רק כשיש מה לשמור) – שומר את המקור של כל קבלה ב-bucket הפרטי `receipts` (`<household>/<purchase>/<hash>`) + `hh.receipt_files`. מקורות: PDF/צילום מהתור, מייל מקורי מ-Gmail, JSON של רמי לוי (`render.ts`), קישור. רכישה שנמחקה ← הקובץ נמחק בריצה הבאה.
  - `chat` – הצ'אט. Gemini בוחר כלי (`find_receipts`, `spending`, `other_data`, `answer`) והשרת מריץ שאילתה קבועה לפי משק הבית. סכום ב-₪ שלא הופיע בתוצאות נדחה פעם אחת. 100 שאלות ביום למשפחה (`hh.chat_log`, בלי תוכן). בדיקה מהשרת: `x-worker-secret` + `member`. לא לשים את `gemini-3-flash-preview` ראשון: 5 בקשות בדקה בחינם, שמורות לצילומים.
  - רמי לוי חוסם שרתים (403) אבל לא טלפונים: `ingest` מבקש מהקיצור סבב נוסף להביא את ה-PDF הרשמי (`digi.rami-levy.co.il/api/receipts/<id>/pdf`) ← `payload.original`.
  - סכמה חדשה: `supabase/migrations/`.
  - `gmail` (cron כל 5 דק'), `scan` (צילום מהאפליקציה), `notify` (Web Push: שוברים, שקט SMS, קבלה חדשה), `trip-ai` (שיוך לחופשה), `voucher-parse`.
  - `expenses`, `handoff`, `linktest`, `modeltest` – ישנות/ניסוי, לא בשימוש.
- **טריגרים על `hh.purchases`:** `purchase_trip`, `purchase_trip_ai`, `purchase_forgot_voucher`, `purchase_new_push`.
- **סודות:** ב-`hh.config` (worker_secret, vapid_*) ובסודות הפונקציות (GEMINI_API_KEY, Google OAuth). לא להדפיס ולא להקליד אותם.
- **קיצור iOS:** OBILI v7.1 חתום – https://www.icloud.com/shortcuts/5360398285184b30be12132974ce718e ; אוטומציה: https://www.icloud.com/shortcuts/a1bf73a54d5e435da55fdde66c656fd0 . שולח לכתובת `.../functions/v1/ingest` של הפרויקט – לכן **לא מזיזים את OBILI לפרויקט אחר**.

## כללי עבודה (מהמשתמש)
- עברית, מונחים באנגלית ב-`code`, מחירים ב-₪.
- הכול אוטומטי, בלי אישורים מהמשתמש; פתרון כללי לכל משתמש (אייפון ואנדרואיד).
- לא להקליד סיסמאות/מפתחות. לשאול לפני שינוי הגדרות חשבון.
- כפילות רק בוודאות. לשמור מצב נקרא/לא נקרא ב-Gmail.
- לחסוך: לא לקרוא את כל `index.html` – `grep` לפי מזהה/פונקציה וקריאה ממוקדת.

## פרויקטים קשורים (לא OBILI)
- טיסות: repo `zivmeireng/spr-predict` (GitHub Actions) → Supabase `qawoeypuptjhumdbrokx`.
- עץ משפחה: repo `zivmeireng/family-tree` → Supabase `gmqiifhnxxsvkqmylnty` (ארגון `ziv_meir`, לא מחובר כרגע ל-Claude).
