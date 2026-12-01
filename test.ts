// node --test test.ts   (the render tests skip themselves when Chrome or ffmpeg is missing)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildFfmpegArgs, buildFrameSchedule, extraServeRoots, findChrome, findFfmpeg, loadModule, resolveTiming, startServer, validateSegmentAdvances } from "./vw.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const VW = join(HERE, "vw.ts");
const canRender = [findChrome, findFfmpeg].every((f) => { try { return f(); } catch { return false; } });

/** A throwaway copy of ./example, optionally with files added or replaced. */
function project(files: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "vw-test-"));
	cpSync(join(HERE, "example"), dir, { recursive: true });
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), text);
	}
	return dir;
}
const render = (...args: string[]) => spawnSync("node", [VW, "render", ...args], { encoding: "utf-8", timeout: 120000 });
const timeline = { segments: [{ id: "a" }, { id: "b" }] };

// ---- pure logic ----

test("frame schedule: beats land on rounded global frames and segments accumulate", () => {
	const s = buildFrameSchedule(timeline, { a: [1.0, 2.5], b: [1.0] }, 10);
	assert.deepEqual(s.map((x) => [x.globalFrame, x.segmentId, x.isLast]), [[10, "a", false], [25, "a", true], [35, "b", true]]);
});

test("the audio track's timing overrides segment advances", () => {
	const segs = [{ id: "a", advances: [1, 2] }, { id: "b", advances: [3] }];
	assert.deepEqual(resolveTiming(segs), { a: [1, 2], b: [3] });
	assert.deepEqual(resolveTiming(segs, { timing: { perSegment: { a: [5, 6] } } }), { a: [5, 6], b: [3] });
});

test("advances must be present, positive and strictly increasing", () => {
	assert.deepEqual(validateSegmentAdvances(timeline, { a: [1, 2], b: [1] }), []);
	const bad = validateSegmentAdvances(timeline, { a: [2, 1], b: [] }).join("\n");
	assert.match(bad, /strictly increasing/);
	assert.match(bad, /missing or empty/);
});

test("ffmpeg: audio is padded and clipped to the video length", () => {
	assert.ok(!buildFfmpegArgs(30, "o.mp4").includes("-shortest"));
	const a = buildFfmpegArgs(30, "o.mp4", "a.mp3");
	assert.ok(a.includes("apad") && a.includes("-shortest") && a.at(-1) === "o.mp4");
});

// ---- Node loader and server ----

test("loader: bare 'videowright', CSS imports and .js-for-.ts imports resolve", async () => {
	const dir = project({ "audio/track.ts": "export default { n: 1 };\n", "uses_js.ts": 'import t from "./audio/track.js";\nexport default t;\n' });
	assert.equal((await loadModule(join(dir, "videowright.config.ts"))).default.projectStructure, "v1");
	assert.deepEqual((await loadModule(join(dir, "timeline.ts"))).default.segments.map((s: any) => s.id), ["title", "steps"]); // imports ./styles/midnight/style.css
	assert.deepEqual((await loadModule(join(dir, "uses_js.ts"))).default, { n: 1 });
});

