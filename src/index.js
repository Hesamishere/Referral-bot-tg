const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const REQUIRED_MEMBER_STATUSES = new Set(["creator", "administrator", "member"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function authorized(request, env) {
  const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  return Boolean(env.WEBHOOK_SECRET) && supplied === env.WEBHOOK_SECRET;
}

async function tg(method, payload, env) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram ${method}: ${result.description || response.status}`);
  }
  return result.result;
}

async function send(chatId, text, env, extra = {}) {
  return tg("sendMessage", { chat_id: chatId, text, ...extra }, env);
}

async function answerCallback(id, text, env, alert = false) {
  return tg("answerCallbackQuery", {
    callback_query_id: id,
    text,
    show_alert: alert,
  }, env);
}

function commandOf(text = "") {
  const first = text.trim().split(/\s+/, 1)[0];
  return first.startsWith("/") ? first.split("@")[0].toLowerCase() : "";
}

function argsOf(text = "") {
  return text.trim().split(/\s+/).slice(1);
}

function adminIds(env) {
  return new Set((env.ADMIN_IDS || "").split(",").map(x => x.trim()).filter(Boolean));
}

function isAdmin(userId, env) {
  return adminIds(env).has(String(userId));
}

function randomHex(bytes = 8) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return [...data].map(x => x.toString(16).padStart(2, "0")).join("");
}

async function upsertUser(user, env) {
  await env.DB.prepare(
    "INSERT INTO users (user_id, first_name, username) VALUES (?, ?, ?) " +
    "ON CONFLICT(user_id) DO UPDATE SET first_name = excluded.first_name, username = excluded.username"
  ).bind(user.id, user.first_name || "", user.username || null).run();
}

async function getUser(userId, env) {
  return env.DB.prepare("SELECT * FROM users WHERE user_id = ?").bind(userId).first();
}

const MAIN_DESTINATION_ID = "-1003208880881";

async function ensureMainDestination(env) {
  const current = await env.DB.prepare(
    "SELECT chat_id, title, join_url, enabled FROM destinations WHERE chat_id=?"
  ).bind(MAIN_DESTINATION_ID).first();
  if (current?.enabled === 1 && current.join_url) return current;

  const chat = await tg("getChat", { chat_id: MAIN_DESTINATION_ID }, env);
  let joinUrl = chat.username ? `https://t.me/${chat.username}` : "";
  if (!joinUrl) {
    const invite = await tg("createChatInviteLink", {
      chat_id: MAIN_DESTINATION_ID,
      name: "Referral required membership",
    }, env);
    joinUrl = invite.invite_link;
  }
  const title = chat.title || "کانال اصلی";
  await env.DB.prepare(
    "INSERT INTO destinations(chat_id, title, join_url, enabled) VALUES (?, ?, ?, 1) " +
    "ON CONFLICT(chat_id) DO UPDATE SET title=excluded.title, join_url=excluded.join_url, enabled=1"
  ).bind(MAIN_DESTINATION_ID, title, joinUrl).run();
  return { chat_id: MAIN_DESTINATION_ID, title, join_url: joinUrl, enabled: 1 };
}

async function destinations(env) {
  await ensureMainDestination(env);
  const result = await env.DB.prepare(
    "SELECT chat_id, title, join_url FROM destinations WHERE enabled = 1 ORDER BY title"
  ).all();
  return result.results || [];
}

async function isMember(chatId, userId, env) {
  try {
    const member = await tg("getChatMember", { chat_id: chatId, user_id: userId }, env);
    if (member.status === "restricted") return Boolean(member.is_member);
    return REQUIRED_MEMBER_STATUSES.has(member.status);
  } catch (error) {
    console.error("getChatMember failed for destination", chatId, error);
    return false;
  }
}

async function missingMemberships(userId, env) {
  const list = await destinations(env);
  const missing = [];
  for (const destination of list) {
    if (!(await isMember(destination.chat_id, userId, env))) missing.push(destination);
  }
  return missing;
}

function joinKeyboard(missing) {
  const rows = missing.map(item => [{ text: item.title, url: item.join_url }]);
  rows.push([{ text: "عضو شدم؛ بررسی کن", callback_data: "check_join" }]);
  return { inline_keyboard: rows };
}

async function promptMembership(chatId, userId, env) {
  const missing = await missingMemberships(userId, env);
  if (missing.length) {
    await send(chatId,
      "برای استفاده از ربات، ابتدا در تمام کانال‌ها و گروه‌های زیر عضو شو و بعد روی «بررسی عضویت» بزن:",
      env,
      { reply_markup: joinKeyboard(missing) }
    );
    return false;
  }
  return true;
}

async function issueCaptcha(chatId, userId, env) {
  const user = await getUser(userId, env);
  if (user?.captcha_passed) {
    await completeReferral(userId, env);
    await send(chatId, "تأیید هویتت قبلاً انجام شده. می‌تونی از دستور /referral برای دریافت لینک دعوتت استفاده کنی.", env);
    return;
  }

  const a = 2 + Math.floor(Math.random() * 8);
  const b = 2 + Math.floor(Math.random() * 8);
  const answer = a + b;
  const options = new Set([answer]);
  while (options.size < 4) options.add(2 + Math.floor(Math.random() * 16));
  const shuffled = [...options].sort(() => Math.random() - 0.5);
  const challengeId = randomHex(12);
  await env.DB.prepare(
    "INSERT INTO captcha_challenges (user_id, challenge_id, answer, expires_at) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(user_id) DO UPDATE SET challenge_id=excluded.challenge_id, answer=excluded.answer, expires_at=excluded.expires_at"
  ).bind(userId, challengeId, answer, Math.floor(Date.now() / 1000) + 600).run();

  const keyboard = [];
  for (let i = 0; i < shuffled.length; i += 2) {
    keyboard.push(shuffled.slice(i, i + 2).map(value => ({
      text: String(value),
      callback_data: `captcha:${challengeId}:${value}`,
    })));
  }
  await send(chatId, `برای تأیید اینکه ربات نیستی، جواب این سؤال رو انتخاب کن:\n\n${a} + ${b} = ؟\n\nاین کد تا ۱۰ دقیقه معتبره.`, env, {
    reply_markup: { inline_keyboard: keyboard },
  });
}

async function completeReferral(userId, env) {
  const user = await getUser(userId, env);
  if (!user) return;
  const missing = await missingMemberships(userId, env);
  if (missing.length) return;

  await env.DB.prepare("UPDATE users SET captcha_passed = 1 WHERE user_id = ? AND captcha_passed = 0")
    .bind(userId).run();
  // The trigger awards points exactly once when a pending referral becomes credited.
  await env.DB.prepare(
    "UPDATE referrals SET status='credited', credited_at=CURRENT_TIMESTAMP " +
    "WHERE invitee_id=? AND status='pending'"
  ).bind(userId).run();
}

async function referralLink(userId, env) {
  let code = await env.DB.prepare("SELECT token FROM referral_codes WHERE referrer_id=?").bind(userId).first();
  if (!code) {
    const token = randomHex(10);
    await env.DB.prepare("INSERT OR IGNORE INTO referral_codes(token, referrer_id) VALUES (?, ?)")
      .bind(token, userId).run();
    code = await env.DB.prepare("SELECT token FROM referral_codes WHERE referrer_id=?").bind(userId).first();
  }
  const me = await tg("getMe", {}, env);
  return `https://t.me/${me.username}?start=ref_${code.token}`;
}

async function handleStart(message, env) {
  const user = message.from;
  if (!user || user.is_bot) return;
  const existing = await getUser(user.id, env);
  await upsertUser(user, env);

  if (!existing) {
    const payload = argsOf(message.text || "")[0] || "";
    if (payload.startsWith("ref_")) {
      const token = payload.slice(4);
      const referrer = await env.DB.prepare("SELECT referrer_id FROM referral_codes WHERE token=?")
        .bind(token).first();
      if (referrer && Number(referrer.referrer_id) !== Number(user.id)) {
        const rewardRow = await env.DB.prepare("SELECT value FROM settings WHERE key='reward'").first();
        const reward = Math.max(0, Number(rewardRow?.value || 2));
        const referralInsert = await env.DB.prepare(
          "INSERT OR IGNORE INTO referrals(invitee_id, referrer_id, reward, status) VALUES (?, ?, ?, 'pending')"
        ).bind(user.id, referrer.referrer_id, reward).run();

        // Notify the referrer, not admins, only for a newly created referral.
        if (referralInsert.meta?.changes > 0) {
          const username = user.username ? `@${user.username}` : "ندارد";
          const notification =
            `🎉 یک نفر با لینک دعوتت وارد ربات شد!

👤 نام: ${user.first_name || "—"}
🔗 یوزرنیم: ${username}
🆔 آیدی عددی: ${user.id}
🎁 پاداش احتمالی: ${reward} امتیاز
⏳ وضعیت: پس از تکمیل عضویت و کپچا به امتیازاتت اضافه می‌شه.`;
          await send(referrer.referrer_id, notification, env).catch(error => {
            console.error("Could not notify referrer about new referral", referrer.referrer_id, error);
          });
        }
      }
    }
  }

  const current = await getUser(user.id, env);
  if (current?.captcha_passed) {
    await showMainPanel(message.chat.id, user.id, env);
    return;
  }
  if (await promptMembership(message.chat.id, user.id, env)) {
    await issueCaptcha(message.chat.id, user.id, env);
  }
}

async function showHelp(chatId, env) {
  await send(chatId,
    "راهنمای ربات\n/start - شروع و تأیید حساب\n/referral - دریافت لینک دعوت اختصاصی\n/points - مشاهده امتیاز\n/help - راهنما\n/id - نمایش شناسه عددی\n\nبرای ثبت دعوت، کاربر جدید باید با لینک اختصاصی وارد شود و عضویت و کپچا را تکمیل کند.",
    env
  );
}

async function handleReferral(message, env) {
  const user = await getUser(message.from.id, env);
  if (!user) {
    await send(message.chat.id, "ابتدا /start رو بزن.", env);
    return;
  }
  if (!user.captcha_passed) {
    if (await promptMembership(message.chat.id, message.from.id, env)) {
      await issueCaptcha(message.chat.id, message.from.id, env);
    }
    return;
  }
  const link = await referralLink(message.from.id, env);
  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM referrals WHERE referrer_id=? AND status='credited'"
  ).bind(message.from.id).first();
  await send(message.chat.id,
    `لینک اختصاصی دعوت تو:\n${link}\n\nهر دعوت موفق: ۲ امتیاز\nدعوت‌های موفق تو: ${count?.total || 0}`,
    env
  );
}

