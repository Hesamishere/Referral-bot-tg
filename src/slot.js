const BOT_API = (token, method) => `https://api.telegram.org/bot${token}/${method}`;

const JACKPOTS = { bar: 1, grape: 22, lemon: 43, "777": 64 };
const NAMES = { bar: "BAR", grape: "🍇🍇🍇", lemon: "🍋🍋🍋", "777": "7️⃣7️⃣7️⃣" };
const MEDALS = ["🥇", "🥈", "🥉"];

const ADMIN_ONLY = true; // false = هر عضوی می‌تونه بازی بسازه
const MAX_LIMIT = 50;
const ANIMATION_MS = 2500;

async function tg(env, method, payload = {}) {
  const res = await fetch(BOT_API(env.BOT_TOKEN, method), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.description || `Telegram API error: ${method}`);
  return data.result;
}

const send = (env, chatId, text, replyTo) =>
  tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
  });

const esc = (s) => String(s ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const faNum = (n) => String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[d]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fullName = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || "کاربر";
const mentionById = (id, name) => `<a href="tg://user?id=${id}">${esc(name)}</a>`;

let tablesReady = false;
async function ensureTables(env) {
  if (tablesReady) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS slot_games (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, target TEXT NOT NULL, max_winners INTEGER NOT NULL, creator_id TEXT NOT NULL, creator_name TEXT NOT NULL, start_date INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open')"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS slot_games_open ON slot_games(chat_id,status)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS slot_winners (game_id INTEGER NOT NULL, user_id TEXT NOT NULL, user_name TEXT NOT NULL, hit TEXT NOT NULL, place INTEGER NOT NULL, won_at INTEGER NOT NULL, PRIMARY KEY(game_id,user_id))"),
  ]);
  tablesReady = true;
}

async function isGroupAdmin(env, chatId, userId) {
  try {
    const m = await tg(env, "getChatMember", { chat_id: chatId, user_id: userId });
    return ["administrator", "creator"].includes(m.status);
  } catch {
    return false;
  }
}

// هم‌خوان با ضدلینک: اگه کانال اجباری فعاله، دایس عضو‌نشده‌ها حساب نمی‌شه
async function eligible(env, msg) {
  // group_settings belongs to anti-link deployments and may not exist in this bot's D1.
  // Its absence must not prevent slot dice from being processed.
  let row = null;
  try {
    row = await env.DB.prepare("SELECT config_json FROM group_settings WHERE chat_id=?")
      .bind(String(msg.chat.id)).first();
  } catch (error) {
    console.log("slot membership settings unavailable; allowing dice", error?.message || String(error));
    return true;
  }

  let cfg = {};
  try { cfg = JSON.parse(row?.config_json || "{}"); } catch {}
  if (!cfg.channel) return true;
  if ((cfg.vips || []).includes(msg.from.id)) return true;
  try {
    const m = await tg(env, "getChatMember", { chat_id: cfg.channel, user_id: msg.from.id });
    const joined = ["member", "administrator", "creator"].includes(m.status) || (m.status === "restricted" && m.is_member);
    if (joined) return true;
  } catch {
    return true;
  }
  return isGroupAdmin(env, msg.chat.id, msg.from.id);
}

const HELP =
  "📖 <b>راهنمای مسابقه اسلات</b>\n\n" +
  "<code>/bar 777 3</code> ← ست ۷۷۷، سه برنده\n" +
  "<code>/bar lemon 5</code> ← ست لیمو، پنج برنده\n" +
  "<code>/bar grape</code> | <code>/bar bar</code> | <code>/bar all</code>\n" +
  "<code>/bar 4</code> ← هر ست کامل، چهار برنده\n" +
  "<code>/bar stop</code> ← توقف بازی\n\n" +
  "اگه عدد ننویسی، فقط یک برنده داریم.";

async function startGame(env, msg, rest) {
  const chatId = msg.chat.id;

  if (ADMIN_ONLY && !(await isGroupAdmin(env, chatId, msg.from.id))) {
    return send(env, chatId, "🔒 فقط ادمین‌ها می‌تونن مسابقه بسازن.", msg.message_id);
  }

  const parts = String(rest || "").trim().split(/\s+/).filter(Boolean);
  const arg = (parts[0] || "all").toLowerCase();

  if (arg === "stop" || arg === "توقف") {
    const r = await env.DB.prepare("UPDATE slot_games SET status='cancelled' WHERE chat_id=? AND status='open'")
      .bind(String(chatId)).run();
    return send(
      env, chatId,
      r.meta?.changes ? "🛑 مسابقه متوقف شد. تا دور بعد! 👋" : "الان مسابقه‌ی فعالی نداریم 🤷‍♂️",
      msg.message_id
    );
  }

  let target = arg;
  let countStr = parts[1];
  if (/^\d+$/.test(arg) && !(arg in JACKPOTS)) {
    target = "all";
    countStr = arg;
  }
  if (target !== "all" && !(target in JACKPOTS)) return send(env, chatId, HELP, msg.message_id);

  const max = Math.min(Math.max(parseInt(countStr, 10) || 1, 1), MAX_LIMIT);

  await env.DB.prepare("UPDATE slot_games SET status='cancelled' WHERE chat_id=? AND status='open'")
    .bind(String(chatId)).run();
  await env.DB.prepare(
    "INSERT INTO slot_games(chat_id,target,max_winners,creator_id,creator_name,start_date) VALUES(?,?,?,?,?,?)"
  ).bind(String(chatId), target, max, String(msg.from.id), fullName(msg.from), msg.date).run();

  const label = target === "all" ? "هر ست کامل" : `ست کامل ${NAMES[target]}`;
  return send(
    env, chatId,
    `🎰✨ <b>مسابقه‌ی اسلات شروع شد!</b> ✨🎰\n\n` +
      `🎯 هدف: ${label}\n` +
      `🏆 ظرفیت برنده‌ها: <b>${faNum(max)} نفر</b>\n` +
      `👤 برگزارکننده: ${mentionById(msg.from.id, fullName(msg.from))}\n\n` +
      `ایموجی 🎰 رو بفرست و شانستو امتحان کن! 🍀`
  );
}

