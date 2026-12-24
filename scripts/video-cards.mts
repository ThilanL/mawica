/**
 * Standard video card import workflow (docs/standard-video-cards/IMPORT-WORKFLOW.md).
 *
 *   npm run video-cards -- plan   --source <dir> --intake <intake.json>   dry run: validate, checksum, probe, report; writes nothing
 *   npm run video-cards -- apply  --source <dir> --intake <intake.json>   new versions (original + light file + poster), upsert the catalogue
 *   npm run video-cards -- verify                                          check every catalogued asset on disk (no ffmpeg needed for
 *                                                                          the checksum part; ffprobe is used when available)
 *   npm run video-cards -- share                                           adds the 1200x630 link-preview picture to cards without one
 *
 * Provenance (import-core.ts): the full-quality file is the unmodified original with its Leonardo C2PA content credentials; the light
 * file and poster carry them forward as their parent ingredient. apply needs c2patool on PATH and MAWICA_C2PA_CERT (certificate chain)
 * and MAWICA_C2PA_KEY (PKCS#8 key), both kept outside the repository. verify validates every manifest when c2patool is available.
 *
 * Needs ffmpeg + ffprobe on PATH for plan/apply. Local only: no network, no database, no cloud storage. Assets are written under
 * public/art/cards/video/<key>/v<version>/ and the catalogue to src/modules/templates/video-catalogue.data.ts; review both in a
 * pull request and ship through the normal content-release deploy. Idempotent: re-running the same intake changes nothing.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import sharp from "sharp";
import { C2PA_SIGNERS, ENCODE_PROFILE, LIGHT, LIGHT_PROFILE, POSTER, SHARE, assetDir, derivedManifest, embeddedC2pa, lightEncodeArgs, metadataFromIntake, planImport, renderCatalogueModule, validateOriginal, validateProbe, type Intake, type Probe } from "../src/modules/video-cards/import-core";
import { videoCardData } from "../src/modules/templates/video-catalogue.data";
import { PREMIUM_TEMPLATE_KEYS, TEMPLATE_KEYS } from "../src/modules/templates/registry";
import type { VideoCardData } from "../src/modules/templates/video-types";

const ROOT = resolve(import.meta.dirname, "..");
const PUBLIC = join(ROOT, "public");
const DATA_FILE = join(ROOT, "src/modules/templates/video-catalogue.data.ts");
const RESERVED = new Set<string>([...TEMPLATE_KEYS, ...PREMIUM_TEMPLATE_KEYS]);

const [cmd, ...rest] = process.argv.slice(2);
const arg = (name: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };

const sha256File = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const sha256Buf = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function probe(file: string): Probe {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { encoding: "utf8" }));
  const v = j.streams.find((s: { codec_type: string }) => s.codec_type === "video");
  const a = j.streams.find((s: { codec_type: string }) => s.codec_type === "audio");
  const [n, d] = String(v?.r_frame_rate ?? "0/1").split("/").map(Number);
  return { durationSec: Number(j.format.duration), width: v?.width ?? 0, height: v?.height ?? 0, videoCodec: v?.codec_name ?? "", pixFmt: v?.pix_fmt ?? "", fps: d ? n / d : 0, hasAudio: !!a, audioCodec: a?.codec_name ?? null };
}

function loadIntake(): { intake: Intake; source: string } {
  const source = arg("source"), intakePath = arg("intake");
  if (!source || !intakePath) throw new Error("--source <dir> and --intake <intake.json> are required");
  return { intake: JSON.parse(readFileSync(intakePath, "utf8")) as Intake, source: resolve(source) };
}

function plan() {
  const { intake, source } = loadIntake();
  const sources = new Map<string, { sha256: string; bytes: number }>();
  for (const c of intake.cards ?? []) {
    const p = join(source, c.source);
    if (existsSync(p) && basename(p) === c.source) sources.set(c.source, { sha256: sha256File(p), bytes: statSync(p).size });
  }
  const result = planImport({ intake, existing: videoCardData, reserved: RESERVED, sources });
  const probes = new Map<string, Probe>();
  for (const c of intake.cards ?? []) {
    if (!sources.has(c.source)) continue;
    try {
      const pr = probe(join(source, c.source));
      probes.set(c.key, pr);
      result.errors.push(...validateProbe(c.key, pr, c.posterAtSec));
      if (c.status !== "held") result.errors.push(...validateOriginal(c.key, pr, readFileSync(join(source, c.source))));
    } catch { result.errors.push(`${c.key}: ffprobe could not read ${c.source}`); }
  }
  // Files in the source folder that no intake card mentions (ignores macOS metadata).
  const named = new Set((intake.cards ?? []).map((c) => c.source).concat((intake.excluded ?? []).map((x) => x.source)));
  for (const f of readdirSync(source)) if (/\.(mp4|mov|m4v|webm)$/i.test(f) && !f.startsWith("._") && !named.has(f)) result.warnings.push(`unlisted source file ignored: ${f}`);
  return { intake, source, sources, probes, ...result };
}

function report(r: ReturnType<typeof plan>) {
  const count = (k: string) => r.actions.filter((a) => a.kind === k).length;
  console.log(`Intake ${r.intake.batch}: ${r.intake.cards.length} cards, ${r.intake.excluded?.length ?? 0} excluded`);
  for (const a of r.actions) console.log(`  ${a.kind.padEnd(11)} ${a.key} v${a.version}${a.kind === "metadata" ? ` (${a.fields.join(", ")})` : a.kind === "new-version" ? ` (${a.reason})` : ""}`);
  console.log(`Summary: new ${count("new")}, new-version ${count("new-version")}, rendition ${count("rendition")}, metadata ${count("metadata")}, unchanged ${count("unchanged")}`);
  for (const w of r.warnings) console.log(`WARN  ${w}`);
  for (const e of r.errors) console.log(`ERROR ${e}`);
}

let work: string | null = null;
/** Private scratch folder for unsigned intermediates (never under public/). */
const workDir = () => (work ??= mkdtempSync(join(tmpdir(), "mawica-video-cards-")));