async function handlePoints(message, env) {
  const user = await getUser(message.from.id, env);
  await send(message.chat.id, user
    ? `امتیاز فعلی تو: ${user.points}`
    : "ابتدا /start رو بزن.", env);
}

function mainPanelKeyboard() {
  return { inline_keyboard: [
    [{ text: "🎁 پاداش‌های من", callback_data: "u:rewards" }, { text: "🔗 لینک دعوت", callback_data: "u:link" }],
    [{ text: "👥 دعوت‌شدگان", callback_data: "u:invites:0" }, { text: "👤 پروفایل", callback_data: "u:profile" }],
    [{ text: "📊 آمار من", callback_data: "u:stats" }, { text: "❔ راهنما", callback_data: "u:help" }],
  ] };
}

async function editOrSend(chatId, messageId, text, env, replyMarkup) {
  if (messageId) {
    try {
      return await tg("editMessageText", {
        chat_id: chatId, message_id: messageId, text,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }, env);
    } catch (error) {
      console.error("editMessageText failed; sending a new message", error);
    }
  }
  return send(chatId, text, env, replyMarkup ? { reply_markup: replyMarkup } : {});
}

async function showMainPanel(chatId, userId, env, messageId) {
  const user = await getUser(userId, env);
  if (!user) return editOrSend(chatId, messageId, "ابتدا /start رو بزن.", env);
  if (!user.captcha_passed) {
    return editOrSend(chatId, messageId, "برای فعال شدن پنل، ابتدا عضویت و تأیید هویت رو کامل کن.", env);
  }
  const name = user.first_name || "کاربر";
  const text = `سلام ${name} 👋

به پنل اختصاصی دعوتت خوش اومدی.

💰 موجودی امتیاز: ${user.points}
از دکمه‌های زیر برای مدیریت دعوت‌ها و مشاهده وضعیت حسابت استفاده کن.`;
  return editOrSend(chatId, messageId, text, env, mainPanelKeyboard());
}