test("server: strips types, resolves extensionless, wraps CSS, guards paths, sends Chrome only the browser half", async () => {
	const outside = mkdtempSync(join(tmpdir(), "vw-outside-"));
	writeFileSync(join(outside, "shared.css"), "a{color:red}");
	const dir = project({ "segments/label.ts": "export function label(text: string): string { return text; }\n", "segments/bad.ts": "enum E { A }\nexport const e = E.A;\n", "segments/ba d/index.ts": "export default { id: 'ba d', advances: [1], play: async () => {} };\n" });
	symlinkSync(outside, join(dir, "linked")); // a symlink the project owner placed inside the project
	const server = await startServer(dir, join(dir, "timeline.ts"), 10);
	const get = (p: string) => fetch(server.url + p);
	try {
		assert.match(await (await get("/render.html")).text(), /"videowright":"\/__vw\/vw\.ts"/);
		assert.match(await (await get("/__vw/virtual.js")).text(), /"steps": \(\) => import\("\/c\/segments\/steps\/index\.ts"\)/);
		assert.ok(!(await (await get("/__vw/virtual.js")).text()).includes("ba d"), "unusual segment names are not inlined into generated code");

		const browser = await (await get("/__vw/vw.ts")).text();
		assert.match(browser, /export function defineSegment/);
		assert.ok(!browser.includes("node:child_process") && !browser.includes("startServer"), "Chrome must not receive the Node half");

		assert.match(await (await get("/c/segments/label")).text(), /export function label\(text\s*\)\s*\{/); // extensionless; types become spaces
		assert.match(await (await get("/c/styles/midnight/style.css")).text(), /document\.head\.appendChild/);
		assert.equal((await get("/c/linked/shared.css")).status, 200, "in-project symlinks are followed");
		assert.equal((await get("/c/../../../etc/hosts")).status, 404, "dot-dot traversal is blocked");
		assert.equal((await get("/c/%2e%2e/%2e%2e/etc/hosts")).status, 404, "encoded traversal is blocked");
		const logged: string[] = [];
		const origError = console.error;
		console.error = (...args: unknown[]) => { logged.push(args.join(" ")); };
		try {
			const bad = await get("/c/segments/bad.ts");
			assert.equal(bad.status, 500);
			assert.equal(await bad.text(), "internal server error", "the response body carries no local detail");
		} finally {
			console.error = origError;
		}
		assert.match(logged.join("\n"), /enum/i, "the reason goes to the server log");
		const foreign = await new Promise<number>((resolve, reject) => {
			const u = new URL(server.url); // fetch() ignores a custom Host header, so use node:http
			request({ host: u.hostname, port: u.port, path: "/render.html", headers: { Host: "evil.example:80" } }, (res) => (res.resume(), resolve(res.statusCode ?? 0))).on("error", reject).end();
		});
		assert.equal(foreign, 403, "foreign Host is refused");
	} finally {
		await server.close();
	}
});

test("extra serve roots: explicit roots resolve and deduplicate; the auto root follows the kit-layout rules only", () => {
	assert.deepEqual(extraServeRoots("/tmp/elsewhere").roots, []);
	assert.deepEqual(extraServeRoots("/tmp/elsewhere", ["rel/dir", "/abs/dir"]).roots, [resolve("rel/dir"), "/abs/dir"]);
	assert.deepEqual(extraServeRoots("/tmp/elsewhere", ["/abs", "/abs"]).roots, ["/abs"]);
	const kit = mkdtempSync(join(tmpdir(), "vw-unit-"));
	for (const p of ["render", "example", "render/proj", "proj"]) mkdirSync(join(kit, p), { recursive: true });
	assert.deepEqual(extraServeRoots(join(kit, "example"), [], join(kit, "render")).auto, [resolve(kit)], "a kit layout auto-serves the enclosing tree");
	assert.deepEqual(extraServeRoots(join(kit, "render", "proj"), [], join(kit, "render")).auto, [], "a project inside the renderer's own folder is not auto-served");
	assert.deepEqual(extraServeRoots(kit, [], join(kit, "render")).auto, [], "the renderer's folder itself is not auto-served");
	assert.deepEqual(extraServeRoots(join(kit, "proj"), [], kit).auto, [], "no auto root when the enclosing tree is the system temp dir");
	assert.deepEqual(extraServeRoots(join(homedir(), "proj"), [], join(homedir(), "render")).auto, [], "no auto root when the enclosing tree is the home directory");
	assert.deepEqual(extraServeRoots(join(kit, "example"), [resolve(kit)], join(kit, "render")).roots, [resolve(kit)], "an explicit root equal to the auto root is deduplicated");
});

test("server: serves an extra root, project paths win, dotfiles are never served", async () => {
	const vendor = mkdtempSync(join(tmpdir(), "vw-vendor-"));
	mkdirSync(join(vendor, "vendor"), { recursive: true });
	mkdirSync(join(vendor, "c"), { recursive: true });
	writeFileSync(join(vendor, "vendor/theme.css"), "a{color:red}");
	mkdirSync(join(vendor, "node_modules", "x"), { recursive: true });
	writeFileSync(join(vendor, "node_modules/x/style.css"), "heavy");
	mkdirSync(join(vendor, ".secrets"), { recursive: true });
	writeFileSync(join(vendor, ".secrets/key.txt"), "private");
	symlinkSync(join(vendor, ".secrets"), join(vendor, "assets"));
	mkdirSync(join(vendor, "blocked"), { recursive: true });
	writeFileSync(join(vendor, "blocked/x.css"), "no read");
	chmodSync(join(vendor, "blocked"), 0o000);
	writeFileSync(join(vendor, "c/honey.css"), "vendor loses");
	mkdirSync(join(vendor, ".git"), { recursive: true });
	writeFileSync(join(vendor, ".git/config"), "[core]");
	writeFileSync(join(vendor, ".env"), "SECRET=1");
	const dir = project({ "honey.css": "project wins", ".hidden": "x" });
	const server = await startServer(dir, join(dir, "timeline.ts"), 10, [vendor]);
	const get = (p: string) => fetch(server.url + p);
	const asRoot = process.getuid?.() === 0;
	try {
		assert.match(await (await get("/vendor/theme.css")).text(), /a\{color:red\}/);
		assert.match(await (await get("/vendor/theme.css")).text(), /document\.head\.appendChild/, "extra-root CSS is wrapped like project CSS");
		assert.match(await (await get("/c/honey.css")).text(), /project wins/);
		assert.ok(!(await (await get("/c/honey.css")).text()).includes("vendor loses"), "a project path beats an extra-root path");
		assert.equal((await get("/c/.hidden")).status, 404);
		assert.equal((await get("/.git/config")).status, 404);
		assert.equal((await get("/.env")).status, 404);
		assert.equal((await get("/node_modules/x/style.css")).status, 404, "node_modules is never served");
		assert.equal((await get("/assets/key.txt")).status, 404, "a symlink into a dot directory is never served");
		if (!asRoot) assert.equal((await get("/blocked/x.css")).status, 404, "an unreadable directory is skipped, not fatal");
	} finally {
		chmodSync(join(vendor, "blocked"), 0o755);
		await server.close();
	}
});

// ---- real renders ----

test("render: dry run reports the frame count", { skip: !canRender }, () => {
	const r = render(join(HERE, "example", "timeline.ts"), "--dry-run");
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /total frames: 140 \(7\.0s\) at 1280x720 20fps/);
});