/** Signs `input` (a derived file) with the original `parent` as its parent ingredient, writing the result to `output`. */
function c2paSign(input: string, parent: string, output: string, kind: "light" | "poster" | "share") {
  const cert = process.env.MAWICA_C2PA_CERT, key = process.env.MAWICA_C2PA_KEY;
  if (!cert || !key || !existsSync(cert) || !existsSync(key)) throw new Error("MAWICA_C2PA_CERT and MAWICA_C2PA_KEY must name the signing certificate chain and key (kept outside the repository)");
  const manifest = join(workDir(), `${kind}-manifest.json`);
  writeFileSync(manifest, JSON.stringify(derivedManifest(cert, key, kind)));
  const settings = join(workDir(), "c2pa.toml");
  writeFileSync(settings, "[builder.thumbnail]\nenabled = false\n"); // no embedded thumbnails: they would multiply the poster's size
  execFileSync("c2patool", ["--settings", settings, input, "-m", manifest, "-p", parent, "-o", output], { stdio: ["ignore", "ignore", "inherit"] });
  const c = embeddedC2pa(readFileSync(output));
  if (!c.store || !c.leonardo || !c.mawica) throw new Error(`${output}: signing did not embed the expected content credentials`);
}

async function poster(src: string, atSec: number): Promise<Buffer> {
  const png = execFileSync("ffmpeg", ["-v", "error", "-ss", atSec.toFixed(3), "-i", src, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"], { maxBuffer: 64 * 1024 * 1024 });
  const plain = join(workDir(), "poster.webp"), signed = join(workDir(), "poster-signed.webp");
  for (const quality of [82, 76, 70, 64]) {
    writeFileSync(plain, await sharp(png).resize(POSTER.width, POSTER.height, { fit: "cover" }).webp({ quality, effort: 6 }).toBuffer());
    rmSync(signed, { force: true });
    c2paSign(plain, src, signed, "poster");
    const out = readFileSync(signed);
    if (out.length <= POSTER.maxBytes) return out;
  }
  throw new Error(`poster over ${POSTER.maxBytes} bytes at every quality step`);
}

function encodeLight(key: string, src: string, dir: string, hasAudio: boolean): NonNullable<VideoCardData["asset"]["light"]> {
  const file = join(PUBLIC, dir, "card-light.mp4");
  if (existsSync(file)) throw new Error(`${dir}/card-light.mp4 already exists: refusing to overwrite a published asset`);
  console.log(`  encoding ${key} light rendition…`);
  const plain = join(workDir(), `${key}-light.mp4`);
  rmSync(plain, { force: true });
  execFileSync("ffmpeg", lightEncodeArgs(src, plain, hasAudio), { stdio: "inherit" });
  c2paSign(plain, src, file, "light");
  const out = probe(file);
  if (out.width !== LIGHT.width || out.height !== LIGHT.height) throw new Error(`${key}: light rendition is ${out.width}×${out.height}`);
  const bytes = statSync(file).size;
  if (bytes > LIGHT.maxBytes) throw new Error(`${key}: light rendition is ${bytes} bytes (budget ${LIGHT.maxBytes})`);
  return { src: `${dir}/card-light.mp4`, bytes, sha256: sha256File(file), width: out.width, height: out.height, profile: LIGHT_PROFILE };
}

async function apply() {
  const r = plan();
  report(r);
  if (r.errors.length) { console.log("Nothing written: fix the errors above."); process.exit(1); }
  const next: Record<string, VideoCardData> = { ...videoCardData };
  for (const a of r.actions) {
    const c = r.intake.cards.find((x) => x.key === a.key)!;
    const prev = videoCardData[a.key as keyof typeof videoCardData] as VideoCardData | undefined;
    const meta = metadataFromIntake(c, r.intake.addedOn, prev);
    if (a.kind === "unchanged" || a.kind === "metadata") { next[a.key] = { ...meta, asset: prev!.asset }; continue; }
    const dir = assetDir(a.key, a.version);
    const absDir = join(PUBLIC, dir);
    const src = join(r.source, c.source);
    const pr = r.probes.get(a.key)!;
    if (a.kind === "rendition") {
      // Adds the light file next to the existing, unchanged full-quality video and poster.
      next[a.key] = { ...meta, asset: { ...prev!.asset, light: encodeLight(a.key, src, dir, pr.hasAudio) } };
      continue;
    }
    if (existsSync(join(absDir, "card.mp4"))) throw new Error(`${dir} already exists: refusing to overwrite a published asset version`);
    mkdirSync(absDir, { recursive: true });
    console.log(`  ${a.key} v${a.version}: original (unmodified), light rendition, poster…`);
    copyFileSync(src, join(absDir, "card.mp4")); // the Leonardo original as it is: its C2PA content credentials stay intact
    if (sha256File(join(absDir, "card.mp4")) !== r.sources.get(c.source)!.sha256) throw new Error(`${a.key}: copied original differs from the source`);
    const out = probe(join(absDir, "card.mp4"));
    const pbuf = await poster(src, c.posterAtSec);
    writeFileSync(join(absDir, "poster.webp"), pbuf);
    const s = r.sources.get(c.source)!;
    next[a.key] = {
      ...meta,
      asset: {
        version: a.version,
        profile: ENCODE_PROFILE,
        video: { src: `${dir}/card.mp4`, bytes: statSync(join(absDir, "card.mp4")).size, sha256: sha256File(join(absDir, "card.mp4")) },
        light: encodeLight(a.key, src, dir, pr.hasAudio),
        poster: { src: `${dir}/poster.webp`, bytes: pbuf.length, sha256: sha256Buf(pbuf), width: POSTER.width, height: POSTER.height, atSec: c.posterAtSec },
        durationSec: Math.round(out.durationSec * 1000) / 1000,
        width: out.width,
        height: out.height,
        hasAudio: out.hasAudio,
        source: { sha256: s.sha256, bytes: s.bytes, provenance: r.intake.provenance },
      },
    };
  }
  if (work) rmSync(work, { recursive: true, force: true });
  const text = renderCatalogueModule(Object.values(next));
  const before = existsSync(DATA_FILE) ? readFileSync(DATA_FILE, "utf8") : "";
  if (text === before) console.log("Catalogue unchanged.");
  else { writeFileSync(DATA_FILE, text); console.log(`Catalogue written: ${Object.keys(next).length} video cards → ${DATA_FILE.replace(`${ROOT}/`, "")}`); }
}

/** The official mark's own shape in ivory, for dark pictures. */
async function ivoryMark(): Promise<Buffer> {
  const { data, info } = await sharp(join(PUBLIC, "brand/mawica-mark.png")).resize({ width: 170 }).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  return sharp({ create: { width: info.width, height: info.height, channels: 3, background: "#fff8f0" } }).joinChannel(data, { raw: { width: info.width, height: info.height, channels: 1 } }).png().toBuffer();
}

/**
 * Link-preview pictures: the poster's moment, whole and centred (so a square crop keeps the greeting), over a blurred copy of itself.
 * Made from the original in the repository, signed with it as parent, and never drawn on again: names go in the preview's title only.
 */
async function share() {
  const next: Record<string, VideoCardData> = { ...videoCardData };
  const logo = await ivoryMark();
  let made = 0;
  for (const v of Object.values(videoCardData) as VideoCardData[]) {
    if (v.status === "held" || v.asset.share) continue;
    const src = join(PUBLIC, v.asset.video.src), out = `${assetDir(v.key, v.asset.version)}/share.jpg`, file = join(PUBLIC, out);
    if (sha256File(src) !== v.asset.video.sha256) throw new Error(`${v.key}: the video is not the catalogued original (run git lfs pull)`);
    const png = execFileSync("ffmpeg", ["-v", "error", "-ss", v.asset.poster.atSec.toFixed(3), "-i", src, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"], { maxBuffer: 64 * 1024 * 1024 });
    const front = await sharp(png).resize({ height: SHARE.height }).toBuffer({ resolveWithObject: true });
    const plain = join(workDir(), "share.jpg"), signed = join(workDir(), "share-signed.jpg");
    const picture = sharp(await sharp(png).resize(SHARE.width, SHARE.height, { fit: "cover" }).blur(38).modulate({ brightness: 0.55 }).toBuffer())
      .composite([{ input: front.data, left: Math.round((SHARE.width - front.info.width) / 2), top: 0 }, { input: logo, left: 64, top: 540 }]).removeAlpha();
    let bytes: Buffer | null = null;
    for (const quality of [84, 78, 72]) {
      writeFileSync(plain, await picture.clone().jpeg({ quality, mozjpeg: true }).toBuffer());
      rmSync(signed, { force: true });
      c2paSign(plain, src, signed, "share");
      bytes = readFileSync(signed);
      if (bytes.length <= SHARE.maxBytes) break;
      bytes = null;
    }
    if (!bytes) throw new Error(`${v.key}: link-preview picture over ${SHARE.maxBytes} bytes at every quality step`);
    writeFileSync(file, bytes);
    next[v.key] = { ...v, asset: { ...v.asset, share: { src: out, bytes: bytes.length, sha256: sha256Buf(bytes), width: SHARE.width, height: SHARE.height } } };
    made++;
  }
  if (work) rmSync(work, { recursive: true, force: true });
  if (made) writeFileSync(DATA_FILE, renderCatalogueModule(Object.values(next)));
  console.log(`Link-preview pictures: ${made} made.`);
}

/** Full C2PA validation of a served file: signatures and hashes valid; for a derived file, a Leonardo-signed parent ingredient. */
function c2paValidate(file: string, kind: "original" | "derived"): string | null {
  type Manifest = { signature_info?: { common_name?: string }; ingredients?: { relationship?: string; active_manifest?: string }[] };
  const d = JSON.parse(execFileSync("c2patool", [file], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 })) as { active_manifest: string; manifests: Record<string, Manifest>; validation_state: string };
  if (d.validation_state !== "Valid" && d.validation_state !== "Trusted") return `C2PA validation ${d.validation_state}`;
  const active = d.manifests[d.active_manifest];
  if (kind === "original") return active?.signature_info?.common_name === C2PA_SIGNERS.leonardo ? null : "active manifest is not Leonardo-signed";
  if (active?.signature_info?.common_name !== C2PA_SIGNERS.mawica) return "active manifest is not the Mawica derivation manifest";
  const parent = active.ingredients?.find((i) => i.relationship === "parentOf");
  return parent?.active_manifest && d.manifests[parent.active_manifest]?.signature_info?.common_name === C2PA_SIGNERS.leonardo ? null : "parent ingredient is not the Leonardo-signed original";
}

function verify() {
  let bad = 0;
  const hasProbe = (() => { try { execFileSync("ffprobe", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
  const hasC2pa = (() => { try { execFileSync("c2patool", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
  for (const e of Object.values(videoCardData) as VideoCardData[]) {
    const problems: string[] = [];
    const files = [e.asset.video, e.asset.poster, ...(e.asset.light ? [e.asset.light] : []), ...(e.asset.share ? [e.asset.share] : [])];
    if (e.status === "held") {
      // Held media is kept outside the repository (its checksums stay in the catalogue): it must never be committed or published.
      for (const f of files) if (existsSync(join(PUBLIC, f.src))) problems.push(`held card media must not be in the repository: ${f.src}`);
      if (problems.length) { bad++; console.log(`FAIL ${e.key}: ${problems.join("; ")}`); }
      continue;
    }
    for (const f of files) {
      const p = join(PUBLIC, f.src);
      if (!existsSync(p)) { problems.push(`missing ${f.src}`); continue; }
      const buf = readFileSync(p);
      if (buf.subarray(0, 40).toString("latin1").startsWith("version https://git-lfs")) { problems.push(`${f.src} is a Git LFS pointer, not media (run git lfs pull)`); continue; }
      if (buf.length !== f.bytes) problems.push(`${f.src}: ${buf.length} bytes, catalogue says ${f.bytes}`);
      if (sha256Buf(buf) !== f.sha256) problems.push(`${f.src}: checksum differs from the catalogue`);
    }
    if (problems.length === 0) {
      // Provenance: the full file is the original itself; every served file carries the Leonardo content credentials.
      if (e.asset.video.sha256 !== e.asset.source.sha256 || e.asset.video.bytes !== e.asset.source.bytes) problems.push("full-quality file is not the unmodified original");
      for (const f of files) {
        const c = embeddedC2pa(readFileSync(join(PUBLIC, f.src)));
        if (!c.store || !c.leonardo) problems.push(`${f.src}: no Leonardo C2PA content credentials`);
        if (f !== e.asset.video && !c.mawica) problems.push(`${f.src}: derived file is not signed with the original as its parent`);
        if (hasC2pa) {
          const problem = c2paValidate(join(PUBLIC, f.src), f === e.asset.video ? "original" : "derived");
          if (problem) problems.push(`${f.src}: ${problem}`);
        }
      }
    }
    if (hasProbe && existsSync(join(PUBLIC, e.asset.video.src))) {
      const pr = probe(join(PUBLIC, e.asset.video.src));
      if (pr.videoCodec !== "h264" || pr.pixFmt !== "yuv420p") problems.push(`video is ${pr.videoCodec}/${pr.pixFmt}, expected h264/yuv420p`);
      if (pr.width !== e.asset.width || pr.height !== e.asset.height) problems.push(`video is ${pr.width}×${pr.height}`);
      if (e.asset.hasAudio && pr.audioCodec !== "aac") problems.push("soundtrack missing or not AAC");
      if (e.asset.light && existsSync(join(PUBLIC, e.asset.light.src))) {
        const lp = probe(join(PUBLIC, e.asset.light.src));
        if (lp.videoCodec !== "h264" || lp.pixFmt !== "yuv420p" || lp.width !== e.asset.light.width || lp.height !== e.asset.light.height) problems.push(`light rendition is ${lp.videoCodec}/${lp.pixFmt} ${lp.width}×${lp.height}`);
        if (e.asset.hasAudio && lp.audioCodec !== "aac") problems.push("light rendition soundtrack missing or not AAC");
      }
    }
    if (problems.length) { bad++; console.log(`FAIL ${e.key}: ${problems.join("; ")}`); }
  }
  const n = Object.keys(videoCardData).length;
  console.log(bad ? `${bad} of ${n} video cards failed verification.` : `All ${n} video cards verified (checksums, content credentials${hasC2pa ? " validated with c2patool" : " present; c2patool not found"}${hasProbe ? ", ffprobe" : "; ffprobe not found"}).`);
  if (bad) process.exit(1);
}

if (cmd === "plan") { const r = plan(); report(r); if (r.errors.length) process.exit(1); }
else if (cmd === "apply") await apply();
else if (cmd === "share") await share();
else if (cmd === "verify") verify();
else { console.log("Usage: npm run video-cards -- plan|apply --source <dir> --intake <intake.json>  |  npm run video-cards -- share|verify"); process.exit(2); }