async function showUserRewards(chatId, userId, env, messageId) {
  const user = await getUser(userId, env);
  const reward = await env.DB.prepare("SELECT value FROM settings WHERE key='reward'").first();
  const stats = await env.DB.prepare(
    "SELECT COUNT(*) AS total, " +
    "SUM(CASE WHEN status='credited' THEN reward ELSE 0 END) AS earned, " +
    "SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending, " +
    "SUM(CASE WHEN status='revoked' THEN 1 ELSE 0 END) AS revoked " +
    "FROM referrals WHERE referrer_id=?"
  ).bind(userId).first();
  return editOrSend(chatId, messageId,
    `🎁 پاداش‌های من

💰 امتیاز قابل‌استفاده: ${user?.points || 0}
🏅 مجموع پاداش دعوت‌های فعال: ${stats?.earned || 0}
⏳ دعوت‌های در انتظار: ${stats?.pending || 0}
↩️ پاداش‌های لغوشده: ${stats?.revoked || 0}

پاداش هر دعوت موفق جدید: ${Number(reward?.value || 2)} امتیاز

پاداش زمانی ثبت می‌شه که کاربر جدید عضویت همه مقصدها و تأیید هویت رو کامل کنه.`,
    env, { inline_keyboard: [[{ text: "⬅️ بازگشت به پنل", callback_data: "u:home" }]] });
}

async function showUserLink(chatId, userId, env, messageId) {
  const user = await getUser(userId, env);
  if (!user?.captcha_passed) {
    return editOrSend(chatId, messageId, "برای دریافت لینک، اول /start رو کامل کن.", env,
      { inline_keyboard: [[{ text: "⬅️ بازگشت", callback_data: "u:home" }]] });
  }
  const link = await referralLink(userId, env);
  const reward = await env.DB.prepare("SELECT value FROM settings WHERE key='reward'").first();
  return editOrSend(chatId, messageId,
    `🔗 لینک اختصاصی دعوت تو

${link}

هر کاربر جدیدی که با این لینک وارد بشه و مراحل عضویت و تأیید رو کامل کنه، ${Number(reward?.value || 2)} امتیاز برای تو ثبت می‌شه.

لینکت رو برای دوستانت بفرست:`,
    env, { inline_keyboard: [
      [{ text: "📤 اشتراک‌گذاری لینک", url: `https://t.me/share/url?url=${encodeURIComponent(link)}` }],
      [{ text: "⬅️ بازگشت به پنل", callback_data: "u:home" }],
    ] });
}

async function showUserInvites(chatId, userId, env, messageId, page = 0) {
  const pageSize = 6;
  const totalRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM referrals WHERE referrer_id=?")
    .bind(userId).first();
  const total = Number(totalRow?.total || 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(Number(page) || 0, pages - 1));
  const rows = await env.DB.prepare(
    "SELECT r.invitee_id, r.status, r.reward, r.created_at, u.first_name, u.username " +
    "FROM referrals r LEFT JOIN users u ON u.user_id=r.invitee_id " +
    "WHERE r.referrer_id=? ORDER BY r.created_at DESC LIMIT ? OFFSET ?"
  ).bind(userId, pageSize, safePage * pageSize).all();
  const labels = { credited: "✅ پاداش ثبت‌شده", pending: "⏳ در انتظار تکمیل", revoked: "↩️ لغوشده" };
  const buttons = (rows.results || []).map((r, i) => [{
    text: `${i + 1 + safePage * pageSize}. ${(r.first_name || "کاربر").slice(0, 22)} — ${labels[r.status] || r.status}`,
    callback_data: `u:invite:${r.invitee_id}`,
  }]);
  if (!total) {
    buttons.push([{ text: "🔗 دریافت لینک دعوت", callback_data: "u:link" }]);
  }
  const nav = [];
  if (safePage > 0) nav.push({ text: "◀️ قبلی", callback_data: `u:invites:${safePage - 1}` });
  if (safePage + 1 < pages) nav.push({ text: "بعدی ▶️", callback_data: `u:invites:${safePage + 1}` });
  if (nav.length) buttons.push(nav);
  buttons.push([{ text: "⬅️ بازگشت به پنل", callback_data: "u:home" }]);
  const text = total
    ? `👥 دعوت‌شدگان تو

تعداد کل: ${total}
صفحه ${safePage + 1} از ${pages}

برای دیدن جزئیات هر دعوت‌شده روی نامش بزن.`
    : "هنوز کسی با لینک اختصاصی تو وارد ربات نشده. لینک دعوتت رو برای دوستانت بفرست!";
  return editOrSend(chatId, messageId, text, env, { inline_keyboard: buttons });
}

