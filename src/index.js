const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function isAuthorized(request, env) {
  const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  return Boolean(env.WEBHOOK_SECRET) && supplied === env.WEBHOOK_SECRET;
}

async function telegram(method, payload, env) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram API ${method} failed: ${result.description || response.status}`);
  }
  return result.result;
}

async function handleStart(message, env) {
  const name = message.from?.first_name || "دوست";
  await telegram("sendMessage", {
    chat_id: message.chat.id,
    text: `سلام ${name} 👋\n\nبه ربات دعوت دوستان خوش اومدی.\n\nفعلاً نسخه اولیه روی Cloudflare Workers فعال شده و امکانات رفرال در مرحله بعد اضافه می‌شن.`,
  }, env);
}

async function processUpdate(update, env) {
  if (update.message?.text?.startsWith("/start")) {
    await handleStart(update.message, env);
  } else if (update.message?.text?.startsWith("/help")) {
    await telegram("sendMessage", {
      chat_id: update.message.chat.id,
      text: "راهنمای ربات به‌زودی تکمیل می‌شود.",
    }, env);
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

    if (!isAuthorized(request, env)) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (!env.DB || !env.BOT_TOKEN) {
      return json({ ok: false, error: "Worker is not configured" }, 500);
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }

    if (!Number.isInteger(update.update_id)) {
      return json({ ok: false, error: "Invalid Telegram update" }, 400);
    }

    try {
      const inserted = await env.DB.prepare(
        "INSERT OR IGNORE INTO processed_updates (update_id) VALUES (?)"
      ).bind(update.update_id).run();

      if (inserted.meta.changes === 0) {
        return json({ ok: true, duplicate: true });
      }

      await processUpdate(update, env);
      return json({ ok: true });
    } catch (error) {
      // Remove the marker so Telegram's retry can process this update again.
      await env.DB.prepare(
        "DELETE FROM processed_updates WHERE update_id = ?"
      ).bind(update.update_id).run().catch(() => {});
      console.error("Webhook processing failed:", error);
      return json({ ok: false }, 500);
    }
  },
};
