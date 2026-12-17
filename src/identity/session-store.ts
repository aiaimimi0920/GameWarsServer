import { bytesToHex } from "../traffic/cache";
import { type NAccountEnv, naccountConfig } from "./naccount-config";

const SHARED_ENCODER = new TextEncoder();
const SHARED_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
let cachedSessionKey: { raw: string; key: CryptoKey } | undefined;

export function authContext(env: NAccountEnv, purpose: string) {
  const { issuer, clientId, redirectUri } = naccountConfig(env);
  return JSON.stringify([issuer, clientId, redirectUri, purpose]);
}

export function sessionHash(env: NAccountEnv, value: string) {
  return hash(authContext(env, `session-id:${value}`));
}

export function randomSecret() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hash(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", SHARED_ENCODER.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export async function pkce(verifier: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", SHARED_ENCODER.encode(verifier)),
  );
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function encryptionKey(env: NAccountEnv) {
  const raw = env.NACCOUNT_SESSION_KEY ?? "";
  if (cachedSessionKey && cachedSessionKey.raw === raw) {
    return cachedSessionKey.key;
  }
  const bytes = Uint8Array.from(raw.match(/../g) ?? [], (v) => Number.parseInt(v, 16));
  const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  cachedSessionKey = { raw, key };
  return key;
}

export async function seal(env: NAccountEnv, value: string, context: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: SHARED_ENCODER.encode(context) },
    await encryptionKey(env),
    SHARED_ENCODER.encode(value),
  );
  return `${btoa(String.fromCharCode(...iv))}.${btoa(String.fromCharCode(...new Uint8Array(data)))}`;
}

export async function unseal(env: NAccountEnv, value: string, context: string) {
  const [iv, data] = value.split(".").map((v) => Uint8Array.from(atob(v), (c) => c.charCodeAt(0)));
  if (!iv || !data || iv.length !== 12) throw new Error("SESSION_CIPHERTEXT_INVALID");
  return SHARED_DECODER.decode(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: SHARED_ENCODER.encode(context) },
      await encryptionKey(env),
      data,
    ),
  );
}

export async function expireAuth(db: D1Database) {
  const now = Date.now();
  const result = await db.batch([
    db
      .prepare(
        "DELETE FROM auth_transactions WHERE state_hash IN (SELECT state_hash FROM auth_transactions WHERE expires_at <= ? ORDER BY expires_at LIMIT 100)",
      )
      .bind(now),
    db
      .prepare(
        "DELETE FROM auth_sessions WHERE session_hash IN (SELECT session_hash FROM auth_sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT 100)",
      )
      .bind(now),
  ]);
  return result.reduce((sum, item) => sum + item.meta.changes, 0);
}