async function showInviteeDetails(chatId, ownerId, inviteeId, env, messageId) {
  const row = await env.DB.prepare(
    "SELECT r.invitee_id, r.status, r.reward, r.created_at, r.credited_at, " +
    "u.first_name, u.username FROM referrals r JOIN users u ON u.user_id=r.invitee_id " +
    "WHERE r.referrer_id=? AND r.invitee_id=?"
  ).bind(ownerId, inviteeId).first();
  if (!row) return editOrSend(chatId, messageId, "این دعوت‌شده در فهرست تو پیدا نشد.", env,
    { inline_keyboard: [[{ text: "⬅️ بازگشت", callback_data: "u:invites:0" }]] });
  const status = { credited: "پاداش ثبت شده ✅", pending: "در انتظار تکمیل مراحل ⏳", revoked: "پاداش لغو شده ↩️" }[row.status] || row.status;
  const username = row.username ? `@${row.username}` : "ندارد";
  return editOrSend(chatId, messageId,
    `👤 اطلاعات دعوت‌شده

نام: ${row.first_name || "—"}
نام کاربری: ${username}
شناسه تلگرام: ${row.invitee_id}
وضعیت: ${status}
مقدار پاداش: ${row.reward} امتیاز
تاریخ ورود: ${row.created_at || "—"}`,
    env, { inline_keyboard: [
      [{ text: "👤 مشاهده پروفایل تلگرام", url: row.username ? `https://t.me/${row.username}` : `tg://user?id=${row.invitee_id}` }],
      [{ text: "⬅️ بازگشت به دعوت‌شدگان", callback_data: "u:invites:0" }],
    ] });
}

async function showUserProfile(chatId, userId, env, messageId) {
  const user = await getUser(userId, env);
  const username = user?.username ? `@${user.username}` : "تنظیم نشده";
  return editOrSend(chatId, messageId,
    `👤 پروفایل تو

نام: ${user?.first_name || "—"}
نام کاربری: ${username}
شناسه تلگرام: ${userId}
امتیاز: ${user?.points || 0}
وضعیت حساب: ${user?.captcha_passed ? "فعال و تأییدشده ✅" : "در انتظار تأیید ⏳"}
عضویت: ${user?.captcha_passed ? "تأیید شده" : "نیازمند تکمیل"}`,
    env, { inline_keyboard: [[{ text: "⬅️ بازگشت به پنل", callback_data: "u:home" }]] });
}

async function showUserStats(chatId, userId, env, messageId) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total, " +
    "SUM(CASE WHEN status='credited' THEN 1 ELSE 0 END) AS credited, " +
    "SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending, " +
    "SUM(CASE WHEN status='revoked' THEN 1 ELSE 0 END) AS revoked " +
    "FROM referrals WHERE referrer_id=?"
  ).bind(userId).first();
  return editOrSend(chatId, messageId,
    `📊 آمار دعوت‌های تو

👥 کل دعوت‌شدگان: ${row?.total || 0}
✅ دعوت موفق: ${row?.credited || 0}
⏳ در انتظار: ${row?.pending || 0}
↩️ لغوشده: ${row?.revoked || 0}`,
    env, { inline_keyboard: [[{ text: "⬅️ بازگشت به پنل", callback_data: "u:home" }]] });
}

function adminPanelKeyboard() {
  return { inline_keyboard: [
    [{ text: "📊 آمار کلی", callback_data: "a:stats" }, { text: "📢 مدیریت مقصدها", callback_data: "a:channels" }],
    [{ text: "💰 تنظیم پاداش", callback_data: "a:reward" }, { text: "📋 دستورات مدیریتی", callback_data: "a:commands" }],
    [{ text: "👥 آمار رفرال کاربران", callback_data: "a:referrals:0" }],
    [{ text: "🎁 فهرست کامل پاداش‌ها", callback_data: "a:rewards:0" }],
    [{ text: "👤 کاربران", callback_data: "a:users" }],
  ] };
}

async function showAdminPanel(chatId, env, messageId) {
  const stats = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM users) users, " +
    "(SELECT COUNT(*) FROM referrals WHERE status='credited') credited, " +
    "(SELECT COUNT(*) FROM referrals WHERE status='pending') pending, " +
    "(SELECT COUNT(*) FROM destinations WHERE enabled=1) destinations"
  ).first();
  return editOrSend(chatId, messageId,
    `🛠 پنل مدیریت ربات

👤 کاربران: ${stats.users}
✅ دعوت‌های موفق: ${stats.credited}
⏳ دعوت‌های در انتظار: ${stats.pending}
📢 مقصدهای فعال: ${stats.destinations}

از بخش‌های زیر برای مدیریت ربات استفاده کن.`,
    env, adminPanelKeyboard());
}


