// Slot module is processed on the same Telegram webhook as the main bot.
import worker from "./index.js";
import { handleSlotUpdate } from "./slot.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");

    if (
      request.method === "POST" &&
      url.pathname === "/telegram" &&
      env.WEBHOOK_SECRET &&
      secret === env.WEBHOOK_SECRET
    ) {
      try {
        const update = await request.clone().json();
        if (update?.message) {
          // Await slot processing so errors are visible before the webhook invocation ends.
          await handleSlotUpdate(env, update.message);
        }
      } catch (error) {
        console.error("slot webhook processing failed:", error?.stack || error?.message || String(error));
        // Make command failures visible in the group instead of silently swallowing them.
        try {
          const update = await request.clone().json();
          const msg = update?.message;
          if (msg?.chat?.id && msg?.text?.trim().startsWith("/bar")) {
            await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                chat_id: msg.chat.id,
                text: "⚠️ اجرای دستور اسلات با خطا مواجه شد. لطفاً گزارش خطای Worker را بررسی کنید.",
                reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true }
              })
            });
          }
        } catch (notifyError) {
          console.error("slot error notification failed:", notifyError?.message || String(notifyError));
        }
      }
    }

    return worker.fetch(request, env, ctx);
  },
};
