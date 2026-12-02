# Referral Bot Telegram — Cloudflare Edition

نسخه جدید ربات از ابتدا برای Cloudflare Workers طراحی می‌شود. اجرای بات با Telegram Webhook است و اطلاعات در Cloudflare D1 ذخیره می‌شوند؛ هیچ Polling یا SQLite محلی وجود ندارد.

## ساختار

- `src/index.js`: ورودی Worker و دریافت امن Webhook
- `migrations/`: ساختار دیتابیس D1
- `wrangler.toml`: تنظیمات Worker و اتصال D1

## راه‌اندازی Cloudflare

1. در Cloudflare یک D1 Database با نام `referral-bot-db` بسازید.
2. مقدار `database_id` برگشتی را در `wrangler.toml` جایگزین `REPLACE_WITH_D1_DATABASE_ID` کنید.
3. از مسیر تنظیمات Worker، دو Secret بسازید:
   - `BOT_TOKEN`: توکن ربات از BotFather
   - `WEBHOOK_SECRET`: یک رشته تصادفی امن شامل حروف انگلیسی و اعداد و `_` یا `-`
4. در ریشه پروژه اجرا کنید:

```bash
npm install
npx wrangler d1 migrations apply referral-bot-db --remote
npx wrangler deploy
```

5. پس از Deploy، آدرس Worker را بردارید. آدرس Webhook برابر است با:
   `https://YOUR-WORKER.workers.dev/telegram`

6. Webhook تلگرام را با همان Secret ثبت کنید. دستور نمونه (توکن و Secret را فقط در محیط امن خودتان قرار دهید):

```bash
curl -X POST "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -H "content-type: application/json" \
  -d '{"url":"https://YOUR-WORKER.workers.dev/telegram","secret_token":"YOUR_WEBHOOK_SECRET","allowed_updates":["message","callback_query","chat_member"]}'
```

برای دریافت رویدادهای خروج از کانال/گروه، ربات باید در مقصد ادمین باشد و `chat_member` در `allowed_updates` باقی بماند.

## وضعیت فعلی

Webhook receiver، بررسی Secret Token، جلوگیری از پردازش تکراری updateها و پاسخ اولیه به `/start` و `/help` آماده‌اند. منطق کامل رفرال، کپچا، عضویت اجباری و پنل سودو در مراحل بعدی اضافه می‌شوند.

**امنیت:** توکن ربات و Webhook Secret را داخل GitHub یا پیام چت قرار ندهید؛ فقط به‌عنوان Cloudflare Secrets ثبت کنید.