async function showAdminReferralUsers(chatId, env, messageId, page = 0) {
  const pageSize = 7;
  const totalRow = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM (SELECT referrer_id FROM referrals GROUP BY referrer_id)"
  ).first();
  const total = Number(totalRow?.total || 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(Number(page) || 0, pages - 1));
  const rows = await env.DB.prepare(
    "SELECT r.referrer_id, u.first_name, u.username, " +
    "COUNT(*) AS total, " +
    "SUM(CASE WHEN r.status='credited' THEN 1 ELSE 0 END) AS credited, " +
    "SUM(CASE WHEN r.status='pending' THEN 1 ELSE 0 END) AS pending, " +
    "SUM(CASE WHEN r.status='revoked' THEN 1 ELSE 0 END) AS revoked, " +
    "SUM(CASE WHEN r.status='credited' THEN r.reward ELSE 0 END) AS earned " +
    "FROM referrals r LEFT JOIN users u ON u.user_id=r.referrer_id " +
    "GROUP BY r.referrer_id ORDER BY total DESC LIMIT ? OFFSET ?"
  ).bind(pageSize, safePage * pageSize).all();
  const buttons = (rows.results || []).map((r, i) => [{
    text: `${i + safePage * pageSize + 1}. ${(r.first_name || "کاربر").slice(0, 18)} | ${r.total} دعوت | ${r.earned} امتیاز`,
    callback_data: `a:userrewards:${r.referrer_id}`,
  }]);
  const nav = [];
  if (safePage > 0) nav.push({ text: "◀️ قبلی", callback_data: `a:referrals:${safePage - 1}` });
  if (safePage + 1 < pages) nav.push({ text: "بعدی ▶️", callback_data: `a:referrals:${safePage + 1}` });
  if (nav.length) buttons.push(nav);
  buttons.push([{ text: "⬅️ پنل مدیریت", callback_data: "a:home" }]);
  const lines = (rows.results || []).map((r, i) =>
    `${i + safePage * pageSize + 1}) ${r.first_name || "کاربر"} — ID: ${r.referrer_id}
کل: ${r.total} | موفق: ${r.credited || 0} | در انتظار: ${r.pending || 0} | لغوشده: ${r.revoked || 0}
پاداش فعال: ${r.earned || 0}`
  );
  return editOrSend(chatId, messageId,
    `📊 آمار رفرال کاربران

تعداد معرف‌ها: ${total}
صفحه ${safePage + 1} از ${pages}

${lines.join("\n\n") || "هنوز رفرالی ثبت نشده."}

برای مشاهده جزئیات پاداش‌های هر کاربر، روی دکمه‌اش بزن.`,
    env, { inline_keyboard: buttons });
}

async function showAdminUserRewards(chatId, env, messageId, referrerId) {
  const user = await getUser(referrerId, env);
  if (!user) return editOrSend(chatId, messageId, "کاربر پیدا نشد.", env,
    { inline_keyboard: [[{ text: "⬅️ بازگشت", callback_data: "a:referrals:0" }]] });
  const stats = await env.DB.prepare(
    "SELECT COUNT(*) AS total, " +
    "SUM(CASE WHEN status='credited' THEN reward ELSE 0 END) AS credited_reward, " +
    "SUM(CASE WHEN status='pending' THEN reward ELSE 0 END) AS pending_reward, " +
    "SUM(CASE WHEN status='revoked' THEN reward ELSE 0 END) AS revoked_reward " +
    "FROM referrals WHERE referrer_id=?"
  ).bind(referrerId).first();
  const rows = await env.DB.prepare(
    "SELECT r.invitee_id, r.reward, r.status, r.created_at, u.first_name, u.username " +
    "FROM referrals r LEFT JOIN users u ON u.user_id=r.invitee_id " +
    "WHERE r.referrer_id=? ORDER BY r.created_at DESC LIMIT 40"
  ).bind(referrerId).all();
  const status = { credited: "ثبت‌شده", pending: "در انتظار", revoked: "لغوشده" };
  const details = (rows.results || []).map((r, i) =>
    `${i + 1}. ${r.first_name || "کاربر"} (${r.username ? "@" + r.username : r.invitee_id})
پاداش: ${r.reward} | وضعیت: ${status[r.status] || r.status} | تاریخ: ${r.created_at || "—"}`
  );
  return editOrSend(chatId, messageId,
    `🎁 پاداش‌های کاربر

نام: ${user.first_name || "—"}
شناسه: ${referrerId}
موجودی فعلی: ${user.points}

کل دعوت‌ها: ${stats?.total || 0}
پاداش ثبت‌شده: ${stats?.credited_reward || 0}
پاداش در انتظار: ${stats?.pending_reward || 0}
پاداش لغوشده: ${stats?.revoked_reward || 0}

جزئیات دعوت‌ها (حداکثر ۴۰ مورد اخیر):
${details.join("\n\n") || "موردی وجود ندارد."}`,
    env, { inline_keyboard: [[{ text: "⬅️ بازگشت به آمار رفرال", callback_data: "a:referrals:0" }]] });
}

async function showAdminAllRewards(chatId, env, messageId, page = 0) {
  const pageSize = 8;
  const totalRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM referrals").first();
  const total = Number(totalRow?.total || 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(Number(page) || 0, pages - 1));
  const rows = await env.DB.prepare(
    "SELECT r.referrer_id, r.invitee_id, r.reward, r.status, r.created_at, " +
    "u.first_name AS referrer_name, v.first_name AS invitee_name " +
    "FROM referrals r LEFT JOIN users u ON u.user_id=r.referrer_id " +
    "LEFT JOIN users v ON v.user_id=r.invitee_id " +
    "ORDER BY r.created_at DESC LIMIT ? OFFSET ?"
  ).bind(pageSize, safePage * pageSize).all();
  const status = { credited: "ثبت‌شده ✅", pending: "در انتظار ⏳", revoked: "لغوشده ↩️" };
  const lines = (rows.results || []).map((r, i) =>
    `${i + safePage * pageSize + 1}. معرف: ${r.referrer_name || "—"} (ID: ${r.referrer_id})
دعوت‌شده: ${r.invitee_name || "—"} (ID: ${r.invitee_id})
پاداش: ${r.reward} امتیاز | ${status[r.status] || r.status}
تاریخ: ${r.created_at || "—"}`
  );
  const nav = [];
  if (safePage > 0) nav.push({ text: "◀️ قبلی", callback_data: `a:rewards:${safePage - 1}` });
  if (safePage + 1 < pages) nav.push({ text: "بعدی ▶️", callback_data: `a:rewards:${safePage + 1}` });
  const buttons = [];
  if (nav.length) buttons.push(nav);
  buttons.push([{ text: "⬅️ پنل مدیریت", callback_data: "a:home" }]);
  return editOrSend(chatId, messageId,
    `🎁 فهرست کامل پاداش‌های رفرال

تعداد کل رکوردها: ${total}
صفحه ${safePage + 1} از ${pages}

${lines.join("\n\n") || "هنوز پاداشی ثبت نشده."}`,
    env, { inline_keyboard: buttons });
}

