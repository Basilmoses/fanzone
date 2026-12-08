import { json } from "@sveltejs/kit";
import { createSession, hashPassword } from "$lib/server/auth";
import { database } from "$lib/server/db";
import type { RequestHandler } from "./$types";

const encoder = new TextEncoder();
const MAX_AUTH_AGE_SECONDS = 60 * 10;

type TelegramUser = {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
};

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmac(keyBytes: Uint8Array, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function validateInitData(initData: string, botToken: string): Promise<TelegramUser | null> {
  if (!initData || initData.length > 10_000) return null;

  const params = new URLSearchParams(initData);
  const fields = new Map<string, string>();
  for (const [key, value] of params.entries()) {
    if (fields.has(key)) return null;
    fields.set(key, value);
  }

  const receivedHash = fields.get("hash");
  const authDate = Number(fields.get("auth_date"));
  const rawUser = fields.get("user");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash) || !rawUser) return null;
  if (!Number.isSafeInteger(authDate)) return null;

  const now = Math.floor(Date.now() / 1000);
  if (authDate > now + 30 || now - authDate > MAX_AUTH_AGE_SECONDS) return null;

  fields.delete("hash");
  const checkString = [...fields.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => key + "=" + value)
    .join("\n");

  const secretKey = await hmac(encoder.encode("WebAppData"), botToken);
  const expectedHash = bytesToHex(await hmac(secretKey, checkString));
  if (!constantTimeEqual(expectedHash, receivedHash.toLowerCase())) return null;

  try {
    const user: unknown = JSON.parse(rawUser);
    if (!user || typeof user !== "object") return null;
    const candidate = user as Partial<TelegramUser>;
    if (!Number.isSafeInteger(candidate.id) || (candidate.id ?? 0) <= 0) return null;
    if (typeof candidate.first_name !== "string" || !candidate.first_name.trim()) return null;
    return candidate as TelegramUser;
  } catch {
    return null;
  }
}

function displayNameFor(user: TelegramUser): string {
  const name = [user.first_name, user.last_name]
    .filter((part): part is string => typeof part === "string")
    .join(" ")
    .trim()
    .replace(/\s+/g, " ");
  return (name || (user.username ? "@" + user.username : "FanZone player")).slice(0, 40);
}

export const POST: RequestHandler = async (event) => {
  const botToken = event.platform?.env?.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    return json({ error: "Telegram sign-in is not configured yet." }, { status: 503 });
  }

  let input: { initData?: unknown };
  try {
    input = await event.request.json();
  } catch {
    return json({ error: "Open FanZone from Telegram to sign in." }, { status: 400 });
  }

  const initData = input && typeof input.initData === "string" ? input.initData : "";
  const telegramUser = await validateInitData(initData, botToken);
  if (!telegramUser) {
    return json({ error: "Telegram sign-in expired or could not be verified. Reopen FanZone in Telegram." }, { status: 401 });
  }

  try {
    const db = database(event.platform);
    const telegramId = String(telegramUser.id);
    let user = await db.prepare(
      "SELECT id, display_name AS displayName, email FROM users WHERE telegram_id = ?"
    ).bind(telegramId).first<{ id: string; displayName: string; email: string }>();

    if (user && event.locals.user && user.id !== event.locals.user.id) {
      return json({ error: "This Telegram account is linked to a different FanZone account. Sign out first." }, { status: 409 });
    }

    if (!user && event.locals.user) {
      const username = typeof telegramUser.username === "string" ? telegramUser.username.slice(0, 64) : null;
      const photoUrl = typeof telegramUser.photo_url === "string" && telegramUser.photo_url.length <= 2048
        ? telegramUser.photo_url
        : null;
      try {
        await db.prepare(
          "UPDATE users SET telegram_id = ?, telegram_username = ?, telegram_photo_url = ?, display_name = ? " +
          "WHERE id = ? AND telegram_id IS NULL"
        ).bind(telegramId, username, photoUrl, displayNameFor(telegramUser), event.locals.user.id).run();
      } catch {
        return json({ error: "This Telegram account could not be linked. Sign out and try again." }, { status: 409 });
      }
      user = await db.prepare(
        "SELECT id, display_name AS displayName, email FROM users WHERE telegram_id = ?"
      ).bind(telegramId).first<{ id: string; displayName: string; email: string }>();
      if (!user || user.id !== event.locals.user.id) {
        return json({ error: "This Telegram account could not be linked to your FanZone account." }, { status: 409 });
      }
    }

    if (!user) {
      const id = crypto.randomUUID();
      const now = Math.floor(Date.now() / 1000);
      const email = "telegram-" + telegramId + "@users.fanzone.invalid";
      const password = crypto.randomUUID() + crypto.randomUUID();
      const passwordHash = await hashPassword(password);
      const username = typeof telegramUser.username === "string" ? telegramUser.username.slice(0, 64) : null;
      const photoUrl = typeof telegramUser.photo_url === "string" && telegramUser.photo_url.length <= 2048
        ? telegramUser.photo_url
        : null;

      try {
        await db.prepare(
          "INSERT INTO users (id, display_name, email, password_hash, created_at, telegram_id, telegram_username, telegram_photo_url) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(id, displayNameFor(telegramUser), email, passwordHash, now, telegramId, username, photoUrl).run();
      } catch {
        // A parallel first launch can win the unique Telegram ID insert.
      }

      user = await db.prepare(
        "SELECT id, display_name AS displayName, email FROM users WHERE telegram_id = ?"
      ).bind(telegramId).first<{ id: string; displayName: string; email: string }>();
    } else {
      const username = typeof telegramUser.username === "string" ? telegramUser.username.slice(0, 64) : null;
      const photoUrl = typeof telegramUser.photo_url === "string" && telegramUser.photo_url.length <= 2048
        ? telegramUser.photo_url
        : null;
      await db.prepare(
        "UPDATE users SET display_name = ?, telegram_username = ?, telegram_photo_url = ? WHERE telegram_id = ?"
      ).bind(displayNameFor(telegramUser), username, photoUrl, telegramId).run();
      user.displayName = displayNameFor(telegramUser);
    }

    if (!user) return json({ error: "Could not create your FanZone account." }, { status: 503 });
    await createSession(event, user.id);
    return json({
      user: { id: user.id, displayName: user.displayName, email: user.email, authProvider: "telegram" }
    });
  } catch {
    return json({ error: "Telegram sign-in is temporarily unavailable." }, { status: 503 });
  }
};