test("render: writes an mp4", { skip: !canRender }, () => {
	const out = join(mkdtempSync(join(tmpdir(), "vw-out-")), "o.mp4");
	const r = render(join(HERE, "example", "timeline.ts"), "--fps", "5", "--output", out);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /Rendered 35 frames/);
	const bytes = readFileSync(out);
	assert.ok(bytes.length > 1000 && bytes.subarray(4, 8).toString() === "ftyp");
});

test("render: a segment that throws fails the render with its message", { skip: !canRender }, () => {
	const dir = project({ "segments/steps/index.ts": readFileSync(join(HERE, "example/segments/steps/index.ts"), "utf-8").replace("let host", 'throw new Error("boom in play");\nlet host') });
	const r = render(join(dir, "timeline.ts"), "--dry-run");
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /boom in play/);
});

test("render: a missing segment is named in the error", { skip: !canRender }, () => {
	const dir = project({ "timeline.ts": readFileSync(join(HERE, "example/timeline.ts"), "utf-8").replace('{ id: "steps", transition: "fade" }', '{ id: "steps", transition: "fade" }, { id: "ghost" }') });
	const r = render(join(dir, "timeline.ts"), "--dry-run");
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /Missing segment "ghost"/);
});

test("render: more advances than waitForNext() calls renders but warns", { skip: !canRender }, () => {
	const dir = project({ "segments/steps/index.ts": readFileSync(join(HERE, "example/segments/steps/index.ts"), "utf-8").replace("[1, 2.5, 4]", "[1, 2, 2.5, 4]") });
	const r = render(join(dir, "timeline.ts"), "--fps", "5", "--output", join(dir, "o.mp4"));
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /Warning: segment "steps": a scheduled beat had no pending waitForNext/);
});

