import logging
import os
import secrets
import sqlite3
from contextlib import contextmanager

from dotenv import load_dotenv
from telegram import BotCommand, InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.constants import ChatMemberStatus
from telegram.ext import (
    Application, CallbackQueryHandler, ChatMemberHandler, CommandHandler,
    ContextTypes,
)

load_dotenv()
TOKEN = os.getenv("BOT_TOKEN", "").strip()
SUDO_IDS = {int(x) for x in os.getenv("SUDO_IDS", "").replace(" ", "").split(",") if x}
DB_PATH = os.getenv("DB_PATH", "referrals.sqlite3")
DEFAULT_REWARD = int(os.getenv("DEFAULT_REWARD", "2"))
logging.basicConfig(
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
    level=logging.INFO,
)
log = logging.getLogger("referral-bot")

MEMBER_STATUSES = {
    ChatMemberStatus.MEMBER,
    ChatMemberStatus.ADMINISTRATOR,
    ChatMemberStatus.OWNER,
}


@contextmanager
def db():
    conn = sqlite3.connect(DB_PATH, timeout=20)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db():
    with db() as con:
        con.executescript("""
        CREATE TABLE IF NOT EXISTS users (
            user_id INTEGER PRIMARY KEY,
            first_name TEXT NOT NULL DEFAULT '',
            username TEXT,
            first_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            points INTEGER NOT NULL DEFAULT 0,
            captcha_passed INTEGER NOT NULL DEFAULT 0,
            captcha_a INTEGER,
            captcha_b INTEGER,
            captcha_answer INTEGER
        );
        CREATE TABLE IF NOT EXISTS referral_codes (
            token TEXT PRIMARY KEY,
            referrer_id INTEGER NOT NULL UNIQUE,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS referrals (
            invitee_id INTEGER PRIMARY KEY,
            referrer_id INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            reward INTEGER NOT NULL,
            credited_at TEXT,
            revoked_at TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS destinations (
            chat_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            join_url TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS point_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            amount INTEGER NOT NULL,
            reason TEXT NOT NULL,
            invitee_id INTEGER,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        """)
        con.execute(
            "INSERT OR IGNORE INTO settings(key, value) VALUES('reward', ?)",
            (str(DEFAULT_REWARD),),
        )


def get_setting(key, fallback=None):
    with db() as con:
        row = con.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return row["value"] if row else fallback


def is_sudo(user_id):
    return user_id in SUDO_IDS


def is_chat_member(member):
    if member.status in MEMBER_STATUSES:
        return True
    return (
        member.status == ChatMemberStatus.RESTRICTED
        and bool(getattr(member, "is_member", False))
    )


def main_keyboard():
    return InlineKeyboardMarkup([
        [InlineKeyboardButton("🎁 پاداش", callback_data="rewards")],
        [InlineKeyboardButton("🔗 دریافت لینک رفرال", callback_data="my_link")],
    ])


def home_text(first_name):
    return (
        f"سلام {first_name} 👋\n\n"
        "به ربات دعوت دوستان خوش اومدی.\n"
        "از گزینه‌های زیر استفاده کن:"
    )


def get_or_create_code(user_id):
    with db() as con:
        row = con.execute(
            "SELECT token FROM referral_codes WHERE referrer_id=?", (user_id,)
        ).fetchone()
        if row:
            return row["token"]
        token = secrets.token_urlsafe(9)
        con.execute(
            "INSERT INTO referral_codes(token, referrer_id) VALUES(?, ?)",
            (token, user_id),
        )
        return token


def active_destinations():
    with db() as con:
        return con.execute(
            "SELECT chat_id, title, join_url FROM destinations WHERE enabled=1 ORDER BY rowid"
        ).fetchall()


def membership_keyboard(destinations, show_check=True):
    rows = [
        [InlineKeyboardButton(f"عضویت در {d['title']}", url=d["join_url"])]
        for d in destinations
    ]
    if show_check:
        rows.append([InlineKeyboardButton("✅ بررسی عضویت", callback_data="check_membership")])
    return InlineKeyboardMarkup(rows)


