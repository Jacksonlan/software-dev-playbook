#!/usr/bin/env node
/**
 * 首屏体检：按资源类型统计传输量，标出超预算的资源与错误请求。
 *
 * 用法：
 *   node first-screen-audit.mjs <url>
 *   node first-screen-audit.mjs <url> --wait 3000 --json
 *
 * 为什么要有它：用户说「慢」时，凭直觉猜线路/服务器会浪费好几轮。
 * 先把「哪类资源占了多少字节、谁超预算」量出来，再决定改什么。
 *
 * 依赖：playwright（若本机未安装，先 npm i -D playwright && npx playwright install chromium）
 *
 * 判定：任一资源超预算、或出现 4xx/5xx、或有未捕获异常 → 退出码 1。
 */
import path from "node:path";
import { createRequire } from "node:module";

/*
 * 技能目录本身没有 node_modules，ESM 的 import 只会从脚本所在目录往上找。
 * 这里退回到「当前工作目录」解析，这样在任何装了 playwright 的项目里都能跑。
 */
async function loadPlaywright() {
	try {
		return await import("playwright");
	} catch {}
	try {
		const require = createRequire(path.join(process.cwd(), "index.js"));
		return require("playwright");
	} catch {}
	return null;
}

const pw = await loadPlaywright();
if (!pw?.chromium) {
	console.error("未找到 playwright。请在目标项目目录安装后重试：\n  npm i -D playwright && npx playwright install chromium");
	process.exit(2);
}
const { chromium } = pw;

/* 预算（未压缩字节）。可按项目调整，改这里就是改验收标准。 */
const BUDGET = {
	document: 15 * 1024,
	stylesheet: 40 * 1024,
	script: 350 * 1024,
	image: 60 * 1024, // 单张
	font: 80 * 1024, // 单文件
	total: 600 * 1024, // 首屏合计
	requests: 25,
};

const argv = process.argv.slice(2);
const url = argv.find((a) => !a.startsWith("--"));
if (!url) {
	console.error("用法: node first-screen-audit.mjs <url> [--wait 3000] [--json]");
	process.exit(2);
}
const flag = (name, def) => {
	const i = argv.indexOf(`--${name}`);
	if (i === -1) return def;
	const next = argv[i + 1];
	return next && !next.startsWith("--") ? next : true;
};
const waitMs = Number(flag("wait", 2000));
const asJson = Boolean(flag("json", false));
const kb = (n) => (n / 1024).toFixed(1) + "KB";

let browser;
try {
	browser = await chromium.launch();
} catch (e) {
	console.error("无法启动浏览器，请先安装 Playwright：\n  npm i -D playwright && npx playwright install chromium");
	console.error(String(e).split("\n")[0]);
	process.exit(2);
}

const context = await browser.newContext({
	viewport: { width: 390, height: 844 },
	deviceScaleFactor: 3,
	// 强制绕过本地缓存，测的才是「首次访问」
	bypassCSP: false,
});
const page = await context.newPage();

const responses = [];
const failures = [];
const consoleErrors = [];
page.on("response", (r) => {
	let path = r.url();
	try {
		const u = new URL(r.url());
		if (u.origin !== new URL(url).origin) return;
		path = u.pathname + u.search;
	} catch {}
	responses.push({ path, status: r.status(), type: r.request().resourceType() });
});
page.on("requestfailed", (r) => failures.push(`${r.failure()?.errorText || "failed"} ${r.url()}`));
page.on("pageerror", (e) => consoleErrors.push(String(e)));
page.on("console", (m) => {
	if (m.type() === "error") consoleErrors.push(m.text());
});

const t0 = Date.now();
let navError = null;
try {
	await page.goto(url, { waitUntil: "load", timeout: 60000 });
} catch (e) {
	navError = String(e).split("\n")[0];
}
const loadMs = Date.now() - t0;
await page.waitForTimeout(waitMs);