test("render: unsupported TypeScript syntax is explained", { skip: !canRender }, () => {
	const dir = project({ "segments/steps/index.ts": "enum E { A }\nexport default { id: 'steps', advances: [1], play: async () => {}, x: E.A };\n" });
	const r = render(join(dir, "timeline.ts"), "--dry-run");
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /enum/i);
});

test("render: a project beside the renderer serves the enclosing tree (kit layout)", { skip: !canRender }, () => {
	const kit = mkdtempSync(join(tmpdir(), "vw-kit-"));
	mkdirSync(join(kit, "render"), { recursive: true });
	mkdirSync(join(kit, "shared"), { recursive: true });
	cpSync(VW, join(kit, "render", "vw.ts"));
	cpSync(join(HERE, "layout-check.js"), join(kit, "render", "layout-check.js"));
	writeFileSync(join(kit, "shared/style.css"), "body{background:#000}");
	const project = join(kit, "example");
	mkdirSync(join(project, "segments/a"), { recursive: true });
	writeFileSync(join(project, "videowright.config.ts"), 'import { defineConfig } from "videowright";\nexport default defineConfig({ projectStructure: "v1" });\n');
	writeFileSync(join(project, "timeline.ts"), 'import "../shared/style.css";\nexport default { meta: { title: "t" }, segments: [{ id: "a" }] };\n');
	writeFileSync(join(project, "segments/a/index.ts"), "export default { id: 'a', advances: [1], play: async () => {} };\n");
	const r = spawnSync("node", [join(kit, "render", "vw.ts"), "render", join(project, "timeline.ts"), "--dry-run"], { encoding: "utf-8", timeout: 120000 });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /total frames:/);
	assert.ok(r.stderr.includes("serve root (auto): " + realpathSync(kit)), "the auto serve root is announced");
});

test("render: --serve-root adds a directory outside the project", { skip: !canRender }, () => {
	const vendor = mkdtempSync(join(tmpdir(), "vw-vendor-"));
	mkdirSync(join(vendor, "shared2"), { recursive: true });
	writeFileSync(join(vendor, "shared2/theme.css"), "body{background:#000}");
	const dir = project({ "timeline.ts": readFileSync(join(HERE, "example/timeline.ts"), "utf-8").replace('import "./styles', 'import "../shared2/theme.css";\nimport "./styles') });
	const r = render(join(dir, "timeline.ts"), "--serve-root", vendor, "--dry-run");
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /total frames: 140/);
});

test("render: a project nested two levels deep in the renderer's tree imports siblings at their real paths", { skip: !canRender }, () => {
	const top = mkdtempSync(join(tmpdir(), "vw-nest-"));
	mkdirSync(join(top, "render"), { recursive: true });
	cpSync(VW, join(top, "render", "vw.ts"));
	cpSync(join(HERE, "layout-check.js"), join(top, "render", "layout-check.js"));
	mkdirSync(join(top, "common"), { recursive: true });
	writeFileSync(join(top, "common/value.ts"), 'throw new Error("served the wrong file: top/common/value.ts");\n');
	mkdirSync(join(top, "sub/common"), { recursive: true });
	writeFileSync(join(top, "sub/common/value.ts"), 'export const which = "right";\n');
	writeFileSync(join(top, "sub/common/style.css"), "body{background:#000}");
	const proj = join(top, "sub/example");
	mkdirSync(join(proj, "segments/a"), { recursive: true });
	writeFileSync(join(proj, "videowright.config.ts"), 'import { defineConfig } from "videowright";\nexport default defineConfig({ projectStructure: "v1" });\n');
	writeFileSync(join(proj, "timeline.ts"), 'import "../common/style.css";\nexport default { meta: { title: "t" }, segments: [{ id: "a" }] };\n');
	writeFileSync(join(proj, "segments/a/index.ts"), 'import { which } from "../../../common/value.ts";\nexport default { id: "a", advances: [1], play: async () => { if (which !== "right") throw new Error("served the wrong file: " + which); } };\n');
	const r = spawnSync("node", [join(top, "render", "vw.ts"), "render", join(proj, "timeline.ts"), "--dry-run"], { encoding: "utf-8", timeout: 120000 });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /total frames:/);
});