async function handleDice(env, msg) {
  if (msg.forward_origin || msg.forward_date || msg.via_bot) return;

  const game = await env.DB.prepare(
    "SELECT * FROM slot_games WHERE chat_id=? AND status='open' ORDER BY id DESC LIMIT 1"
  ).bind(String(msg.chat.id)).first();
  if (!game || msg.date < game.start_date) return;

  const hit = Object.keys(JACKPOTS).find(
    (k) => JACKPOTS[k] === msg.dice.value && (game.target === "all" || game.target === k)
  );
  if (!hit) return;
  if (!(await eligible(env, msg))) return;

  // ثبت اتمیک: ظرفیت رعایت می‌شه و هر نفر فقط یک بار
  const ins = await env.DB.prepare(
    "INSERT OR IGNORE INTO slot_winners(game_id,user_id,user_name,hit,place,won_at) " +
      "SELECT ?1,?2,?3,?4,(SELECT COUNT(*) FROM slot_winners WHERE game_id=?1)+1,?5 " +
      "WHERE (SELECT COUNT(*) FROM slot_winners WHERE game_id=?1) < " +
      "(SELECT max_winners FROM slot_games WHERE id=?1 AND status='open')"
  ).bind(game.id, String(msg.from.id), fullName(msg.from), hit, Math.floor(Date.now() / 1000)).run();
  if (!ins.meta?.changes) return;

  const row = await env.DB.prepare("SELECT place FROM slot_winners WHERE game_id=? AND user_id=?")
    .bind(game.id, String(msg.from.id)).first();
  const place = Number(row?.place || 1);
  const max = Number(game.max_winners);

  let finished = false;
  if (place >= max) {
    const done = await env.DB.prepare("UPDATE slot_games SET status='done' WHERE id=? AND status='open'")
      .bind(game.id).run();
    finished = Number(done.meta?.changes || 0) === 1;
  }

  await wait(ANIMATION_MS);

  await send(
    env, msg.chat.id,
    `🎉🎰 <b>جکپات!</b> 🎰🎉\n\n` +
      `${MEDALS[place - 1] || "🏅"} ${mentionById(msg.from.id, fullName(msg.from))} ست کامل ${NAMES[hit]} آورد!\n` +
      `✨ نفر <b>${faNum(place)}</b> از <b>${faNum(max)}</b> برنده` +
      (place < max ? `\n⏳ ${faNum(max - place)} جای خالی مونده!` : ""),
    msg.message_id
  );

  if (!finished) return;
  await wait(1000);
  const winners = await env.DB.prepare(
    "SELECT user_id,user_name FROM slot_winners WHERE game_id=? ORDER BY place"
  ).bind(game.id).all();
  const list = (winners.results || [])
    .map((w, i) => `${MEDALS[i] || "🏅"} ${mentionById(w.user_id, w.user_name)}`)
    .join("\n");
  await send(
    env, msg.chat.id,
    `🏁🎊 <b>مسابقه به پایان رسید!</b> 🎊🏁\n\n` +
      `ظرفیت برنده‌ها تکمیل شد و این عزیزان، ستاره‌های امشب بودن:\n\n` +
      `${list}\n\n` +
      `👑 برگزارکننده: ${mentionById(game.creator_id, game.creator_name)}\n\n` +
      `🥳 به همه‌ی برنده‌ها تبریک می‌گیم! ممنون از همه‌ی شرکت‌کننده‌ها 💛`
  );
}

export async function handleSlotUpdate(env, msg) {
  if (!["group", "supergroup"].includes(msg.chat?.type)) return;
  if (!msg.from || msg.from.is_bot) return;

  const m = (msg.text || "").match(/^\/bar(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (m) {
    await ensureTables(env);
    return startGame(env, msg, m[1]);
  }
  if (msg.dice?.emoji === "🎰") {
    await ensureTables(env);
    return handleDice(env, msg);
  }
}
