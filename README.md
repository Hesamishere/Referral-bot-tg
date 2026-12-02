# Referral Bot (Cloudflare Workers + D1)

Telegram referral bot running on Cloudflare Workers with a D1 database.

## Required bindings and secrets

- D1 binding: `DB` → `referral-bot-db`
- Secret: `BOT_TOKEN`
- Secret: `WEBHOOK_SECRET`
- Variable: `ADMIN_IDS` — comma-separated numeric Telegram user IDs allowed to use admin commands.

Never commit bot tokens or webhook secrets to Git.

## Database migrations

The initial schema is in `migrations/0001_init.sql`. Referral triggers and captcha storage are in `migrations/0002_referral_triggers.sql`.

Apply the new migration once, after the initial migration, using the Cloudflare D1 SQL Console (paste the full contents of `0002_referral_triggers.sql`), or with Wrangler:

```bash
npx wrangler d1 migrations apply referral-bot-db --remote
```

## Deploy

Deploy the Worker from this repository using Cloudflare Workers Builds or Wrangler.

## Register Telegram webhook

After deploying, set the webhook to:

```
https://YOUR-WORKER.workers.dev/telegram
```

Use the same value configured as `WEBHOOK_SECRET` as Telegram's `secret_token`. Subscribe to `message`, `callback_query`, `chat_member`, and `my_chat_member` updates. The `my_chat_member` update lets the bot automatically register a channel/group when it is added or promoted to administrator. For private destinations, the bot must have permission to create invite links.

## User commands

- `/start` — register and complete required membership/captcha.
- `/referral` — get a personal referral link.
- `/points` — view points.
- `/help` — help.
- `/id` — show numeric Telegram ID.

New invitees receive a referral record only when they are first registered through a valid `/start ref_...` payload. The referrer receives the configured reward after the invitee passes the one-time captcha and is a member of every enabled destination.

## Admin setup and commands

Set `ADMIN_IDS` in Worker Settings → Variables and Secrets to one or more numeric Telegram user IDs, separated by commas. A user can get their numeric ID by sending `/id` to the bot.

- `/admin` — command list.
- `/addchannel CHAT_ID | JOIN_URL | TITLE` — add or update a required destination.
- `/channels` — list destinations.
- `/delchannel CHAT_ID` — remove a destination.
- `/setreward NUMBER` — set reward for future referrals.
- `/stats` — basic statistics.
- `/user USER_ID` — inspect a user.
- `/pointsadd USER_ID AMOUNT REASON` — adjust points (positive or negative).

The bot must be an administrator in every required channel/group with permission to receive membership updates and inspect membership. Configure a public invite link for each destination.

## Membership and reward rules

- All enabled destinations are required before captcha completion.
- Captcha is completed once per user.
- Existing users cannot become referrals retroactively.
- Self-referrals and duplicate referrals are rejected.
- Leaving **any** enabled required destination after a referral reward was credited revokes that referral once. The D1 trigger deducts the original reward and records a point-log entry.
- Telegram must send `chat_member` updates; the bot needs administrator privileges in each destination.