async def show_membership_gate(chat_id, context, note=None):
    destinations = active_destinations()
    if not destinations:
        await context.bot.send_message(
            chat_id, "در حال حاضر مقصد اجباری تنظیم نشده است. لطفاً بعداً دوباره تلاش کن."
        )
        return
    text = (note + "\n\n" if note else "") + (
        "برای ادامه، لطفاً در تمام کانال‌ها و گروه‌های زیر عضو شو؛ "
        "بعد دکمه «بررسی عضویت» را بزن."
    )
    await context.bot.send_message(
        chat_id, text, reply_markup=membership_keyboard(destinations)
    )


async def issue_captcha(user_id, context):
    a = secrets.randbelow(8) + 2
    b = secrets.randbelow(8) + 2
    answer = a + b
    options = {answer}
    while len(options) < 4:
        options.add(max(2, answer + secrets.choice([-5, -3, -2, 2, 3, 5])))
    shuffled = list(options)
    secrets.SystemRandom().shuffle(shuffled)
    with db() as con:
        con.execute(
            "UPDATE users SET captcha_a=?, captcha_b=?, captcha_answer=?, captcha_passed=0 WHERE user_id=?",
            (a, b, answer, user_id),
        )
    keyboard = InlineKeyboardMarkup([
        [InlineKeyboardButton(str(v), callback_data=f"captcha:{v}") for v in shuffled[:2]],
        [InlineKeyboardButton(str(v), callback_data=f"captcha:{v}") for v in shuffled[2:]],
    ])
    await context.bot.send_message(
        user_id, f"🧩 برای تأیید انسانی بودن، حاصل این عبارت را انتخاب کن:\n\n**{a} + {b} = ؟**",
        reply_markup=keyboard, parse_mode="Markdown",
    )


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user = update.effective_user
    if not user:
        return
    payload = context.args[0] if context.args else None
    with db() as con:
        existing = con.execute("SELECT user_id FROM users WHERE user_id=?", (user.id,)).fetchone()
        is_new = existing is None
        if is_new:
            con.execute(
                "INSERT INTO users(user_id, first_name, username) VALUES(?, ?, ?)",
                (user.id, user.first_name or "", user.username),
            )
            if payload:
                code = con.execute(
                    "SELECT referrer_id FROM referral_codes WHERE token=?", (payload,)
                ).fetchone()
                if code and code["referrer_id"] != user.id:
                    setting = con.execute("SELECT value FROM settings WHERE key='reward'").fetchone()
                    reward = int(setting["value"]) if setting else DEFAULT_REWARD
                    con.execute(
                        "INSERT OR IGNORE INTO referrals(invitee_id, referrer_id, reward) VALUES(?, ?, ?)",
                        (user.id, code["referrer_id"], reward),
                    )
        else:
            con.execute(
                "UPDATE users SET first_name=?, username=? WHERE user_id=?",
                (user.first_name or "", user.username, user.id),
            )
        referral = con.execute(
            "SELECT status FROM referrals WHERE invitee_id=?", (user.id,)
        ).fetchone()

    if is_new and referral:
        await issue_captcha(user.id, context)
        return
    await update.effective_message.reply_text(home_text(user.first_name or "دوست"), reply_markup=main_keyboard())


async def check_all_memberships(user_id, context):
    destinations = active_destinations()
    if not destinations:
        return False, "مقصد اجباری هنوز تنظیم نشده است."
    missing = []
    for dest in destinations:
        try:
            member = await context.bot.get_chat_member(chat_id=dest["chat_id"], user_id=user_id)
            if not is_chat_member(member):
                missing.append(dest["title"])
        except Exception as exc:
            log.warning("Membership check failed for %s: %s", dest["chat_id"], exc)
            missing.append(dest["title"])
    if missing:
        return False, "هنوز در این مقصدها عضو نیستی: " + "، ".join(missing)
    return True, ""


