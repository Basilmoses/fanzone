import { json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";

type TelegramUpdate = {
  message?: {
    chat?: { id?: number };
    text?: string;
  };
};

export const POST: RequestHandler = async (event) => {
  const token = event.platform?.env?.TELEGRAM_BOT_TOKEN;
  const webhookSecret = event.platform?.env?.TELEGRAM_WEBHOOK_SECRET;
  const appUrl = event.platform?.env?.PUBLIC_APP_URL;

  if (!token || !webhookSecret || !appUrl) {
    return json({ error: "Telegram bot is not configured." }, { status: 503 });
  }

  const suppliedSecret = event.request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (suppliedSecret !== webhookSecret) {
    return json({ error: "Unauthorized." }, { status: 401 });
  }

  let update: TelegramUpdate;
  try {
    update = await event.request.json();
  } catch {
    return json({ ok: true });
  }

  const message = update?.message;
  const chatId = message?.chat?.id;
  const text = message?.text?.trim() ?? "";
  if (!Number.isSafeInteger(chatId) || !text.startsWith("/start")) return json({ ok: true });

  let miniAppUrl: URL;
  try {
    miniAppUrl = new URL(appUrl);
  } catch {
    return json({ error: "Mini App URL is invalid." }, { status: 503 });
  }
  if (miniAppUrl.protocol !== "https:") return json({ error: "Mini App URL must use HTTPS." }, { status: 503 });

  const result = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: "Welcome to FanZone! Open the Mini App to play quizzes, join competitions and climb the leaderboard.",
      reply_markup: {
        inline_keyboard: [[{ text: "Open FanZone", web_app: { url: miniAppUrl.toString() } }]]
      }
    })
  });

  if (!result.ok) return json({ error: "Could not reply to Telegram." }, { status: 502 });
  return json({ ok: true });
};
