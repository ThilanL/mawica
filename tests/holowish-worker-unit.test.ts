// HW4-B3 unit tests: media tool sandbox runner, tool configuration, output sizing, the Azure download (MOCKED REST, no live call) and the
// prepared (not deployed) infrastructure template's security properties.
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { configuredTools, runTool, ToolError, type ToolConfig, type ToolLimits } from "@/modules/holowish/worker/tools";
import { targetSize, validateSource, type ProbeFacts } from "@/modules/holowish/worker/probe";
import { normaliseArgs } from "@/modules/holowish/worker/normalise";
import { azureBlobHoloStore } from "@/modules/holowish/store-azure";
import { HoloStorageError } from "@/modules/holowish/errors";
import { quarantineKey } from "@/modules/holowish/paths";

const L: ToolLimits = { timeoutMs: 5000, cpuSeconds: 5, addressSpaceBytes: 1 << 30, maxFileBytes: 1 << 20, maxOpenFiles: 64, maxStdoutBytes: 1 << 20, maxStderrBytes: 4096 };
const dir = mkdtempSync(path.join(tmpdir(), "holo-unit-"));
const as = (bin: string): ToolConfig => ({ ffmpeg: bin, ffprobe: bin, sandbox: "none", prlimit: "/usr/bin/prlimit" });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("media tool runner (sandbox)", () => {
  it("gives the tool an empty environment: no database URL, identity header, proxy or other secret is inherited", async () => {
    process.env.IDENTITY_HEADER = "secret-identity-header";
    process.env.HTTPS_PROXY = "http://proxy.invalid";
    const r = await runTool(as("/usr/bin/env"), "ffmpeg", [], L, { cwd: dir });
    const vars = r.stdout.toString().trim().split("\n").map((l) => l.split("=")[0]).sort();
    expect(vars).toEqual(["LC_ALL", "PATH"]);
    expect(r.stdout.toString()).not.toContain("secret-identity-header");
    delete process.env.IDENTITY_HEADER;
    delete process.env.HTTPS_PROXY;
  });
  it("runs in the given private working directory with stdin closed", async () => {
    expect((await runTool(as("/bin/pwd"), "ffmpeg", [], L, { cwd: dir })).stdout.toString().trim()).toMatch(/holo-unit-/);
    const r = await runTool(as("/bin/cat"), "ffmpeg", [], L, { cwd: dir }); // stdin is /dev/null: cat ends at once
    expect(r.stdout.length).toBe(0);
  });
  it("kills the whole process group on timeout (children included)", async () => {
    const pidFile = path.join(dir, "child.pid");
    const err = await runTool(as("/bin/sh"), "ffmpeg", ["-c", `sleep 30 & echo $! > ${pidFile}; wait`], { ...L, timeoutMs: 300 }, { cwd: dir }).catch((e) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect(err.kind).toBe("TIMEOUT");
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });
  it("aborts on signal (lost lease / cancellation) and refuses to start when already aborted", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    expect((await runTool(as("/bin/sleep"), "ffmpeg", ["30"], L, { cwd: dir, signal: ac.signal }).catch((e) => e)).kind).toBe("ABORTED");
    expect((await runTool(as("/bin/sleep"), "ffmpeg", ["1"], L, { cwd: dir, signal: ac.signal }).catch((e) => e)).kind).toBe("ABORTED");
  });
  it("caps captured output (OUTPUT_LIMIT) and reports non-zero exits as EXIT", async () => {
    expect((await runTool(as("/usr/bin/yes"), "ffmpeg", [], { ...L, maxStdoutBytes: 64 * 1024 }, { cwd: dir }).catch((e) => e)).kind).toBe("OUTPUT_LIMIT");
    const e = await runTool(as("/bin/sh"), "ffmpeg", ["-c", "echo nope >&2; exit 3"], L, { cwd: dir }).catch((x) => x);
    expect(e).toMatchObject({ kind: "EXIT", exitCode: 3 });
  });
  it("reports a missing binary as SPAWN", async () => {
    expect((await runTool(as("/nonexistent/ffmpeg"), "ffmpeg", [], L, { cwd: dir }).catch((e) => e)).kind).toBe("SPAWN");
  });
  it("wraps the tool in prlimit with every kernel limit when the sandbox is on (argument vector checked, Linux runtime verified in a container)", async () => {
    // /bin/echo stands in for prlimit so the exact argument vector is visible on any platform.
    const r = await runTool({ ffmpeg: "/usr/bin/ffmpeg", ffprobe: "/usr/bin/ffprobe", sandbox: "prlimit", prlimit: "/bin/echo" }, "ffprobe", ["-v", "error"], L, { cwd: dir });
    expect(r.stdout.toString().trim()).toBe(`--as=${L.addressSpaceBytes} --cpu=${L.cpuSeconds} --fsize=${L.maxFileBytes} --nofile=${L.maxOpenFiles} --core=0 -- /usr/bin/ffprobe -v error`);
  });
});