async def credit_referral(invitee_id):
    with db() as con:
        row = con.execute(
            "SELECT referrer_id, reward, status FROM referrals WHERE invitee_id=?",
            (invitee_id,),
        ).fetchone()
        if not row or row["status"] != "pending":
            return False
        con.execute(
            "UPDATE referrals SET status='credited', credited_at=CURRENT_TIMESTAMP WHERE invitee_id=? AND status='pending'",
            (invitee_id,),
        )
        if con.execute("SELECT changes()").fetchone()[0] != 1:
            return False
        con.execute("UPDATE users SET points=points+? WHERE user_id=?", (row["reward"], row["referrer_id"]))
        con.execute(
            "INSERT INTO point_logs(user_id, amount, reason, invitee_id) VALUES(?, ?, 'referral_credit', ?)",
            (row["referrer_id"], row["reward"], invitee_id),
        )
        return True


async def revoke_referral(invitee_id):
    with db() as con:
        row = con.execute(
            "SELECT referrer_id, reward, status FROM referrals WHERE invitee_id=?",
            (invitee_id,),
        ).fetchone()
        if not row or row["status"] != "credited":
            return False
        con.execute(
            "UPDATE referrals SET status='revoked', revoked_at=CURRENT_TIMESTAMP WHERE invitee_id=? AND status='credited'",
            (invitee_id,),
        )
        if con.execute("SELECT changes()").fetchone()[0] != 1:
            return False
        con.execute("UPDATE users SET points=points-? WHERE user_id=?", (row["reward"], row["referrer_id"]))
        con.execute(
            "INSERT INTO point_logs(user_id, amount, reason, invitee_id) VALUES(?, ?, 'referral_revoked', ?)",
            (row["referrer_id"], -row["reward"], invitee_id),
        )
        return True