async function adminCommand(message, env) {
  const chatId = message.chat.id;
  const userId = message.from.id;
  const command = commandOf(message.text);
  const args = argsOf(message.text);

  if (!isAdmin(userId, env)) {
    await send(chatId, "این دستور فقط برای مدیر ربات فعاله.", env);
    return;
  }

  if (command === "/admin") {
    await showAdminPanel(chatId, env);
  } else if (command === "/channels") {
    const rows = await destinations(env);
    await send(chatId, rows.length
      ? rows.map((x, i) => `${i + 1}. ${x.title}\nID: ${x.chat_id}\n${x.join_url}`).join("\n\n")
      : "هنوز مقصدی ثبت نشده.", env);
  } else if (command === "/addchannel") {
    const raw = message.text.slice(message.text.indexOf(" ") + 1);
    const parts = raw.split("|").map(x => x.trim());
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      await send(chatId, "فرمت:\n/addchannel <chat_id> | <join_url> | <title>", env);
      return;
    }
    await env.DB.prepare(
      "INSERT INTO destinations(chat_id, title, join_url, enabled) VALUES (?, ?, ?, 1) " +
      "ON CONFLICT(chat_id) DO UPDATE SET title=excluded.title, join_url=excluded.join_url, enabled=1"
    ).bind(parts[0], parts[2], parts[1]).run();
    await send(chatId, "مقصد عضویت ذخیره شد. ربات باید در آن مقصد دسترسی ادمین و مشاهده اعضا داشته باشد.", env);
  } else if (command === "/delchannel") {
    if (!args[0]) return send(chatId, "فرمت: /delchannel <chat_id>", env);
    if (String(args[0]) === MAIN_DESTINATION_ID) {
      return send(chatId, "⛔ کانال اصلی مقصد ثابت ربات است و هیچ ادمینی اجازه حذف آن را ندارد.", env);
    }
    await env.DB.prepare("DELETE FROM destinations WHERE chat_id=?").bind(args[0]).run();
    await send(chatId, "مقصد حذف شد.", env);
  } else if (command === "/setreward") {
    const reward = Number(args[0]);
    if (!Number.isInteger(reward) || reward < 0 || reward > 100000) {
      await send(chatId, "مقدار پاداش باید عدد صحیح بین ۰ تا ۱۰۰۰۰۰ باشد.", env);
      return;
    }
    await env.DB.prepare(
      "INSERT INTO settings(key,value) VALUES ('reward',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).bind(String(reward)).run();
    await send(chatId, `پاداش دعوت‌های جدید روی ${reward} امتیاز تنظیم شد.`, env);
  } else if (command === "/stats") {
    const stats = await env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM users) users, " +
      "(SELECT COUNT(*) FROM referrals WHERE status='credited') credited, " +
      "(SELECT COUNT(*) FROM referrals WHERE status='pending') pending, " +
      "(SELECT COUNT(*) FROM destinations WHERE enabled=1) destinations"
    ).first();
    await send(chatId,
      `آمار ربات\nکاربران: ${stats.users}\nدعوت‌های موفق: ${stats.credited}\nدعوت‌های در انتظار: ${stats.pending}\nمقصدهای فعال: ${stats.destinations}`,
      env
    );
  } else if (command === "/user") {
    const target = Number(args[0]);
    if (!Number.isSafeInteger(target)) return send(chatId, "فرمت: /user <user_id>", env);
    const targetUser = await getUser(target, env);
    const counts = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM referrals WHERE referrer_id=? AND status='credited'"
    ).bind(target).first();
    await send(chatId, targetUser
      ? `کاربر: ${targetUser.first_name}\nشناسه: ${targetUser.user_id}\nیوزرنیم: ${targetUser.username || "ندارد"}\nامتیاز: ${targetUser.points}\nدعوت موفق: ${counts.total}\nکپچا: ${targetUser.captcha_passed ? "تأیید شده" : "تأیید نشده"}`
      : "کاربر پیدا نشد.", env);
  } else if (command === "/pointsadd") {
    const target = Number(args[0]);
    const amount = Number(args[1]);
    const reason = args.slice(2).join(" ").slice(0, 120) || "admin_adjustment";
    if (!Number.isSafeInteger(target) || !Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1000000) {
      await send(chatId, "فرمت: /pointsadd <user_id> <amount> <reason>", env);
      return;
    }
    const exists = await getUser(target, env);
    if (!exists) return send(chatId, "کاربر پیدا نشد.", env);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET points=MAX(0, points + ?) WHERE user_id=?").bind(amount, target),
      env.DB.prepare("INSERT INTO point_logs(user_id, amount, reason) VALUES (?, ?, ?)").bind(target, amount, reason),
    ]);
    await send(chatId, "امتیاز کاربر به‌روزرسانی شد.", env);
  }
}

async function handleCaptchaCallback(query, env) {
  const parts = (query.data || "").split(":");
  const challengeId = parts[1];
  const chosen = Number(parts[2]);
  const row = await env.DB.prepare(
    "SELECT answer, expires_at FROM captcha_challenges WHERE user_id=? AND challenge_id=?"
  ).bind(query.from.id, challengeId).first();

  if (!row || row.expires_at < Math.floor(Date.now() / 1000)) {
    await answerCallback(query.id, "این آزمون منقضی شده؛ دوباره /start رو بزن.", env, true);
    return;
  }
  if (chosen !== row.answer) {
    await answerCallback(query.id, "پاسخ درست نیست؛ دوباره تلاش کن.", env, true);
    return;
  }

  const missing = await missingMemberships(query.from.id, env);
  if (missing.length) {
    await answerCallback(query.id, "هنوز عضویت همه مقصدها تأیید نشده.", env, true);
    await send(query.message.chat.id, "ابتدا در تمام مقصدهای زیر عضو شو:", env, {
      reply_markup: joinKeyboard(missing),
    });
    return;
  }

  await env.DB.prepare("UPDATE users SET captcha_passed=1 WHERE user_id=?")
    .bind(query.from.id).run();
  await env.DB.prepare("DELETE FROM captcha_challenges WHERE user_id=?").bind(query.from.id).run();
  await completeReferral(query.from.id, env);
  await answerCallback(query.id, "تأیید شد!", env);
  await send(query.message.chat.id,
    "حساب تو با موفقیت فعال شد! 🎉",
    env
  );
  await showMainPanel(query.message.chat.id, query.from.id, env);
}