test("render: a --serve-root that is not a directory is a named error", () => {
	const r = render(join(HERE, "example", "timeline.ts"), "--serve-root", "/definitely/not/a/dir");
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /--serve-root is not a directory: .*\/definitely\/not\/a\/dir/);
});

test("render: no auto serve root when the enclosing tree is the system temp dir", { skip: !canRender }, () => {
	const top = mkdtempSync(join(tmpdir(), "vw-sys-"));
	cpSync(VW, join(top, "vw.ts"));
	cpSync(join(HERE, "layout-check.js"), join(top, "layout-check.js"));
	mkdirSync(join(top, "shared"), { recursive: true });
	writeFileSync(join(top, "shared/style.css"), "body{background:#000}");
	const proj = join(top, "example");
	mkdirSync(join(proj, "segments/a"), { recursive: true });
	writeFileSync(join(proj, "videowright.config.ts"), 'import { defineConfig } from "videowright";\nexport default defineConfig({ projectStructure: "v1" });\n');
	writeFileSync(join(proj, "timeline.ts"), 'import "../shared/style.css";\nexport default { meta: { title: "t" }, segments: [{ id: "a" }] };\n');
	writeFileSync(join(proj, "segments/a/index.ts"), "export default { id: 'a', advances: [1], play: async () => {} };\n");
	const r = spawnSync("node", [join(top, "vw.ts"), "render", join(proj, "timeline.ts"), "--dry-run"], { encoding: "utf-8", timeout: 120000 });
	assert.notEqual(r.status, 0, "without an auto root the import outside the project must fail");
	assert.ok(!/serve root \(auto\)/.test(r.stderr + r.stdout), "no auto root is announced for a system-wide enclosing tree");
});

test("render: a missing narration track renders silent with a warning", { skip: !canRender }, () => {
	const dir = project({ "timeline.ts": 'import type { Timeline } from "videowright";\nconst timeline: Timeline = { meta: { title: "t" }, default_audio_track: { audio_file: "audio/missing.wav", length_s: 4, timing: { perSegment: { title: [2], steps: [2] } } } as any, segments: [{ id: "title" }, { id: "steps", transition: "fade" }] };\nexport default timeline;\n' });
	const r = render(join(dir, "timeline.ts"), "--dry-run");
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /Warning: audio file not found: audio\/missing\.wav \(rendering silent\)/);
	assert.match(r.stdout, /total frames: 80/);
});

test("render: --no-check cannot be combined with --check or --frames", () => {
	const a = render(join(HERE, "example", "timeline.ts"), "--check", "--no-check");
	assert.notEqual(a.status, 0);
	assert.match(a.stderr, /--no-check cannot be combined with --check/);
	const b = render(join(HERE, "example", "timeline.ts"), "--no-check", "--frames", "some-dir");
	assert.notEqual(b.status, 0);
	assert.match(b.stderr, /--frames/);
});