async def button_handler(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    user_id = query.from_user.id
    data = query.data or ""

    if data == "my_link":
        await query.answer()
        token = get_or_create_code(user_id)
        me = await context.bot.get_me()
        link = f"https://t.me/{me.username}?start={token}"
        await query.edit_message_text(
            "🔗 لینک اختصاصی دعوت تو:\n\n"
            f"{link}\n\n"
            "هر فرد جدیدی که با این لینک وارد شود، کپچا را حل کند و در همه مقصدهای اجباری عضو شود، دعوت موفق محسوب می‌شود."
        )
        return

    if data == "rewards":
        await query.answer()
        with db() as con:
            row = con.execute(
                "SELECT points FROM users WHERE user_id=?", (user_id,)
            ).fetchone()
            count = con.execute(
                "SELECT COUNT(*) AS n FROM referrals WHERE referrer_id=? AND status='credited'",
                (user_id,),
            ).fetchone()["n"]
            revoked = con.execute(
                "SELECT COUNT(*) AS n FROM referrals WHERE referrer_id=? AND status='revoked'",
                (user_id,),
            ).fetchone()["n"]
        points = row["points"] if row else 0
        await query.edit_message_text(
            f"🎁 وضعیت پاداش تو\n\n⭐ امتیاز فعلی: {points}\n"
            f"✅ دعوت‌های موفق: {count}\n↩️ دعوت‌های لغوشده: {revoked}",
            reply_markup=InlineKeyboardMarkup([[InlineKeyboardButton("🏠 منوی اصلی", callback_data="home")]]),
        )
        return

    if data == "home":
        await query.answer()
        await query.edit_message_text(home_text(query.from_user.first_name), reply_markup=main_keyboard())
        return

    if data.startswith("captcha:"):
        with db() as con:
            row = con.execute(
                "SELECT captcha_answer FROM users WHERE user_id=?", (user_id,)
            ).fetchone()
            referral = con.execute(
                "SELECT status FROM referrals WHERE invitee_id=?", (user_id,)
            ).fetchone()
            if not row or not referral or referral["status"] != "pending":
                await query.edit_message_text("این مرحله دیگر فعال نیست.")
                return
            if int(data.split(":", 1)[1]) != row["captcha_answer"]:
                await query.answer("پاسخ اشتباه است؛ دوباره تلاش کن.", show_alert=True)
                return
            await query.answer()
            con.execute(
                "UPDATE users SET captcha_passed=1, captcha_a=NULL, captcha_b=NULL, captcha_answer=NULL WHERE user_id=?",
                (user_id,),
            )
        await query.edit_message_text("✅ کپچا با موفقیت انجام شد.")
        await show_membership_gate(user_id, context)
        return

    if data == "check_membership":
        with db() as con:
            row = con.execute(
                "SELECT captcha_passed FROM users WHERE user_id=?", (user_id,)
            ).fetchone()
            referral = con.execute(
                "SELECT status FROM referrals WHERE invitee_id=?", (user_id,)
            ).fetchone()
        if not referral or referral["status"] != "pending":
            await query.answer()
            await query.edit_message_text("دعوت فعالی برای این حساب پیدا نشد.")
            return
        if not row or not row["captcha_passed"]:
            await query.answer()
            await query.edit_message_text("ابتدا باید کپچا را حل کنی.")
            return
        ok, reason = await check_all_memberships(user_id, context)
        if not ok:
            await query.answer(reason, show_alert=True)
            return
        await query.answer()
        credited = await credit_referral(user_id)
        await query.edit_message_text(
            "🎉 عضویت‌ها تأیید شد. دعوت تو با موفقیت ثبت شد!"
            if credited else "این دعوت قبلاً بررسی و ثبت شده است."
        )
        await context.bot.send_message(user_id, home_text(query.from_user.first_name), reply_markup=main_keyboard())
        return


async def chat_member_update(update: Update, context: ContextTypes.DEFAULT_TYPE):
    change = update.chat_member
    if not change:
        return
    old_status = change.old_chat_member.status
    new_status = change.new_chat_member.status
    if is_chat_member(change.old_chat_member) and not is_chat_member(change.new_chat_member):
        chat_id = str(change.chat.id)
        with db() as con:
            required = con.execute(
                "SELECT 1 FROM destinations WHERE chat_id=? AND enabled=1",
                (chat_id,),
            ).fetchone()
        if not required:
            return
        invitee_id = change.new_chat_member.user.id
        revoked = await revoke_referral(invitee_id)
        if revoked:
            log.info("Referral reward revoked for invitee %s from destination %s", invitee_id, chat_id)


async def admin_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user = update.effective_user
    if not user or not is_sudo(user.id):
        await update.effective_message.reply_text("⛔ دسترسی ندارید.")
        return
    await update.effective_message.reply_text(
        "🛠 پنل مدیریت\n\n"
        "/adddest <chat_id> <join_url> <title> - افزودن مقصد\n"
        "/removedest <chat_id> - حذف مقصد\n"
        "/destinations - فهرست مقصدها\n"
        "/setreward <number> - تغییر امتیاز هر دعوت\n"
        "/stats - آمار کلی\n"
        "/user <telegram_id> - وضعیت یک کاربر"
    )


async def adddest(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_sudo(update.effective_user.id):
        return
    if len(context.args) < 3:
        await update.effective_message.reply_text(
            "فرمت: /adddest <chat_id> <join_url> <title>\n"
            "مثال: /adddest -1001234567890 https://t.me/example کانال_اصلی"
        )
        return
    chat_id, join_url = context.args[0], context.args[1]
    title = " ".join(context.args[2:])
    with db() as con:
        con.execute(
            "INSERT INTO destinations(chat_id, title, join_url, enabled) VALUES(?, ?, ?, 1) "
            "ON CONFLICT(chat_id) DO UPDATE SET title=excluded.title, join_url=excluded.join_url, enabled=1",
            (chat_id, title, join_url),
        )
    await update.effective_message.reply_text("✅ مقصد ذخیره شد. مطمئن شو ربات در آن ادمین است.")


async def removedest(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_sudo(update.effective_user.id):
        return
    if not context.args:
        await update.effective_message.reply_text("فرمت: /removedest <chat_id>")
        return
    with db() as con:
        cur = con.execute("DELETE FROM destinations WHERE chat_id=?", (context.args[0],))
    await update.effective_message.reply_text("✅ مقصد حذف شد." if cur.rowcount else "مقصدی با این شناسه پیدا نشد.")


async def destinations_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_sudo(update.effective_user.id):
        return
    destinations = active_destinations()
    if not destinations:
        await update.effective_message.reply_text("هنوز مقصدی ثبت نشده است.")
        return
    text = "\n".join(f"• {d['title']} — {d['chat_id']}" for d in destinations)
    await update.effective_message.reply_text("📋 مقصدهای اجباری:\n" + text)


async def setreward(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_sudo(update.effective_user.id):
        return
    if not context.args:
        await update.effective_message.reply_text("فرمت: /setreward <number>")
        return
    try:
        value = int(context.args[0])
        if value < 0 or value > 100000:
            raise ValueError
    except ValueError:
        await update.effective_message.reply_text("عدد امتیاز باید بین ۰ تا ۱۰۰۰۰۰ باشد.")
        return
    with db() as con:
        con.execute(
            "INSERT INTO settings(key, value) VALUES('reward', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (str(value),),
        )
    await update.effective_message.reply_text(f"✅ امتیاز هر دعوت جدید روی {value} تنظیم شد. دعوت‌های قبلی تغییر نمی‌کنند.")


async def stats(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_sudo(update.effective_user.id):
        return
    with db() as con:
        users = con.execute("SELECT COUNT(*) AS n FROM users").fetchone()["n"]
        pending = con.execute("SELECT COUNT(*) AS n FROM referrals WHERE status='pending'").fetchone()["n"]
        credited = con.execute("SELECT COUNT(*) AS n FROM referrals WHERE status='credited'").fetchone()["n"]
        revoked = con.execute("SELECT COUNT(*) AS n FROM referrals WHERE status='revoked'").fetchone()["n"]
        points = con.execute("SELECT COALESCE(SUM(points), 0) AS n FROM users").fetchone()["n"]
    await update.effective_message.reply_text(
        f"📊 آمار ربات\nکاربران: {users}\nدر انتظار: {pending}\nموفق: {credited}\nلغوشده: {revoked}\nمجموع امتیازها: {points}"
    )


async def user_info(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_sudo(update.effective_user.id):
        return
    if not context.args or not context.args[0].isdigit():
        await update.effective_message.reply_text("فرمت: /user <telegram_id>")
        return
    uid = int(context.args[0])
    with db() as con:
        user = con.execute("SELECT * FROM users WHERE user_id=?", (uid,)).fetchone()
        refs = con.execute(
            "SELECT status, COUNT(*) AS n FROM referrals WHERE referrer_id=? GROUP BY status",
            (uid,),
        ).fetchall()
    if not user:
        await update.effective_message.reply_text("کاربر پیدا نشد.")
        return
    summary = ", ".join(f"{r['status']}: {r['n']}" for r in refs) or "بدون دعوت"
    await update.effective_message.reply_text(
        f"کاربر: {uid}\nنام: {user['first_name']}\nیوزرنیم: @{user['username'] or 'ندارد'}\nامتیاز: {user['points']}\nدعوت‌ها: {summary}"
    )


async def post_init(application: Application):
    await application.bot.set_my_commands([
        BotCommand("start", "شروع ربات"),
        BotCommand("admin", "پنل مدیریت (سودو)"),
    ])


def main():
    if not TOKEN:
        raise RuntimeError("BOT_TOKEN در فایل .env تنظیم نشده است.")
    init_db()
    app = Application.builder().token(TOKEN).post_init(post_init).build()
    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("admin", admin_command))
    app.add_handler(CommandHandler("adddest", adddest))
    app.add_handler(CommandHandler("removedest", removedest))
    app.add_handler(CommandHandler("destinations", destinations_command))
    app.add_handler(CommandHandler("setreward", setreward))
    app.add_handler(CommandHandler("stats", stats))
    app.add_handler(CommandHandler("user", user_info))
    app.add_handler(CallbackQueryHandler(button_handler))
    app.add_handler(ChatMemberHandler(chat_member_update, ChatMemberHandler.CHAT_MEMBER))
    app.run_polling(allowed_updates=["message", "callback_query", "chat_member"])


if __name__ == "__main__":
    main()