async function handleCallback(query, env) {
  if (query.data?.startsWith("u:")) {
    const [scope, action, value] = query.data.split(":");
    const userId = query.from.id;
    if (action !== "home") {
      const user = await getUser(userId, env);
      if (!user?.captcha_passed) {
        await answerCallback(query.id, "ابتدا /start رو کامل کن.", env, true);
        return;
      }
    }
    await answerCallback(query.id, "انجام شد.", env);
    const chatId = query.message.chat.id;
    const messageId = query.message.message_id;
    if (action === "home") return showMainPanel(chatId, userId, env, messageId);
    if (action === "rewards") return showUserRewards(chatId, userId, env, messageId);
    if (action === "link") return showUserLink(chatId, userId, env, messageId);
    if (action === "invites") return showUserInvites(chatId, userId, env, messageId, value);
    if (action === "invite") return showInviteeDetails(chatId, userId, value, env, messageId);
    if (action === "profile") return showUserProfile(chatId, userId, env, messageId);
    if (action === "stats") return showUserStats(chatId, userId, env, messageId);
    if (action === "help") {
      return editOrSend(chatId, messageId,
        "راهنما\n۱) لینک اختصاصی‌ات رو برای دوستانت بفرست.\n۲) کاربر جدید باید با لینک تو وارد ربات بشه.\n۳) عضویت در همه مقصدها و کپچا رو کامل کنه.\n۴) بعد از تأیید، پاداش به حسابت اضافه می‌شه.\n\nاگر دعوت‌شده از هر مقصد اجباری خارج بشه، پاداش همان دعوت لغو می‌شه.",
        env, { inline_keyboard: [[{ text: "⬅️ بازگشت به پنل", callback_data: "u:home" }]] });
    }
  }
  if (query.data?.startsWith("a:")) {
    if (!isAdmin(query.from.id, env)) {
      await answerCallback(query.id, "دسترسی مدیر ندارید.", env, true);
      return;
    }
    const parts = query.data.split(":");
    const action = parts[1];
    await answerCallback(query.id, "انجام شد.", env);
    const chatId = query.message.chat.id;
    const messageId = query.message.message_id;
    if (action === "referrals") return showAdminReferralUsers(chatId, env, messageId, parts[2]);
    if (action === "userrewards") return showAdminUserRewards(chatId, env, messageId, parts[2]);
    if (action === "rewards") return showAdminAllRewards(chatId, env, messageId, parts[2]);
    if (action === "home") return showAdminPanel(chatId, env, messageId);
    if (action === "stats") return showAdminPanel(chatId, env, messageId);
    if (action === "channels") {
      const rows = await destinations(env);
      const text = rows.length
        ? "📢 مقصدهای فعال\n\n" + rows.map((x, i) => `${i + 1}. ${x.title}${String(x.chat_id) === MAIN_DESTINATION_ID ? " 🔒 (ثابت)" : ""}\nشناسه: ${x.chat_id}\n${x.join_url}`).join("\n\n")
        : "هنوز مقصدی ثبت نشده.";
      return editOrSend(chatId, messageId, text + "\n\nکانال اصلی 🔒 قابل حذف نیست. برای مدیریت سایر مقصدها از /addchannel و /delchannel استفاده کن.",
        env, { inline_keyboard: [[{ text: "⬅️ پنل مدیریت", callback_data: "a:home" }]] });
    }
    if (action === "reward") {
      const reward = await env.DB.prepare("SELECT value FROM settings WHERE key='reward'").first();
      return editOrSend(chatId, messageId,
        `💰 پاداش هر دعوت جدید: ${Number(reward?.value || 2)} امتیاز\n\nبرای تغییر مقدار از دستور زیر استفاده کن:\n/setreward NUMBER`,
        env, { inline_keyboard: [[{ text: "⬅️ پنل مدیریت", callback_data: "a:home" }]] });
    }
    if (action === "users") {
      const users = await env.DB.prepare("SELECT COUNT(*) AS total FROM users").first();
      return editOrSend(chatId, messageId,
        `👥 تعداد کاربران ثبت‌شده: ${users?.total || 0}\nبرای مشاهده جزئیات: /user USER_ID`,
        env, { inline_keyboard: [[{ text: "⬅️ پنل مدیریت", callback_data: "a:home" }]] });
    }
    if (action === "commands") {
      return editOrSend(chatId, messageId,
        "📋 دستورات مدیریتی\n/channels — فهرست مقصدها\n/addchannel CHAT_ID | JOIN_URL | TITLE — افزودن مقصد\n/delchannel CHAT_ID — حذف مقصد\n/setreward NUMBER — تغییر پاداش\n/stats — آمار کلی\n/user USER_ID — اطلاعات کاربر\n/pointsadd USER_ID AMOUNT REASON — تغییر امتیاز",
        env, { inline_keyboard: [[{ text: "⬅️ پنل مدیریت", callback_data: "a:home" }]] });
    }
  }
  if (query.data === "check_join") {
    const missing = await missingMemberships(query.from.id, env);
    if (missing.length) {
      await answerCallback(query.id, "هنوز در همه مقصدها عضو نشدی.", env, true);
      await send(query.message.chat.id, "این مقصدها هنوز عضویتت رو تأیید نکردن:", env, {
        reply_markup: joinKeyboard(missing),
      });
      return;
    }
    await answerCallback(query.id, "عضویت تأیید شد.", env);
    await issueCaptcha(query.message.chat.id, query.from.id, env);
    return;
  }
  if (query.data?.startsWith("captcha:")) {
    await handleCaptchaCallback(query, env);
  }
}

