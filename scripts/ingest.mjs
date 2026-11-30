#!/usr/bin/env node
// Adds one reading to the encrypted data file.
// Input:  PAYLOAD env var (JSON from repository_dispatch client_payload)
//         PASSPHRASE env var (GitHub Actions secret DASHBOARD_PASSPHRASE)
// Output: data/readings.enc  (gzip + AES-256-GCM, key from PBKDF2-SHA256)
//
// Commands:
//   node scripts/ingest.mjs            add the reading in PAYLOAD
//   node scripts/ingest.mjs --dump     print decrypted readings (local check)

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { webcrypto as crypto } from "node:crypto";

const DATA_FILE = process.env.DATA_FILE || "data/readings.enc";
const ITERATIONS = 250000;
const MAX_READINGS = 50000;

const b64 = (buf) => Buffer.from(buf).toString("base64");
const unb64 = (s) => new Uint8Array(Buffer.from(s, "base64"));

async function deriveKey(passphrase, salt, iterations) {
  const base = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function decryptFile(obj, passphrase) {
  const key = await deriveKey(passphrase, unb64(obj.salt), obj.iter);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(obj.iv) }, key, unb64(obj.ct));
  return JSON.parse(gunzipSync(Buffer.from(plain)).toString("utf8"));
}

export async function encryptFile(data, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, ITERATIONS);
  const zipped = gzipSync(Buffer.from(JSON.stringify(data), "utf8"), { level: 9 });
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, zipped);
  return { v: 1, kdf: "PBKDF2-SHA256", iter: ITERATIONS, cipher: "AES-256-GCM",
           gzip: true, salt: b64(salt), iv: b64(iv), ct: b64(ct) };
}

// ---- reading validation -------------------------------------------------
const num = (v, min, max) => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[^0-9.\-]/g, ""));
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  return Math.round(n * 100) / 100;
};
const bool = (v) => {
  if (typeof v === "boolean") return v;
  if (v === null || v === undefined || v === "") return undefined;
  const s = String(v).trim().toLowerCase();
  if (["true", "yes", "1", "on"].includes(s)) return true;
  if (["false", "no", "0", "off"].includes(s)) return false;
  return undefined;
};
const text = (v, max = 40) => {
  if (v === null || v === undefined) return undefined;
  const s = String(v).replace(/[^\w .,()+\-]/g, "").trim().slice(0, max);
  return s || undefined;
};

export function cleanReading(raw, now = new Date()) {
  const p = raw && typeof raw.reading === "object" && raw.reading !== null ? raw.reading : raw || {};
  let ts = new Date(p.ts);
  // Reject missing, unparseable, or far-future timestamps.
  if (isNaN(ts) || ts.getTime() > now.getTime() + 10 * 60 * 1000 || ts.getFullYear() < 2020) ts = now;
  const source = ["phone", "mac", "manual"].includes(String(p.source).toLowerCase())
    ? String(p.source).toLowerCase() : "phone";

  let level = num(p.battery_level, 0, 100);
  // Shortcuts can report 0-1 on some versions; scale it.
  if (level !== undefined && level > 0 && level <= 1 && String(p.battery_level).includes(".")) level = Math.round(level * 100);

  let brightness = num(p.brightness, 0, 100);
  if (brightness !== undefined && brightness <= 1) brightness = Math.round(brightness * 100);

  const r = {
    ts: ts.toISOString(),
    source,
    battery_level: level,
    charging: bool(p.charging),
    connected: bool(p.connected),
    health_pct: num(p.health_pct, 1, 110),
    cycle_count: num(p.cycle_count, 0, 10000),
    design_mah: num(p.design_mah, 100, 10000),
    max_mah: num(p.max_mah, 100, 10000),
    temp_c: num(p.temp_c, -20, 80),
    voltage_mv: num(p.voltage_mv, 2000, 5000),
    storage_total_gb: num(p.storage_total_gb, 1, 4096),
    storage_free_gb: num(p.storage_free_gb, 0, 4096),
    brightness,
    ios: text(p.ios, 16),
    model: text(p.model, 40),
    low_power: bool(p.low_power),
  };
  for (const k of Object.keys(r)) if (r[k] === undefined) delete r[k];
  const metricKeys = Object.keys(r).filter((k) => !["ts", "source", "ios", "model"].includes(k));
  if (metricKeys.length === 0) throw new Error("Reading has no metrics; nothing to store.");
  return r;
}

async function loadReadings(passphrase) {
  if (!existsSync(DATA_FILE)) return [];
  const obj = JSON.parse(await readFile(DATA_FILE, "utf8"));
  const data = await decryptFile(obj, passphrase);
  return Array.isArray(data.readings) ? data.readings : [];
}

async function main() {
  const passphrase = process.env.PASSPHRASE;
  if (!passphrase || passphrase.length < 8) {
    console.error("DASHBOARD_PASSPHRASE secret is missing or shorter than 8 characters.");
    process.exit(2);
  }
  if (process.argv.includes("--dump")) {
    console.log(JSON.stringify(await loadReadings(passphrase), null, 2));
    return;
  }
  let payload;
  try { payload = JSON.parse(process.env.PAYLOAD || "{}"); }
  catch { console.error("PAYLOAD is not valid JSON."); process.exit(3); }

  let reading;
  try { reading = cleanReading(payload); }
  catch (e) { console.error(e.message); process.exit(5); }
  let readings;
  try { readings = await loadReadings(passphrase); }
  catch (e) {
    console.error("Could not decrypt existing data. The passphrase secret may have changed.");
    process.exit(4);
  }
  // Skip exact duplicates (same source + timestamp).
  if (!readings.some((x) => x.ts === reading.ts && x.source === reading.source)) readings.push(reading);
  readings.sort((a, b) => a.ts.localeCompare(b.ts));
  if (readings.length > MAX_READINGS) readings = readings.slice(-MAX_READINGS);

  const out = await encryptFile({ updated: new Date().toISOString(), readings }, passphrase);
  await mkdir(DATA_FILE.split("/").slice(0, -1).join("/") || ".", { recursive: true });
  await writeFile(DATA_FILE, JSON.stringify(out));
  console.log(`Stored ${reading.source} reading. Total readings: ${readings.length}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