test("render: --no-check skips the layout check so layout-check.js is not required", { skip: !canRender }, () => {
	const bare = mkdtempSync(join(tmpdir(), "vw-bare-"));
	cpSync(VW, join(bare, "vw.ts"));
	const out = join(mkdtempSync(join(tmpdir(), "vw-out-")), "o.mp4");
	const stripped = (args: string[]) => spawnSync("node", [join(bare, "vw.ts"), "render", join(HERE, "example", "timeline.ts"), ...args], { encoding: "utf-8", timeout: 120000 });
	const r = stripped(["--no-check", "--fps", "5", "--output", out]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /Rendered 35 frames/);
	assert.ok(!/layout check/.test(r.stdout), "no check output without layout-check.js");
	const c = stripped(["--check"]);
	assert.notEqual(c.status, 0);
	assert.match(c.stderr, /Missing .*layout-check\.js/);
});

test("render: layout-check.vocab.json is validated", { skip: !canRender }, () => {
	const dir = project({ "layout-check.vocab.json": "{oops" });
	const r = render(join(dir, "timeline.ts"), "--check");
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /layout-check\.vocab\.json is not valid JSON/);
});

const lintSegment = (inner: string) => `export default { id: "a", advances: [1], mount(el) { el.innerHTML = ${JSON.stringify(inner)}; }, play: async () => {} };\n`;
const lintFiles = (inner: string) => ({
	"lint.css": ":root { --vw-tailwind: 1; }\n.known { color: #fff; }\n",
	"timeline.ts": 'import "./lint.css";\nexport default { meta: { title: "t" }, segments: [{ id: "a" }] };\n',
	"segments/a/index.ts": lintSegment(inner),
});
const lintDom = '<div data-logo style="position:fixed;top:10px;left:20px;width:300px;height:90px"></div><div class="text-xl text-[#fff]" style="position:absolute;left:40px;top:40px;font-size:24px">linted</div>';