async function handleMyChatMember(update, env) {
  const event = update.my_chat_member;
  if (!event?.chat || !event?.new_chat_member) return;

  const chat = event.chat;
  const status = event.new_chat_member.status;
  const activeAdmin = status === "administrator" || status === "creator";
  const supported = ["channel", "supergroup", "group"].includes(chat.type);
  if (!supported) return;

  if (!activeAdmin) {
    if (String(chat.id) === MAIN_DESTINATION_ID) {
      for (const adminId of adminIds(env)) {
        await send(adminId,
          "⚠️ ربات از کانال اصلی خارج یا از دسترسی ادمین خارج شده است. رکورد کانال حذف نمی‌شود، اما برای بررسی عضویت کاربران باید دوباره ربات را در کانال ادمین کنید.",
          env
        ).catch(() => {});
      }
      return;
    }
    await env.DB.prepare("UPDATE destinations SET enabled=0 WHERE chat_id=?")
      .bind(String(chat.id)).run();
    return;
  }

  let joinUrl = chat.username ? `https://t.me/${chat.username}` : "";
  if (!joinUrl) {
    try {
      const invite = await tg("createChatInviteLink", {
        chat_id: chat.id,
        name: "Referral bot membership",
      }, env);
      joinUrl = invite.invite_link;
    } catch (error) {
      console.error("Could not create invite link for chat", chat.id, error);
      for (const adminId of adminIds(env)) {
        await send(adminId,
          `ربات در «${chat.title || "گروه/کانال"}» ادمین شد، اما نتوانست لینک عضویت بسازد. دسترسی ساخت لینک دعوت را به ربات بده.`,
          env
        ).catch(() => {});
      }
      return;
    }
  }

  const title = chat.title || chat.username || String(chat.id);
  await env.DB.prepare(
    "INSERT INTO destinations(chat_id, title, join_url, enabled) VALUES (?, ?, ?, 1) " +
    "ON CONFLICT(chat_id) DO UPDATE SET title=excluded.title, join_url=excluded.join_url, enabled=1"
  ).bind(String(chat.id), title, joinUrl).run();

  for (const adminId of adminIds(env)) {
    await send(adminId,
      `یک مقصد عضویت به‌صورت خودکار اضافه شد:
${title}
شناسه: ${chat.id}
برای مشاهده فهرست: /channels`,
      env
    ).catch(() => {});
  }
}

async function handleChatMember(update, env) {
  const event = update.chat_member;
  if (!event?.new_chat_member?.user) return;
  const chatId = String(event.chat.id);
  const targetId = event.new_chat_member.user.id;
  const newStatus = event.new_chat_member.status;
  const stillMember = REQUIRED_MEMBER_STATUSES.has(newStatus) ||
    (newStatus === "restricted" && Boolean(event.new_chat_member.is_member));
  if (stillMember) return;

  const destination = await env.DB.prepare(
    "SELECT chat_id FROM destinations WHERE chat_id=? AND enabled=1"
  ).bind(chatId).first();
  if (!destination) return;

  // "any": leaving any one required destination revokes the invite reward once.
  await env.DB.prepare(
    "UPDATE referrals SET status='revoked', revoked_at=CURRENT_TIMESTAMP " +
    "WHERE invitee_id=? AND status='credited'"
  ).bind(targetId).run();
}

async function processUpdate(update, env) {
  if (update.my_chat_member) {
    await handleMyChatMember(update, env);
    return;
  }
  if (update.chat_member) {
    await handleChatMember(update, env);
    return;
  }
  if (update.callback_query) {
    await handleCallback(update.callback_query, env);
    return;
  }
  const message = update.message;
  if (!message?.from || !message.chat) return;
  const command = commandOf(message.text || "");

  if (command === "/start") return handleStart(message, env);
  if (command === "/help") return showHelp(message.chat.id, env);
  if (command === "/id") return send(message.chat.id, `شناسه عددی تو: ${message.from.id}`, env);
  if (command === "/referral") {
    const user = await getUser(message.from.id, env);
    if (!user?.captcha_passed) return handleReferral(message, env);
    return showUserLink(message.chat.id, message.from.id, env);
  }
  if (command === "/points") return handlePoints(message, env);
  if (command === "/panel" || command === "/menu") return showMainPanel(message.chat.id, message.from.id, env);

  if (["/admin", "/channels", "/addchannel", "/delchannel", "/setreward", "/stats", "/user", "/pointsadd"].includes(command)) {
    return adminCommand(message, env);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "referral-bot", runtime: "cloudflare-workers" });
    }
    if (request.method !== "POST" || url.pathname !== "/telegram") {
      return new Response("Not Found", { status: 404 });
    }
    if (!authorized(request, env)) return new Response("Unauthorized", { status: 401 });
    if (!env.DB || !env.BOT_TOKEN) return json({ ok: false, error: "Worker is not configured" }, 500);

    let update;
    try {
      update = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }
    if (!Number.isInteger(update.update_id)) return json({ ok: false, error: "Invalid Telegram update" }, 400);

    try {
      const inserted = await env.DB.prepare(
        "INSERT OR IGNORE INTO processed_updates (update_id) VALUES (?)"
      ).bind(update.update_id).run();
      if (inserted.meta.changes === 0) return json({ ok: true, duplicate: true });
      await processUpdate(update, env);
      return json({ ok: true });
    } catch (error) {
      await env.DB.prepare("DELETE FROM processed_updates WHERE update_id=?")
        .bind(update.update_id).run().catch(() => {});
      console.error("Webhook processing failed:", error);
      return json({ ok: false }, 500);
    }
  },
};