describe("tool configuration fails closed", () => {
  it("the kernel sandbox may be off only in local development; tool paths must be absolute", () => {
    expect(() => configuredTools({ MAWICA_DEPLOY_ENV: "staging", MAWICA_HOLOWISH_SANDBOX: "none" })).toThrow(/mandatory/);
    expect(() => configuredTools({ NODE_ENV: "production", MAWICA_HOLOWISH_SANDBOX: "none" })).toThrow(/mandatory/);
    expect(() => configuredTools({ MAWICA_HOLOWISH_SANDBOX: "off" })).toThrow();
    expect(() => configuredTools({ MAWICA_HOLOWISH_FFMPEG: "ffmpeg" })).toThrow(/absolute/);
    expect(() => configuredTools({ MAWICA_HOLOWISH_FFPROBE: "/usr/bin/ffprobe; rm -rf /" })).toThrow(/absolute/);
    expect(configuredTools({ MAWICA_DEPLOY_ENV: "staging", MAWICA_HOLOWISH_SANDBOX: "prlimit" }).sandbox).toBe("prlimit");
    expect(configuredTools({}).sandbox).toBe(process.platform === "linux" ? "prlimit" : "none");
  });
});

describe("policy and normalisation arguments", () => {
  const facts = (o: Partial<ProbeFacts> & { v?: Partial<NonNullable<ProbeFacts["video"]>> } = {}): ProbeFacts => ({
    container: "mov", durationMs: 5000, streamCount: 2, rotated: false, tagKeys: [],
    video: { index: 0, codec: "h264", width: 1080, height: 1920, displayWidth: 1080, displayHeight: 1920, rotation: 0, fps: 30, pixFmt: "yuv420p", colorTransfer: "bt709", colorPrimaries: "bt709", colorSpace: "bt709", ...o.v },
    audio: { index: 1, codec: "aac", channels: 2, sampleRate: 48000 }, ...o,
  });
  it("sizes outputs without upscaling, within 1920x1080, even dimensions, aspect kept", () => {
    expect(targetSize(1080, 1920)).toEqual({ width: 1080, height: 1920 });
    expect(targetSize(2160, 3840)).toEqual({ width: 1080, height: 1920 });
    expect(targetSize(3840, 2160)).toEqual({ width: 1920, height: 1080 });
    expect(targetSize(481, 855)).toEqual({ width: 480, height: 854 });
    expect(targetSize(1440, 1440)).toEqual({ width: 1080, height: 1080 });
  });
  it("validates from measured facts only, including the tier duration and its trim tolerance", () => {
    const c = { tier: "STANDARD" as const, declaredContentType: "video/mp4" };
    expect(validateSource(facts(), c)).toBeNull();
    expect(validateSource(facts({ durationMs: 15_500 }), c)).toBeNull();
    expect(validateSource(facts({ durationMs: 15_501 }), c)).toBe("DURATION_TOO_LONG");
    expect(validateSource(facts({ durationMs: 30_400 }), { ...c, tier: "PREMIUM" })).toBeNull();
    expect(validateSource(facts({ durationMs: 0 }), c)).toBe("MALFORMED_MEDIA");
    expect(validateSource(facts({ streamCount: 9 }), c)).toBe("TOO_MANY_STREAMS");
    expect(validateSource(facts({ audio: { index: 1, codec: "pcm_s16le", channels: 2, sampleRate: 48000 } }), c)).toBe("UNSUPPORTED_CODEC");
    expect(validateSource(facts({ v: { width: 4096, height: 2400, displayWidth: 4096, displayHeight: 2400 } }), c)).toBe("RESOLUTION_TOO_HIGH");
    expect(validateSource(facts({ v: { displayWidth: 1920, displayHeight: 1080, rotation: 90 } }), c)).toBeNull();
    expect(validateSource(facts(), { ...c, declaredContentType: "video/webm" })).toBe("CONTAINER_MISMATCH");
  });
  it("normalisation always opens files only, with allow-listed demuxers and decoders, strips metadata and enforces the tier duration", () => {
    const { args } = normaliseArgs("/w/source", "/w/out.mp4", facts(), "STANDARD");
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    expect(at("-protocol_whitelist")).toBe("file");
    expect(at("-format_whitelist")).toBe("mov,matroska");
    expect(at("-codec_whitelist")).not.toMatch(/mpeg4|prores|png|mjpeg|subrip/);
    expect(at("-i")).toBe("file:/w/source");
    expect(at("-t")).toBe("15.000");
    expect(at("-map_metadata")).toBe("-1");
    expect(at("-map_chapters")).toBe("-1");
    expect(args).toContain("-xerror");
    expect(args).toContain("-sn");
    expect(args).toContain("-dn");
    expect(args).toContain("+bitexact");
    expect(args[args.length - 1]).toBe("file:/w/out.mp4");
    expect(normaliseArgs("/w/s", "/w/o", facts(), "PREMIUM").args).toContain("30.000");
  });
});