test("render: layout-check.vocab.json supplies the lint vocabulary and chrome selectors", { skip: !canRender }, () => {
	const dir = project({ ...lintFiles(lintDom), "layout-check.vocab.json": '{"sizes":{"xl":"text-heading-lg"},"greys":{"text":"text-secondary"},"chrome":"[data-logo]"}' });
	const r = render(join(dir, "timeline.ts"), "--check");
	assert.notEqual(r.status, 0, r.stdout);
	assert.match(r.stderr, /unknown-class: text-xl -> use text-heading-lg/);
	assert.match(r.stderr, /unknown-class: text-\[#fff\] -> use a colour class the stylesheets define \(e\.g\. text-secondary\)/);
	assert.match(r.stderr, /covers chrome/);
});

test("render: vocab palette entries exempt matching classes and colour values", { skip: !canRender }, () => {
	const dom = '<div data-logo style="position:fixed;top:10px;left:20px;width:300px;height:90px"></div><div class="bg-[#0f172a] text-[#123456]" style="position:absolute;left:40px;top:40px;font-size:24px">linted</div>';
	const dir = project({ ...lintFiles(dom), "layout-check.vocab.json": '{"palette":["#0f172a"]}' });
	const r = render(join(dir, "timeline.ts"), "--check");
	assert.notEqual(r.status, 0, r.stdout);
	assert.doesNotMatch(r.stderr, /unknown-class: bg-\[#0f172a\]/, "an on-palette colour value is exempt");
	assert.match(r.stderr, /unknown-class: text-\[#123456\] -> use a colour class the stylesheets define/);
});

test("render: without a vocab file the lint hints stay generic", { skip: !canRender }, () => {
	const dir = project(lintFiles(lintDom));
	const r = render(join(dir, "timeline.ts"), "--check");
	assert.notEqual(r.status, 0, r.stdout);
	assert.match(r.stderr, /unknown-class: text-xl -> use a type class the stylesheets define/);
	assert.doesNotMatch(r.stderr, /use text-heading-lg/);
	assert.doesNotMatch(r.stderr, /covers chrome/);
});

test("render: contrast math understands oklch gradient stops", { skip: !canRender }, () => {
	const dir = project({ "timeline.ts": 'export default { meta: { title: "t" }, segments: [{ id: "a" }] };\n', "segments/a/index.ts": lintSegment('<div style="position:absolute;left:300px;top:200px;width:600px;height:100px;background:linear-gradient(90deg, oklch(0.94 0.02 145), oklch(0.88 0.03 145));color:#1c3a2a;font-size:24px">oklch background</div>') });
	const r = render(join(dir, "timeline.ts"), "--check");
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /layout check: OK/);
});

test("render: gradient-clipped text counts ancestor opacity once", { skip: !canRender }, () => {
	const dir = project({ "timeline.ts": 'export default { meta: { title: "t" }, segments: [{ id: "a" }] };\n', "segments/a/index.ts": lintSegment('<div style="position:absolute;left:300px;top:200px;width:400px;height:80px;background:#404040;padding:10px"><div style="opacity:.5"><span style="background:linear-gradient(90deg,#fff,#fff);-webkit-background-clip:text;background-clip:text;color:transparent;font-size:24px">washed</span></div></div>') });
	const r = render(join(dir, "timeline.ts"), "--check");
	assert.equal(r.status, 0, r.stderr);
	assert.doesNotMatch(r.stderr, /low contrast/);
});

test("render: nested semi-transparent ancestors are composited once", { skip: !canRender }, () => {
	const dir = project({ "timeline.ts": 'export default { meta: { title: "t" }, segments: [{ id: "a" }] };\n', "segments/a/index.ts": lintSegment('<div style="position:absolute;left:300px;top:200px;background:#fff;opacity:.5;padding:30px"><div style="background:#808080;opacity:.5;padding:30px"><span style="color:#fff;font-size:20px">washed</span></div></div>') });
	const r = render(join(dir, "timeline.ts"), "--check");
	assert.notEqual(r.status, 0, r.stdout);
	assert.match(r.stderr, /low contrast: span "washed" \d+\.\d\d:1 < 4\.5:1 \(#808080 on #606060, 20px\)/);
});

test("render: an unreadable stylesheet skips the class lint with a note instead of flooding", { skip: !canRender }, async () => {
	const crossOrigin = createServer((req, res) => (res.writeHead(200, { "content-type": "text/css" }), res.end(".onlythere{color:#fff}\n")));
	await new Promise<void>((resolvePromise) => crossOrigin.listen(0, "127.0.0.1", () => resolvePromise()));
	try {
		const port = (crossOrigin.address() as any).port;
		const dir = project({
			"lint.css": `@import url("http://127.0.0.1:${port}/x.css");\n:root { --vw-tailwind: 1; }\n`,
			"timeline.ts": 'import "./lint.css";\nexport default { meta: { title: "t" }, segments: [{ id: "a" }] };\n',
			"segments/a/index.ts": lintSegment('<div class="onlythere" style="position:absolute;left:300px;top:200px;font-size:24px">cross origin</div>'),
		});
		const r = await new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
			const p = spawn("node", [VW, "render", join(dir, "timeline.ts"), "--check"], { stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "", stderr = "";
			p.stdout.on("data", (d: Buffer) => (stdout += d));
			p.stderr.on("data", (d: Buffer) => (stderr += d));
			p.on("close", (status) => done({ status: status ?? 1, stdout, stderr }));
		});
		assert.equal(r.status, 0, r.stdout + r.stderr);
		assert.match(r.stdout, /class lint skipped: \d+ stylesheet/);
		assert.doesNotMatch(r.stderr + r.stdout, /unknown-class: /);
	} finally {
		crossOrigin.close();
	}
});

test("every style has a folder with style.css, STYLE.md and the whole class contract", () => {
	const dir = join(HERE, "example", "styles");
	const styles = readdirSync(dir);
	assert.ok(styles.length >= 3);
	for (const s of styles) {
		for (const f of ["style.css", "STYLE.md"]) assert.ok(existsSync(join(dir, s, f)), `${s}/${f} is missing`);
		const css = readFileSync(join(dir, s, "style.css"), "utf-8");
		for (const cls of [".tvr-stage", ".tvr-line", ".tvr-title", ".tvr-subtitle", ".tvr-accent"]) assert.ok(css.includes(cls), `${s}/style.css is missing ${cls}`);
	}
});
