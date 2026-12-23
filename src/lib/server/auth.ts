import type { RequestEvent } from "@sveltejs/kit";
import { database } from "./db";
import { scrypt } from "node:crypto";
import { pbkdf2Async } from "@noble/hashes/pbkdf2";
import { sha256 } from "@noble/hashes/sha256";

const SESSION_COOKIE = "fz_session";
const SESSION_SECONDS = 60 * 60 * 24 * 30;
const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function digestHex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 5, maxmem: 64 * 1024 * 1024 };
const DUMMY_PASSWORD_HASH = "scrypt-v1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function deriveScrypt(password: string, salt: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, SCRYPT_OPTIONS, (error, key) => {
      if (error) reject(error);
      else resolve(new Uint8Array(key));
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const result = await deriveScrypt(password, salt);
  return "scrypt-v1$" + base64Url(salt) + "$" + base64Url(result);
}

function equalBytes(candidate: Uint8Array, expected: Uint8Array): boolean {
  if (candidate.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < candidate.length; index += 1) difference |= candidate[index] ^ expected[index];
  return difference === 0;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const parts = stored.split("$");
    if (parts[0] === "scrypt-v1" && parts.length === 3) {
      const salt = fromBase64Url(parts[1]);
      const expected = fromBase64Url(parts[2]);
      if (salt.length !== 16 || expected.length !== 32) return false;
      return equalBytes(await deriveScrypt(password, salt), expected);
    }
    // Preserve access to accounts created with the original PBKDF2 format.
    if (parts[0] === "pbkdf2-sha256" && parts.length === 4) {
      const iterations = Number(parts[1]);
      const salt = fromBase64Url(parts[2]);
      const expected = fromBase64Url(parts[3]);
      if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 600000 ||
          salt.length !== 16 || expected.length !== 32) return false;
      const candidate = await pbkdf2Async(sha256, encoder.encode(password), salt, { c: iterations, dkLen: 32 });
      return equalBytes(candidate, expected);
    }
    return false;
  } catch {
    return false;
  }
}

export function dummyPasswordHash(): string { return DUMMY_PASSWORD_HASH; }

export function normaliseEmail(value: string): string {
  return value.trim().toLowerCase();
}

async function authBucket(event: RequestEvent, email: string): Promise<string> {
  const ip = event.request.headers.get("CF-Connecting-IP")
    ?? event.request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    ?? "unknown";
  return digestHex(ip + "\u0000" + email);
}

export async function allowAuthAttempt(event: RequestEvent, email: string): Promise<boolean> {
  const db = database(event.platform);
  const bucket = await authBucket(event, email);
  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare(
    "INSERT INTO auth_rate_limits (bucket, window_started_at, attempts) VALUES (?, ?, 1) " +
    "ON CONFLICT(bucket) DO UPDATE SET " +
    "attempts = CASE WHEN auth_rate_limits.window_started_at <= ? THEN 1 ELSE auth_rate_limits.attempts + 1 END, " +
    "window_started_at = CASE WHEN auth_rate_limits.window_started_at <= ? THEN ? ELSE auth_rate_limits.window_started_at END " +
    "RETURNING attempts"
  ).bind(bucket, now, now - 900, now - 900, now).first<{ attempts: number }>();
  return (row?.attempts ?? 1) <= 10;
}

export async function authRetryAfter(event: RequestEvent, email: string): Promise<number> {
  const row = await database(event.platform).prepare(
    "SELECT window_started_at AS windowStartedAt FROM auth_rate_limits WHERE bucket = ?"
  ).bind(await authBucket(event, email)).first<{ windowStartedAt: number }>();
  return Math.max(1, (row?.windowStartedAt ?? Math.floor(Date.now() / 1000)) + 900 - Math.floor(Date.now() / 1000));
}

export async function clearAuthAttempts(event: RequestEvent, email: string): Promise<void> {
  await database(event.platform).prepare("DELETE FROM auth_rate_limits WHERE bucket = ?")
    .bind(await authBucket(event, email)).run();
}

export async function currentUser(event: RequestEvent): Promise<FanZoneUser | null> {
  const token = event.cookies.get(SESSION_COOKIE);
  if (!token) return null;
  const db = database(event.platform);
  const now = Math.floor(Date.now() / 1000);
  const user = await db.prepare(
    "SELECT users.id, users.display_name AS displayName, users.email " +
    "FROM sessions JOIN users ON users.id = sessions.user_id " +
    "WHERE sessions.token_hash = ? AND sessions.expires_at > ?"
  ).bind(await digestHex(token), now).first<FanZoneUser>();
  return user ?? null;
}

export async function createSession(event: RequestEvent, userId: string): Promise<void> {
  const token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + SESSION_SECONDS;
  await database(event.platform).prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)"
  ).bind(await digestHex(token), userId, expiresAt, now).run();
  event.cookies.set(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    secure: event.url.protocol === "https:",
    sameSite: "lax",
    maxAge: SESSION_SECONDS,
    expires: new Date(expiresAt * 1000)
  });
}

export async function destroySession(event: RequestEvent): Promise<void> {
  const token = event.cookies.get(SESSION_COOKIE);
  if (token) {
    await database(event.platform).prepare("DELETE FROM sessions WHERE token_hash = ?")
      .bind(await digestHex(token)).run();
  }
  event.cookies.delete(SESSION_COOKIE, { path: "/" });
}