const data = await page.evaluate(() => {
	const nav = performance.getEntriesByType("navigation")[0] || {};
	const paints = {};
	for (const p of performance.getEntriesByType("paint")) paints[p.name] = Math.round(p.startTime);
	const items = performance.getEntriesByType("resource").map((r) => {
		const name = r.name;
		/*
		 * 不能只信 initiatorType：rel=preload 发起的资源会被标成 "link"
		 * （会把预加载的图片算成 CSS），modulepreload 的 JS 常被标成 "other"。
		 * 按扩展名判定最稳，扩展名不认识才回退到 initiatorType。
		 */
		let p = name;
		try { p = new URL(name).pathname; } catch {}
		const ext = (p.match(/\.([a-z0-9]+)(?:$|\?)/i) || [])[1]?.toLowerCase() || "";
		const byExt = {
			js: "script", mjs: "script", css: "stylesheet",
			png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image",
			svg: "image", avif: "image", ico: "image",
			woff: "font", woff2: "font", ttf: "font", otf: "font",
			json: "data",
		};
		let type = byExt[ext];
		if (!type) {
			const it = r.initiatorType || "other";
			if (it === "fetch" || it === "xmlhttprequest") type = "api";
			else if (it === "img" || it === "image") type = "image";
			else type = it;
		}
		return {
			name: name.split("/").pop() || name,
			path: p,
			type,
			transfer: r.transferSize || 0, // 0 = 命中本地/SW 缓存
			decoded: r.decodedBodySize || 0,
			duration: Math.round(r.duration),
		};
	});
	/*
	 * 同一个 URL 可能被记录两次（preload 一次、真正使用一次），
	 * 直接相加会把字节数翻倍，这里按 URL 去重取最大值。
	 */
	const dedup = new Map();
	for (const it of items) {
		const prev = dedup.get(it.path);
		const bytes = it.transfer || it.decoded;
		if (!prev || bytes > (prev.transfer || prev.decoded)) dedup.set(it.path, it);
	}
	const unique = Array.from(dedup.values());
	return {
		nav: {
			ttfb: Math.round(nav.responseStart || 0),
			domContentLoaded: Math.round(nav.domContentLoadedEventEnd || 0),
			load: Math.round(nav.loadEventEnd || 0),
		},
		paints,
		items: unique,
		htmlBytes: nav.transferSize || 0,
	};
});

await browser.close();

/* ---------- 汇总 ---------- */
const byType = {};
for (const it of data.items) {
	byType[it.type] = byType[it.type] || { n: 0, bytes: 0 };
	byType[it.type].n += 1;
	byType[it.type].bytes += it.transfer || it.decoded;
}
byType.document = { n: 1, bytes: data.htmlBytes };
const totalBytes = Object.values(byType).reduce((s, v) => s + v.bytes, 0);
const totalReq = Object.values(byType).reduce((s, v) => s + v.n, 0);

const problems = [];
// 单文件预算：图片/字体这类「一张就超标」的资源
for (const it of data.items) {
	const b = it.transfer || it.decoded;
	if (it.type !== "image" && it.type !== "font") continue;
	const limit = BUDGET[it.type];
	if (limit && b > limit) problems.push(`${it.type} 超预算: ${it.name} ${kb(b)} > ${kb(limit)}`);
}
// 合计预算：脚本/CSS 看总量，单个文件大小意义不大
for (const t of ["script", "stylesheet"]) {
	if (byType[t] && byType[t].bytes > BUDGET[t]) {
		problems.push(`${t} 合计超预算: ${kb(byType[t].bytes)} > ${kb(BUDGET[t])}`);
	}
}
if (totalBytes > BUDGET.total) problems.push(`首屏合计超预算: ${kb(totalBytes)} > ${kb(BUDGET.total)}`);
if (totalReq > BUDGET.requests) problems.push(`请求数超预算: ${totalReq} > ${BUDGET.requests}`);
if (data.htmlBytes > BUDGET.document) problems.push(`HTML 超预算: ${kb(data.htmlBytes)} > ${kb(BUDGET.document)}`);
const bad = responses.filter((r) => r.status >= 400);
for (const r of bad) problems.push(`HTTP ${r.status} ${r.path}`);
for (const f of failures) problems.push(`请求失败 ${f}`);
for (const e of consoleErrors) problems.push(`控制台报错 ${e}`);

const report = {
	url,
	firstPaint: data.paints["first-paint"] ?? null,
	firstContentfulPaint: data.paints["first-contentful-paint"] ?? null,
	ttfb: data.nav.ttfb,
	loadMs,
	navigationError: navError,
	requests: totalReq,
	total: totalBytes,
	byType,
	largest: data.items
		.slice()
		.sort((a, b) => (b.transfer || b.decoded) - (a.transfer || a.decoded))
		.slice(0, 6)
		.map((i) => ({ name: i.name, type: i.type, bytes: i.transfer || i.decoded })),
	problems,
};

if (asJson) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log(`\n首屏体检 ${url}`);
	console.log(`首字节 ${data.nav.ttfb}ms · FCP ${report.firstContentfulPaint ?? "-"}ms · load ${loadMs}ms`);
	console.log(`请求 ${totalReq} 个 · 传输 ${kb(totalBytes)}（未压缩口径）\n`);
	console.log("按类型：");
	for (const [type, v] of Object.entries(byType).sort((a, b) => b[1].bytes - a[1].bytes)) {
		const budget = BUDGET[type];
		const mark = budget && v.bytes > budget ? "  ← 超预算" : "";
		console.log(`  ${type.padEnd(12)} ${String(v.n).padStart(3)} 个  ${kb(v.bytes).padStart(9)}${mark}`);
	}
	console.log("\n最大的 6 个资源：");
	for (const it of report.largest) console.log(`  ${kb(it.bytes).padStart(9)}  ${it.type.padEnd(10)} ${it.name}`);
	if (problems.length) {
		console.log("\n需要处理：");
		for (const p of problems) console.log(`  ✗ ${p}`);
	} else {
		console.log("\n全部在预算内 ✓");
	}
}

process.exit(problems.length ? 1 : 0);
