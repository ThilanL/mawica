// Dev-only: renders the envelope stills used by the sharing-preview artwork from the cinematic card's own 3D scene (no names on them).
// Output: scripts/share/src/*.webp, the inputs of build-plates.mts. Needs the DEV server (the scene's time switch is off in production).
//   BASE=http://localhost:3010 node scripts/share/render-envelope.mjs
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

const BASE = process.env.BASE || "http://localhost:3010";
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT = "scripts/share/src";
/** Seconds into the scene: sealed and at rest; open, glowing, with the card rising. */
const STILLS = { "envelope-sealed": 7.4, "envelope-open": 10.2 };
const W = 1280, H = 800;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT, { recursive: true });

const port = 9840 + Math.floor(Math.random() * 20), dir = mkdtempSync(join(tmpdir(), "share-env-"));
const chrome = spawn(CHROME, ["--headless=new", "--no-first-run", "--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist", `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, "about:blank"], { stdio: "ignore" });
let page; for (let i = 0; i < 60 && !page; i++) { try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); } catch { /* starting */ } if (!page) await sleep(250); }
const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) pending.get(d.id)(d.result ?? d.error); };
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, returnByValue: true }))?.result?.value;
try {
  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "document.addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = 'nextjs-portal,.cin-pill,.cin-page,.cin-end,[data-testid=cinema-stats]{display:none!important}'; document.head.appendChild(s); });" });
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1.5, mobile: false });
  for (const [name, t] of Object.entries(STILLS)) {
    await send("Page.navigate", { url: `${BASE}/lab/cinema?cinemaT=${t}&to=&from=&msg=&noperfguard=1` });
    let ok = false;
    for (let i = 0; i < 120 && !ok; i++) { ok = await ev("!!document.querySelector('[data-cinema][data-renderer=webgl] canvas')"); await sleep(250); }
    if (!ok) throw new Error(`${name}: the 3D scene did not start`);
    await sleep(6000);
    const shot = await send("Page.captureScreenshot", { format: "png" });
    const file = join(OUT, `${name}.webp`);
    await sharp(Buffer.from(shot.data, "base64")).resize({ width: W }).webp({ quality: 90, effort: 6 }).toFile(file);
    console.log(`${file} ${(statSync(file).size / 1024).toFixed(0)} KB`);
  }
} finally { try { ws.close(); } catch { /* */ } chrome.kill(); try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* */ } }
