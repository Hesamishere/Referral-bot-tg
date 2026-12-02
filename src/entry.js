// ورودی Worker: ماژول اسلات کنار بات اصلی (index.js) اجرا می‌شه.
import worker from "./index.js";
import { handleSlotUpdate } from "./slot.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");

    // مسیر وب‌هوک فعلی بات اصلی /telegram است.
    if (
      request.method === "POST" &&
      url.pathname === "/telegram" &&
      env.WEBHOOK_SECRET &&
      secret === env.WEBHOOK_SECRET
    ) {
      try {
        const update = await request.clone().json();
        if (update?.message) {
          ctx.waitUntil(
            handleSlotUpdate(env, update.message).catch((e) =>
              console.log("slot error", e?.message || String(e))
            )
          );
        }
      } catch (e) {
        console.log("slot update parse error", e?.message || String(e));
      }
    }

    return worker.fetch(request, env, ctx);
  },
};