describe("Azure Blob download (mocked REST)", () => {
  const M = "11111111-1111-4111-8111-111111111111", G = "22222222-2222-4222-8222-222222222222";
  const mk = (handler: (url: string, init: RequestInit) => Response) => azureBlobHoloStore({
    account: "stmawicatestmedia", identityEndpoint: "http://identity.local/t", identityHeader: "h",
    fetch: (async (u: RequestInfo | URL, init?: RequestInit) => String(u).startsWith("http://identity.local")
      ? Response.json({ access_token: "tok", expires_on: String(Math.floor(Date.now() / 1000) + 3600) })
      : handler(String(u), init ?? {})) as typeof fetch,
  });
  it("streams to a new 0600 file with bearer auth and returns size and metadata", async () => {
    let seen: RequestInit = {};
    const s = mk((_u, init) => { seen = init; return new Response(new Uint8Array(1500), { status: 200, headers: { "content-length": "1500", "x-ms-meta-generation": G } }); });
    const f = path.join(dir, "dl1");
    expect(await s.download("quarantine", quarantineKey(M, G), f, { maxBytes: 2000 })).toEqual({ size: 1500, metadata: { generation: G } });
    expect((seen.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(seen.redirect).toBe("error");
    expect(readFileSync(f).length).toBe(1500);
  });
  it("refuses oversized objects by header and by stream, and maps 404", async () => {
    const big = mk(() => new Response(new Uint8Array(10), { status: 200, headers: { "content-length": "5000" } }));
    expect(await big.download("quarantine", quarantineKey(M, G), path.join(dir, "dl2"), { maxBytes: 100 }).catch((e) => e)).toMatchObject({ status: 413 });
    const lying = mk(() => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(80)); c.enqueue(new Uint8Array(80)); c.close(); } }), { status: 200 }));
    const e = await lying.download("quarantine", quarantineKey(M, G), path.join(dir, "dl3"), { maxBytes: 100 }).catch((x) => x);
    expect(e).toBeInstanceOf(HoloStorageError);
    expect(e.status).toBe(413);
    expect(await mk(() => new Response(null, { status: 404 })).download("quarantine", quarantineKey(M, G), path.join(dir, "dl4"), { maxBytes: 100 }).catch((x) => x)).toMatchObject({ status: 404 });
  });
});

