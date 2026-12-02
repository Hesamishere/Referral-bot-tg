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

async function destinations(env) {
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
        await env.DB.prepare(
          "INSERT OR IGNORE INTO referrals(invitee_id, referrer_id, reward, status) VALUES (?, ?, ?, 'pending')"
        ).bind(user.id, referrer.referrer_id, reward).run();
      }
    }
  }

  const current = await getUser(user.id, env);
  if (current?.captcha_passed) {
    await send(message.chat.id, "خوش برگشتی! برای دریافت لینک اختصاصی دعوتت دستور /referral رو بزن.\nبرای راهنما: /help", env);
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
    await send(chatId,
      "پنل مدیریت (دستوری)\n/channels - فهرست مقصدها\n/addchannel <chat_id> | <join_url> | <title> - افزودن مقصد\n/delchannel <chat_id> - حذف مقصد\n/setreward <number> - تغییر پاداش هر دعوت\n/stats - آمار کلی\n/user <user_id> - اطلاعات کاربر\n/pointsadd <user_id> <amount> <reason> - تغییر امتیاز",
      env
    );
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
    "حساب تو با موفقیت فعال شد! 🎉\nبرای دریافت لینک دعوت اختصاصی /referral رو بزن.\nبرای دیدن امتیاز /points",
    env
  );
}

async function handleCallback(query, env) {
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
  if (command === "/referral") return handleReferral(message, env);
  if (command === "/points") return handlePoints(message, env);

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