describe("prepared infrastructure (infra/holowish/worker.json, NOT deployed)", () => {
  const t = JSON.parse(readFileSync(path.join(process.cwd(), "infra/holowish/worker.json"), "utf8"));
  const res = (type: string) => t.resources.filter((r: { type: string }) => r.type === type);
  it("storage is private, Entra-only, firewalled, soft-deleting, and never expires published media", () => {
    const [st] = res("Microsoft.Storage/storageAccounts");
    expect(st.properties).toMatchObject({ allowSharedKeyAccess: false, allowBlobPublicAccess: false, minimumTlsVersion: "TLS1_2", supportsHttpsTrafficOnly: true, defaultToOAuthAuthentication: true });
    expect(st.properties.networkAcls.defaultAction).toBe("Deny");
    for (const c of res("Microsoft.Storage/storageAccounts/blobServices/containers")) expect(c.properties.publicAccess).toBe("None");
    expect(res("Microsoft.Storage/storageAccounts/blobServices/containers")).toHaveLength(3);
    const [svc] = res("Microsoft.Storage/storageAccounts/blobServices");
    expect(svc.properties.deleteRetentionPolicy).toEqual({ enabled: true, days: 7 });
    const rules = res("Microsoft.Storage/storageAccounts/managementPolicies")[0].properties.policy.rules;
    expect(rules.flatMap((r: { definition: { filters: { prefixMatch: string[] } } }) => r.definition.filters.prefixMatch).some((p: string) => p.startsWith("holo-published"))).toBe(false);
  });
  it("the worker network denies Internet egress", () => {
    const [nsg] = res("Microsoft.Network/networkSecurityGroups");
    const deny = nsg.properties.securityRules.find((r: { name: string }) => r.name === "deny-internet");
    expect(deny.properties).toMatchObject({ direction: "Outbound", access: "Deny", destinationAddressPrefix: "Internet" });
    for (const r of nsg.properties.securityRules) if (r.properties.access === "Allow") expect(r.properties.priority).toBeLessThan(deny.properties.priority);
    expect(res("Microsoft.App/managedEnvironments")[0].properties.vnetConfiguration.internal).toBe(true);
  });
  it("roles are container-scoped and least-privilege: the worker can only read quarantine", () => {
    const grants = res("Microsoft.Authorization/roleAssignments");
    const reader = "2a2b9908-6ea1-4ae2-8e65-a410df84e7d1", contributor = "ba92f5b4-2d11-453d-a403-e96b0029c9fe";
    const worker = grants.filter((g: { name: string }) => g.name.includes("variables('workerId')"));
    const q = worker.filter((g: { scope: string }) => g.scope.includes("holo-quarantine"));
    expect(q.map((g: { properties: { roleDefinitionId: string } }) => g.properties.roleDefinitionId.includes(reader))).toEqual([true]);
    for (const g of worker.filter((g: { scope: string }) => /containers/.test(g.scope))) expect(g.scope).toMatch(/containers\/holo-/);
    expect(grants.some((g: { properties: { roleDefinitionId: string }; scope?: string }) => g.properties.roleDefinitionId.includes(contributor) && !String(g.scope).includes("containers/"))).toBe(false);
    expect(JSON.stringify(t)).not.toMatch(/listKeys\([^)]*storageAccounts|AccountKey|sharedAccessSignature/);
  });
  it("targets staging by default or production by explicit choice (names stg/prd); schedules default to Manual and processing defaults to off; jobs carry no secrets inline", () => {
    // HW8-C: the production variant is the same reviewed template with environmentName=production (deployment still needs owner approval).
    expect(t.parameters.environmentName.allowedValues).toEqual(["staging", "production"]);
    expect(t.parameters.environmentName.defaultValue).toBe("staging");
    expect(t.variables.short).toBe("[if(equals(parameters('environmentName'), 'production'), 'prd', 'stg')]");
    expect(t.parameters.enableSchedules.defaultValue).toBe(false);
    expect(t.parameters.processing.defaultValue).toBe("off");
    const jobs = res("Microsoft.App/jobs");
    expect(jobs).toHaveLength(3);
    for (const j of jobs) {
      expect(j.properties.configuration).toMatch(/if\(parameters\('enableSchedules'\)/);
      for (const e of j.properties.template.containers[0].env) expect("value" in e && /postgres|password|secret/i.test(String(e.value))).toBe(false);
    }
    const w = jobs.find((j: { name: string }) => j.name.includes("holo-worker"));
    expect(w.properties.template.containers[0].env).toContainEqual({ name: "MAWICA_HOLOWISH_PROCESSING", value: "[parameters('processing')]" });
    // HW4-B4: the render stage reads the verified weights baked into the image; it runs on the same 2 vCPU / 4 GiB job.
    expect(w.properties.template.containers[0].env).toContainEqual({ name: "MAWICA_HOLOWISH_MODELS", value: "/models" });
    expect(w.properties.template.containers[0].resources).toEqual({ cpu: 2.0, memory: "4Gi" });
  });
});

describe("worker image definition (Dockerfile.holowish-worker, not pushed)", () => {
  const df = existsSync("Dockerfile.holowish-worker") ? readFileSync("Dockerfile.holowish-worker", "utf8") : "";
  it("is a separate image that installs FFmpeg and prlimit, enables the sandbox, and runs as the non-root user", () => {
    expect(df).toMatch(/apt-get install[^\n]*ffmpeg[^\n]*util-linux/);
    expect(df).toContain("test -x /usr/bin/prlimit");
    expect(df).toContain("MAWICA_HOLOWISH_SANDBOX=prlimit");
    expect(df).toMatch(/\nUSER node\n/);
    expect(readFileSync("Dockerfile", "utf8")).not.toMatch(/ffmpeg/i); // the web image never ships FFmpeg
  });
  it("HW4-B4: apt keeps signature verification (HTTPS transport only), models are checksum-pinned, and ONNX never ships in the web image", () => {
    expect(df).not.toMatch(/allow-insecure|allow-unauthenticated|trusted=yes|Verify-Peer|AllowInsecureRepositories|--no-check|allow-downgrade/i);
    expect(df).toContain("grep -q '^Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg'"); // the archive keyring stays in force
    expect(df).toContain("s#http://deb.debian.org/#https://deb.debian.org/#g");
    expect(df).toContain("scripts/holowish-fetch-models.mts /models modnet");
    expect(df).toContain("ONNXRUNTIME_NODE_INSTALL=skip");
    expect(df).toContain("MAWICA_HOLOWISH_MODELS=/models");
    // The web image never ships the inference runtime or weights; its install only disables onnxruntime-node's optional CUDA download.
    const web = readFileSync("Dockerfile", "utf8");
    expect(web.replace(/ONNXRUNTIME_NODE_INSTALL=skip|onnxruntime-node \(HoloWish worker only[^\n]*/g, "")).not.toMatch(/onnx|holowish-models|matte/i);
    expect(web).toContain("ENV ONNXRUNTIME_NODE_INSTALL=skip");
    for (const wf of [".github/workflows/ci.yml", ".github/workflows/security.yml"]) {
      expect(readFileSync(wf, "utf8")).toMatch(/run: npm ci\n\s+env:\n\s+ONNXRUNTIME_NODE_INSTALL: skip/);
    }
  });
});

process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
