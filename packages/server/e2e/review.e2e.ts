// Runs the real UI, CLI, and server to test the review workflow from end to end.
// Starts a separate server with data in a temporary folder so that your regular documents are not
// touched.
// With E2E_TARGET=local, tests hikidashi serve instead of cf dev (run build:local first).
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, globSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { DocumentDetail } from "@hikidashi/core";
import {
	chromium,
	type Browser,
	type BrowserContext,
	type Frame,
	type Page,
} from "playwright-core";

/** When running groups in parallel, give each one a different port */
const PORT = Number(process.env["E2E_PORT"] ?? 5187);
const IS_LOCAL = process.env["E2E_TARGET"] === "local";
const URL_ = `http://${IS_LOCAL ? "127.0.0.1" : "localhost"}:${PORT}`;
const SERVER = join(import.meta.dirname, "..");
const CLI = join(SERVER, "../cli/src/main.ts");
let root = "";
let server: ChildProcess;
let browser: Browser;
/** The browser cookies and CLI token for serve. Left empty for cf dev */
let cookies: Awaited<ReturnType<BrowserContext["cookies"]>> = [];
let cliHeaders: Record<string, string> = {};

/**
 * Makes the tests work even if the installed Chromium version differs from the one playwright-core
 * expects
 */
function browserPath(): string {
	const expected = chromium.executablePath();
	if (existsSync(expected)) return expected;
	const cache = process.platform === "darwin" ? "Library/Caches" : ".cache";
	const found = globSync(join(homedir(), cache, "ms-playwright/chromium_headless_shell-*/*/*"))
		.filter((p) => /[\\/](chrome-)?headless[-_]shell$/.test(p))
		.sort()
		.at(-1);
	if (!found)
		throw new Error("npx playwright-core install chromium-headless-shell を実行してください");
	return found;
}
const env = (): NodeJS.ProcessEnv => ({
	...process.env,
	HIKIDASHI_CONFIG_DIR: join(root, "config"),
	HIKIDASHI_DATA_DIR: join(root, "data"),
	HIKIDASHI_URL: URL_,
	HIKIDASHI_ACTOR: "claude-code",
});
async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	try {
		const { stdout, stderr } = await promisify(execFile)("node", [CLI, ...args], { env: env() });
		return { code: 0, out: stdout.trim(), err: stderr };
	} catch (error) {
		const e = error as { code: number; stdout: string; stderr: string };
		return { code: e.code, out: e.stdout, err: e.stderr };
	}
}
const browserHeaders = (): Record<string, string> => ({
	...(cookies.length === 0
		? {}
		: { Cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; ") }),
	Origin: URL_,
});
const api = async (path: string, body?: unknown, actor: string | null = "claude-code@server1") => {
	const response = await fetch(URL_ + path, {
		method: body === undefined ? "GET" : "POST",
		headers: {
			"Content-Type": "application/json",
			...(actor === null ? browserHeaders() : { "X-Hikidashi-Actor": actor, ...cliHeaders }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return response.json();
};
/** Reads as the user, because a version that an AI has seen is kept in the history */
const detail = async (id: string) =>
	(await api(`/api/documents/${id}`, undefined, null)) as DocumentDetail;
const PIXEL =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function create(
	name: string,
	content: string,
): Promise<{ file: string; id: string; url: string }> {
	const folder = await mkdtemp(join(root, "doc-"));
	const file = join(folder, name);
	await mkdir(join(folder, "img"));
	await writeFile(join(folder, "img/a.png"), Buffer.from(PIXEL, "base64"));
	await writeFile(file, content);
	const pushed = await cli("push", "--json", file);
	assert.equal(pushed.code, 0, pushed.err);
	return { file, ...(JSON.parse(pushed.out) as { id: string; url: string }) };
}
async function open(
	url: string,
	options: { width?: number; height?: number; locale?: string } = {},
): Promise<Page> {
	const { width = 1400, height = 800, locale = "ja-JP" } = options;
	const page = await browser.newPage({
		viewport: { width, height },
		locale,
		storageState: { cookies, origins: [] },
	});
	page.setDefaultTimeout(8000);
	await page.goto(url);
	await page.locator("iframe, .cm-content").first().waitFor();
	return page;
}
/** Redrawing replaces the frame, so wait until one that matches appears */
async function frameWith(page: Page, selector: string): Promise<Frame> {
	for (let i = 0; i < 80; i++) {
		const frame = page.frames().find((f) => f.url().includes("/frame"));
		const ready = await frame
			?.evaluate(
				(s) =>
					document.documentElement.dataset["hkMode"] !== undefined &&
					document.querySelector(s) !== null,
				selector,
			)
			.catch(() => false);
		if (frame && ready) return frame;
		await sleep(100);
	}
	throw new Error(`枠の中に ${selector} が出ません`);
}
async function setMode(page: Page, name: "編集" | "提案" | "閲覧"): Promise<void> {
	await page.getByRole("button", { name: /^モード/ }).click();
	await page.getByRole("menuitemradio", { name }).click();
}
async function editMode(page: Page): Promise<Frame> {
	await setMode(page, "編集");
	return frameWith(page, '[data-hk-mode="edit"] body');
}
/**
 * Waits until the button can be pressed before pressing it. Calling click too early makes
 * Playwright scroll the page
 */
async function decide(page: Page, label: "承認" | "拒否"): Promise<void> {
	const button = page.locator(`button[aria-label="${label}"][aria-disabled="false"]`);
	await button.waitFor();
	await button.click();
}
/** Simulates Japanese IME composition and commit */
async function ime(page: Page, steps: string[], result: string): Promise<void> {
	const cdp = await page.context().newCDPSession(page);
	for (const text of steps) {
		await cdp.send("Input.imeSetComposition", {
			text,
			selectionStart: text.length,
			selectionEnd: text.length,
		});
	}
	await cdp.send("Input.insertText", { text: result });
	await cdp.detach();
}
const content = async (id: string, version: number): Promise<string> =>
	((await api(`/api/documents/${id}/versions/${version}`, undefined, null)) as { content: string })
		.content;
/** Waits until the automatic save has produced the content, which can take several versions */
async function written(id: string, expected: string | RegExp): Promise<string> {
	let now = "";
	await until(
		async () => {
			now = await content(id, (await detail(id)).document.latestVersion);
			return typeof expected === "string" ? now === expected : expected.test(now ?? "");
		},
		() => `${String(expected)} の保存。今の内容は ${now}`,
	);
	return now;
}
const saved = async (id: string, version: number): Promise<string> => {
	await until(
		async () => (await detail(id)).document.latestVersion === version,
		`版${version}の保存`,
	);
	return content(id, version);
};
/** Places the caret at the given position in the frame's text */
const caret = (frame: Frame, text: string, offset = text.length, length = 0) =>
	frame.evaluate(
		([wanted, at, size]) => {
			const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				const start = node.textContent?.indexOf(wanted) ?? -1;
				if (start < 0) continue;
				document.body.focus();
				getSelection()?.setBaseAndExtent(node, start + at, node, start + at + size);
				return;
			}
			throw new Error("文章がありません");
		},
		[text, offset, length] as const,
	);

async function until<T>(
	run: () => Promise<T | undefined | false>,
	what: string | (() => string),
	seconds = 6,
): Promise<T> {
	for (let i = 0; i < seconds * 10; i++) {
		const value = await run();
		if (value) return value;
		await sleep(100);
	}
	throw new Error(`時間内に起きませんでした：${typeof what === "string" ? what : what()}`);
}
const selectText = (frame: Frame, text: string) =>
	frame.evaluate((wanted) => {
		const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const at = node.textContent?.indexOf(wanted) ?? -1;
			if (at < 0) continue;
			getSelection()?.setBaseAndExtent(node, at, node, at + wanted.length);
			window.dispatchEvent(new PointerEvent("pointerup"));
			return;
		}
		throw new Error("文章がありません");
	}, text);

async function startDev(): Promise<string> {
	server = spawn("npx", ["vp", "dev", "--port", String(PORT), "--strictPort", "--bypass-lock"], {
		cwd: SERVER,
		env: { ...process.env, HIKIDASHI_DEV_DIR: join(root, "dev") },
		stdio: "ignore",
		detached: true,
	});
	await until(
		() =>
			fetch(URL_).then(
				(r) => r.ok,
				() => false,
			),
		"サーバーの起動",
		30,
	);
	return URL_;
}
/** Starts hikidashi serve and returns the login URL it prints in the terminal */
async function startLocal(): Promise<string> {
	const child = spawn("node", [CLI, "serve", "--port", String(PORT)], {
		env: env(),
		stdio: ["ignore", "pipe", "inherit"],
		detached: true,
	});
	server = child;
	let output = "";
	child.stdout.on("data", (data) => (output += String(data)));
	const url = await until(
		async () => /http\S+\/login\?code=\S+/.exec(output)?.[0],
		"サーバーの起動",
	);
	const { token } = JSON.parse(await readFile(join(root, "config/local.json"), "utf8")) as {
		token: string;
	};
	cliHeaders = { Authorization: `Bearer ${token}` };
	return url;
}

before(async () => {
	root = await mkdtemp(join(tmpdir(), "hikidashi-e2e-"));
	const start = IS_LOCAL ? startLocal : startDev;
	const url = await start();
	browser = await chromium.launch({ executablePath: browserPath() });
	// Get the initial reload caused by dependency optimization out of the way here
	const page = await browser.newPage({ locale: "ja-JP" });
	await page.goto(url);
	await page.getByText("まだ文書がありません").waitFor();
	cookies = await page.context().cookies();
	await page.close();
});
after(async () => {
	await browser?.close();
	if (server?.pid) process.kill(-server.pid);
	await sleep(500);
	await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const LONG = Array.from({ length: 60 }, (_, i) => `<p>段落${i}の文です。</p>`).join("\n");

describe("レビュー", { concurrency: 5 }, () => {
	test("コメントを付け、AI の返信が本文のそばに届き、済みにできる", async () => {
		const { id, url } = await create("a.html", `<h1>題</h1><p>費用は<b>100円</b>です。</p>${LONG}`);
		assert.match(id, /^[a-z2-9]{26}-a$/);
		const page = await open(url);
		const frame = await frameWith(page, "h1");
		await selectText(frame, "段落3の文");
		await page.getByRole("button", { name: "コメントする" }).click();
		await page.getByLabel("コメントを書く").fill("根拠は？");
		await page.keyboard.press("ControlOrMeta+Enter");
		const card = page.getByRole("button", { name: "根拠は？" });
		await card.waitFor();
		const { comments } = await detail(id);
		assert.equal(comments[0]?.anchor?.quote, "段落3の文");
		await until(
			() => frame.evaluate(() => CSS.highlights.get("hk-comment-0")?.size === 1),
			"自分の色での強調",
		);
		const line = await frame.locator("p", { hasText: "段落3の文" }).first().boundingBox();
		const box = await card.boundingBox();
		assert.ok(line && box && Math.abs(line.y - box.y) < 40, "該当する行の横に出る");
		await api(`/api/comments/${comments[0]?.id}/replies`, { body: "表2にあります" });
		await page.getByRole("button", { name: "表2にあります" }).click();
		const status = await cli("status", url);
		assert.match(status.out, /on "段落3の文"[\s\S]*根拠は？[\s\S]*表2にあります/);
		await page.getByRole("button", { name: "済みにする" }).click();
		await until(
			async () => (await page.getByLabel("コメント", { exact: true }).count()) === 0,
			"済みにしたコメントが消える",
		);
		await page.getByRole("button", { name: "未処理 0" }).click();
		await page.getByRole("tab", { name: "済み 1" }).click();
		await page.getByLabel("コメントと提案の一覧").getByText("根拠は？").waitFor();
		await page.close();
	});

	test("図を選んでコメントを付けられる", async () => {
		const { id, url } = await create(
			"b.html",
			`<h1>題</h1><figure><svg width="200" height="80"><rect width="200" height="80"/></svg><figcaption>構成図</figcaption></figure>`,
		);
		const page = await open(url);
		await page.getByRole("button", { name: "図にコメント" }).click();
		const frame = await frameWith(page, '[data-hk-mode="pick"] rect');
		await frame.click("rect");
		await page.getByLabel("コメントを書く").fill("矢印の向き");
		await page.getByRole("button", { name: "コメントする" }).click();
		await page.getByRole("button", { name: "矢印の向き" }).waitFor();
		assert.equal((await detail(id)).comments[0]?.anchor?.element?.label, "Figure: 構成図");
		await frame.waitForSelector("figure[data-hk-c]");
		await page.close();
	});

	test("提案が本文に重なり、承認すると位置を保ったまま反映される", async () => {
		const { id, file, url } = await create("c.html", `<h1>題</h1>${LONG}`);
		const page = await open(url);
		const edit = { before: "段落40の文", after: "段落40の新しい文", prefix: "", suffix: "" };
		await api(`/api/documents/${id}/proposals`, { edit, reason: "言い換え" });
		const frame = await frameWith(page, "ins[data-hk-p]");
		assert.equal(await frame.textContent("ins[data-hk-p]"), "新しい");
		await page.getByRole("button", { name: "次の項目へ" }).click();
		await until(() => frame.evaluate(() => scrollY > 300), "提案の位置への移動");
		await sleep(700);
		const y = await frame.evaluate(() => scrollY);
		await decide(page, "承認");
		await saved(id, 2);
		const next = await until(async () => {
			const f = page.frames().find((x) => x.url().includes("/frame"));
			const done = await f
				?.evaluate(
					() =>
						!document.querySelector("ins") &&
						document.body?.innerText.includes("新しい文") &&
						scrollY > 0 &&
						// An approved proposal needs no more decisions, so it is not highlighted
						[...CSS.highlights.values()].every(({ size }) => size === 0),
				)
				.catch(() => false);
			return done ? f : undefined;
		}, "承認後の表示");
		assert.ok(Math.abs((await next.evaluate(() => scrollY)) - y) < 60);
		const pulled = await cli("pull", file);
		assert.equal(pulled.code, 0, pulled.err);
		assert.match(await readFile(file, "utf8"), /段落40の新しい文です。/);
		await page.close();
	});

	test("提案の内容は Markdown では本文で示し、本文では分からない変更だけをカードに出す", async () => {
		const md = await create(
			"card.md",
			"# 題\n\n古い文。\n\n[資料](https://a.example/)を見る。\n\n式は $x^2$ です。\n\n$$\ny=1\n$$\n",
		);
		const html = await create(
			"card.html",
			"<h1>題</h1><svg width=200 height=40><text x=9 y=25>古い箱</text></svg>",
		);
		const propose = (id: string, before: string, after: string, reason: string) =>
			api(`/api/documents/${id}/proposals`, { edit: { before, after }, reason });
		await propose(md.id, "古い文。", "新しい文。", "理由A");
		await propose(md.id, "https://a.example/", "https://b.example/", "理由B");
		await propose(md.id, "$x^2$", "$x^3$", "理由D");
		await propose(md.id, "$$\ny=1\n$$", "$$\ny=2\n$$", "理由E");
		// Text added right after and right before a formula on its own line
		const near = await create("near.md", "# 題\n\n前の文。\n\n$$\nz=1\n$$\n\n- [ ] 作業1\n");
		await propose(near.id, "z=1\n$$\n", "z=1\n$$\n\n後に加える文。\n", "理由F");
		await propose(near.id, "$$\nz=1", "前に加える文。\n\n$$\nz=1", "理由G");
		await propose(near.id, "作業1", "作業1\n- [ ] 作業2", "理由H");
		await propose(html.id, "古い箱", "新しい箱", "理由C");
		const page = await open(md.url);
		const before = page.getByText("変更前：");
		const toggle = (reason: string) =>
			page.getByRole("button", { name: `提案を開く：${reason}` }).click();
		await toggle("理由A");
		await page.getByRole("region", { name: "提案" }).getByText("理由A").waitFor();
		assert.equal(await before.count(), 0);
		assert.equal(await page.locator(".md-ins").first().textContent(), "新し");
		// An open card covers the next mark, so close it before moving on
		await toggle("理由A");
		await toggle("理由B");
		await page.getByText("https://b.example/").first().waitFor();
		assert.equal(await before.count(), 1);
		await toggle("理由B");
		for (const reason of ["理由D", "理由E"]) {
			await toggle(reason);
			await page.getByRole("region", { name: "提案" }).getByText(reason).waitFor();
			assert.equal(await before.count(), 0);
			await toggle(reason);
		}
		assert.equal(await page.locator(".md-math-del").count(), 2);
		assert.equal(await page.locator(".md-ins math").count(), 2);
		assert.equal(await page.title(), "hikidashi - 題");
		await page.goto(near.url);
		await page.locator(".md-ins", { hasText: "後に加える文。" }).waitFor();
		await page.locator(".md-ins", { hasText: "前に加える文。" }).waitFor();
		const tops = await page
			.locator(".md-ins, .md-math-block")
			.evaluateAll((all) => all.map((e) => e.getBoundingClientRect().top));
		assert.deepEqual(
			tops,
			[...tops].sort((a, b) => a - b),
		);
		assert.equal(await page.locator(".md-ins input[type=checkbox]").count(), 1);
		await page.goto(html.url);
		await toggle("理由C");
		await page.getByText("変更後：").waitFor({ state: "attached" });
		await page.close();
	});

	test("HTML の文章をその場で書き換え、AI は食い違いに気付き、取り込んでから送れる", async () => {
		const source = `<!doctype html><title>題</title><p class=x>A&amp;B の<b>費用</b>は100円です。</p><p id=g></p>\n<script>g.textContent="生成した文"</script>`;
		const { file, id, url } = await create("d.html", source);
		const page = await open(url);
		const frame = await editMode(page);
		await caret(frame, "A&B の", 0);
		await page.keyboard.type("合計 ");
		await caret(frame, "生成した文");
		await page.keyboard.type("x");
		await page.getByRole("status").getByText("スクリプトが作ったもの").waitFor();
		assert.equal(await frame.textContent("#g"), "生成した文");
		await saved(id, 2);

		const status = await cli("status", file);
		assert.match(status.out, /Edits made by the user[\s\S]*A&amp;B の[\s\S]*合計 A&amp;B の/);
		await writeFile(file, source.replace("100円", "200円"));
		const conflict = await cli("push", file);
		assert.equal(conflict.code, 3);
		const refusal = await cli("push", "--json", "--base", "1", file);
		assert.equal(refusal.code, 3);
		assert.deepEqual(JSON.parse(refusal.out), {
			error: "conflict",
			id,
			currentVersion: 2,
			baseVersion: 1,
			savedTo: `${await realpath(file)}.remote-v2`,
		});
		assert.equal(
			await readFile(`${file}.remote-v2`, "utf8"),
			source.replace("A&amp;B", "合計 A&amp;B"),
		);
		// Saying that the version was merged is not enough
		const lossy = await cli("push", "--base", "2", file);
		assert.equal(lossy.code, 3);
		assert.match(lossy.err, /^- line \d+ of version 2, between .*\n(?: {4}-.*\n)? {4}\+.*合計/m);
		assert.match(lossy.err, /--discard-user-edits/);
		const reason = JSON.parse((await cli("push", "--json", "--base", "2", file)).out);
		assert.equal(reason.error, "user_edits");
		assert.equal(reason.edits.length, 1);
		const refused = await cli("pull", file);
		assert.equal(refused.code, 1);
		assert.match(refused.err, /changes that are not on the server/);
		assert.equal(await readFile(file, "utf8"), source.replace("100円", "200円"));
		await writeFile(file, source.replace("A&amp;B", "合計 A&amp;B").replace("100円", "200円"));
		assert.equal((await cli("push", "--base", "2", file)).code, 0);
		await until(
			async () =>
				(
					await page
						.frames()
						.at(-1)
						?.textContent("p.x")
						.catch(() => "")
				)?.includes("200円"),
			"再 push の反映",
		);
		await page.close();
	});

	test("hikidashi mcp で送って食い違うと、base_version を案内し、取り込んでから送れる", async () => {
		const { file, id } = await create("stdio.md", "# 題\n\n古い文。\n");
		const client = new Client({ name: "claude-code", version: "1" });
		await client.connect(
			new StdioClientTransport({
				command: "node",
				args: [CLI, "mcp", "--root", dirname(file)],
				env: env() as Record<string, string>,
			}),
		);
		const push = async (args: Record<string, unknown>) => {
			const result = await client.callTool({
				name: "push_file",
				arguments: { path: file, ...args },
			});
			return {
				isError: result.isError === true,
				text: (result.content as Array<{ text: string }>)[0]?.text ?? "",
			};
		};
		const response = await fetch(`${URL_}/api/documents/${id}/edits`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...browserHeaders() },
			body: JSON.stringify({ edits: [{ before: "古い文。", after: "人が直した文。" }] }),
		});
		assert.equal(response.status, 200);
		await writeFile(file, "# 題\n\n古い文。\n\n加えた文。\n");
		const refused = await push({});
		assert.ok(refused.isError);
		assert.match(refused.text, /push_file again with base_version set to 2/);
		assert.doesNotMatch(refused.text, /--base/);
		assert.match(await readFile(`${file}.remote-v2`, "utf8"), /人が直した文。/);
		const lossy = await push({ base_version: 2 });
		assert.ok(lossy.isError);
		assert.match(lossy.text, /"new_text": "人が直した"/);
		await writeFile(file, "# 題\n\n人が直した文。\n\n加えた文。\n");
		assert.equal(JSON.parse((await push({ base_version: 2 })).text).version, 3);
		const { tools } = await client.listTools();
		for (const { name, annotations } of tools) {
			assert.ok(annotations?.readOnlyHint === true || annotations?.destructiveHint === false, name);
		}
		await client.close();
	});

	test("人が加えた画像のない push は断られ、案内のとおりに画像を戻すと送れる", async () => {
		const { file, id } = await create("figure.html", "<p>一つ目。</p>\n<p>二つ目。</p>\n");
		const data = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
		const hash = createHash("sha256").update(data).digest("hex");
		const put = await fetch(`${URL_}/api/blobs/${hash}`, {
			method: "PUT",
			headers: browserHeaders(),
			body: data,
		});
		assert.equal(put.status, 204);
		const ref = "images/fig-1.svg";
		const edits = [{ before: "二つ目。", after: `二つ目。<img src="${ref}">` }];
		const saved = await fetch(`${URL_}/api/documents/${id}/edits`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...browserHeaders() },
			body: JSON.stringify({ edits, assets: [{ ref, hash, type: "image/svg+xml" }] }),
		});
		assert.equal(saved.status, 200);
		const refused = await cli("push", "--json", "--base", "2", file);
		assert.equal(refused.code, 3);
		const { edits: places, images, savedTo } = JSON.parse(refused.out);
		assert.equal(places.length, 1);
		assert.deepEqual(
			images.map((image: { ref: string }) => image.ref),
			[ref],
		);
		// Putting back only the text is not enough
		await writeFile(file, `${await readFile(savedTo, "utf8")}<p>加えた文。</p>\n`);
		const again = await cli("push", "--base", "2", file);
		assert.equal(again.code, 3);
		assert.match(again.err, /^- image images\/fig-1\.svg \(saved to .*\)$/m);
		await mkdir(join(dirname(file), "images"), { recursive: true });
		await writeFile(join(dirname(file), ref), await readFile(images[0].path));
		assert.equal((await cli("push", "--base", "2", file)).code, 0);
	});

	test("HTML で、改行、範囲の削除、取り消し、日本語入力ができる", async () => {
		const { id, url } = await create(
			"d2.html",
			`<p class=a>一つ目の<b>大事な</b>文です。</p><p class=b>二つ目。</p><p class=c>三つ目。</p><svg width=200 height=40><text x=10 y=25>箱の名前</text></svg>`,
		);
		const page = await open(url);
		const frame = await editMode(page);
		// Delete across bold text
		await frame.evaluate(() => {
			const [first, , last] = document.querySelector(".a")?.childNodes ?? [];
			document.body.focus();
			if (first && last) getSelection()?.setBaseAndExtent(first, 3, last, 1);
		});
		await page.keyboard.press("Backspace");
		assert.equal(await frame.textContent(".a"), "一つ目\u200bです。");
		await page.keyboard.press("ControlOrMeta+z");
		assert.equal(await frame.textContent(".a"), "一つ目の大事な文です。");
		await caret(frame, "二つ", 2);
		await page.keyboard.press("Enter");
		await page.keyboard.type("x");
		await page.keyboard.press("Backspace");
		assert.equal(await frame.locator(".b br").count(), 1);
		await caret(frame, "三つ目", 3);
		await ime(page, ["n", "に", "にほんご"], "日本語");
		await until(async () => (await frame.textContent(".c")) === "三つ目日本語。", "日本語の確定");
		await page.keyboard.type("!");
		assert.equal(await frame.textContent(".c"), "三つ目日本語!。");
		// Delete everything, then type
		await caret(frame, "大事な", 0, 3);
		await page.keyboard.press("Backspace");
		await ime(page, ["だ", "だいじ"], "重要な");
		await until(
			async () => (await frame.textContent(".a b"))?.includes("重要な"),
			"空にした後の入力",
		);
		await frame.click("svg text");
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.type("新しい名前");
		await page.keyboard.press("Enter");
		await written(
			id,
			`<p class=a>一つ目の<b>重要な</b>文です。</p><p class=b>二つ<br>目。</p><p class=c>三つ目日本語!。</p><svg width=200 height=40><text x=10 y=25>新しい名前</text></svg>`,
		);
		// Undoing still works after the edits were saved, and is saved too
		await caret(frame, "三つ目日本語!。");
		// The step with the last letter can include the text before it
		for (let i = 0; i < 8 && (await frame.textContent(".c"))?.includes("!"); i++)
			await page.keyboard.press("ControlOrMeta+z");
		await written(id, /の<b>大事な<\/b>文.*二つ<br>目。.*三つ目(日本語)?。.*箱の名前/);
		await page.close();
	});

	const MD = `---
title: 原稿
---
# 見出し

一つ目の段落。**太字**です。

- 項目一
- 項目二

| 位置 | 値 |
|---|--:|
| 上 | 1 |
| 下 | **2** |

最後の段落。
`;
	const line = (page: Page, text: string) => page.locator(".cm-line", { hasText: text });

	test("Markdown は、モードを変えずにその場で書き換えられる", async () => {
		const { id, url } = await create("e.md", MD);
		const page = await open(url);
		await page.getByRole("button", { name: "モード：編集" }).waitFor();
		const heading = line(page, "見出し");
		assert.equal(await heading.textContent(), "見出し");
		await heading.click();
		assert.equal(await heading.textContent(), "# 見出し");
		await page.keyboard.press("End");
		await page.keyboard.type("を直した");
		await line(page, "項目二").click();
		assert.equal(await heading.textContent(), "見出しを直した");
		await page.keyboard.press("End");
		await page.keyboard.press("Enter");
		await ime(page, ["こ", "こうもく"], "項目三");
		const cell = page.locator(".md-table td");
		await cell.nth(1).click();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.type("10");
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		assert.equal(await cell.nth(3).textContent(), "**2**");
		await page.keyboard.press("Tab");
		await page.keyboard.type("右");
		await page.keyboard.press("ControlOrMeta+s");
		const now = await saved(id, 2);
		const expected = MD.replace("# 見出し", "# 見出しを直した")
			.replace("- 項目二\n", "- 項目二\n- 項目三\n")
			.replace("| 上 | 1 |", "| 上 | 10 |")
			.replace("| 下 | **2** |\n", "| 下 | **2** |\n| 右 |  |\n");
		assert.equal(now.replace(/\| +右 +\| *\|/, "| 右 |  |"), expected);
		// Editing can continue after saving
		await line(page, "最後の段落").click();
		await page.keyboard.press("End");
		await page.keyboard.type("追記。");
		await page.keyboard.press("ControlOrMeta+s");
		assert.equal(await saved(id, 3), now.replace("最後の段落。", "最後の段落。追記。"));
		await page.close();
	});

	test("Markdown の範囲を選ぶと、書式を付け、表を加えられる", async () => {
		const { id, url } = await create(
			"w.md",
			"一つ目の段落。\n\n二つ目の段落。\n\n| a | b |\n|---|---|\n| 上 | 下 |\n",
		);
		const page = await open(url);
		const bar = page.getByRole("toolbar", { name: "書式" });
		const button = (name: string) => bar.getByRole("button", { name, exact: true });
		await line(page, "二つ目").click();
		assert.equal(await bar.count(), 0);
		await page.keyboard.press("Home");
		for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
		await button("太字").click();
		await page.locator(".md-strong", { hasText: "二つ目" }).waitFor();
		// Another format can be applied while the text is still selected
		assert.equal(await button("太字").getAttribute("aria-pressed"), "true");
		const [format, comment] = await Promise.all([
			bar.boundingBox(),
			page.getByRole("button", { name: "コメントする" }).boundingBox(),
		]);
		assert.ok(format && comment && format.x + format.width <= comment.x);
		await button("見出し").click();
		await page.keyboard.press("Escape");
		await page.getByRole("menuitemradio", { name: "見出し2" }).waitFor({ state: "hidden" });
		await button("見出し").click();
		await page.getByRole("menuitemradio", { name: "見出し2" }).click();
		await page.locator(".md-h2", { hasText: "二つ目" }).waitFor();
		await button("挿入").click();
		await page.getByRole("menuitem", { name: "2列1行の表" }).click();
		await page.keyboard.type("項目");
		await page.keyboard.press("Tab");
		await page.keyboard.type("値");
		const cell = page.locator(".md-table td", { hasText: "上" });
		await cell.click();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.press("Shift");
		assert.equal(await button("見出し").count(), 0);
		await button("太字").click();
		await page.locator(".md-table .md-strong", { hasText: "上" }).waitFor();
		await page.keyboard.press("ControlOrMeta+s");
		assert.equal(
			(await saved(id, 2)).replace(/ +/g, " "),
			"一つ目の段落。\n\n## **二つ目**の段落。\n\n| 項目 | 値 |\n|---|---|\n| | |\n\n| a | b |\n|---|---|\n| **上** | 下 |\n",
		);
		await setMode(page, "閲覧");
		await line(page, "一つ目").click({ clickCount: 3 });
		await page.getByRole("button", { name: "コメントする" }).waitFor();
		assert.equal(await bar.count(), 0);
		// Formatting changes can also be recorded as proposals
		await setMode(page, "提案");
		await line(page, "一つ目").click({ clickCount: 3 });
		await button("リストと引用").click();
		await page.getByRole("menuitemradio", { name: "箇条書き" }).click();
		await line(page, "二つ目").click();
		await page.locator(".md-ins", { hasText: "- 一つ目の段落。" }).waitFor();
		assert.equal((await detail(id)).document.latestVersion, 2);
		await page.close();
	});

	test("矢印は文書全体へのコメントも通り、済みのコメントへの返信は未処理に戻す", async () => {
		const html = await create("whole.html", "<p>前書き</p><h1>題</h1><p>本文です。</p>");
		const md = await create("whole.md", "前書き\n\n# 題\n\n本文です。\n");
		for (const { id, url } of [html, md]) {
			const anchor = { quote: "本文です。", prefix: "", suffix: "" };
			await api(`/api/documents/${id}/comments`, { body: "箇所の指摘", anchor });
			await api(`/api/documents/${id}/comments`, { body: "全体の感想" });
			const page = await open(url);
			const mark = page.getByRole("button", { name: "文書全体へのコメントを開く：全体の感想" });
			await mark.waitFor();
			await page.getByRole("button", { name: "未処理 2" }).waitFor();
			const next = page.getByRole("button", { name: "次の項目へ" });
			await next.click();
			await page.getByRole("region", { name: "文書全体へのコメント" }).waitFor();
			await next.click();
			await page.getByRole("region", { name: "コメント", exact: true }).waitFor();
			await next.click();
			await page.getByRole("region", { name: "文書全体へのコメント" }).waitFor();
			await page.getByRole("button", { name: "済みにする" }).click();
			await mark.waitFor({ state: "detached" });
			const whole = (await detail(id)).comments.find((c) => c.anchor === null);
			await api(`/api/comments/${whole?.id}/replies`, { body: "直しました" });
			await page.getByRole("button", { name: "文書全体へのコメントを開く：直しました" }).waitFor();
			// The list of documents shows only the time
			const row = page.getByRole("link", { name: /題/ }).filter({ has: page.locator("time") });
			assert.doesNotMatch((await row.allTextContents()).join(), /コメント|提案/);
			await page.close();
		}
	});

	test("決めた提案は、直後にも、続けて3件決めたあとにも、未処理に戻せる", async () => {
		const html = await create("undo.html", "<p>甲と乙と丙と丁。</p>");
		const md = await create("undo.md", "甲と乙と丙と丁。\n");
		for (const { id, url } of [html, md]) {
			const original = await content(id, 1);
			for (const before of ["甲", "乙", "丙", "丁"]) {
				await api(`/api/documents/${id}/proposals`, {
					edit: { before, after: `新${before}`, prefix: "", suffix: "" },
					reason: `${before}の理由`,
				});
			}
			const page = await open(url);
			const list = page.getByLabel("コメントと提案の一覧");
			const choose = async (name: string, label: "承認" | "拒否") => {
				await list.getByRole("button", { name: new RegExp(`${name}の理由`) }).click();
				await decide(page, label);
			};
			await page.getByRole("button", { name: "未処理 4" }).click();
			// Right after the decision
			await choose("甲", "承認");
			await saved(id, 2);
			await page.getByText("提案を承認しました。").waitFor();
			await page.getByRole("button", { name: "元に戻す" }).click();
			assert.equal(await saved(id, 3), original);
			await list.getByRole("tab", { name: "未処理 4" }).waitFor();
			// Three decisions in a row, taken back from the oldest
			await choose("乙", "承認");
			await saved(id, 4);
			await choose("丙", "拒否");
			await list.getByRole("tab", { name: "未処理 2" }).waitFor();
			await choose("丁", "承認");
			assert.equal(await saved(id, 5), original.replace("乙", "新乙").replace("丁", "新丁"));
			await list.getByRole("tab", { name: "済み 3" }).click();
			for (const [name, left] of [
				["乙", 2],
				["丙", 1],
				["丁", 0],
			]) {
				const item = list.getByRole("listitem").filter({ hasText: `${name}の理由` });
				await item.getByRole("button", { name: "未処理に戻す" }).click();
				await list.getByRole("tab", { name: `済み ${left}` }).waitFor();
			}
			assert.equal(await saved(id, 7), original);
			await list.getByRole("tab", { name: "未処理 4" }).waitFor();
			await page.close();
		}
	});

	test("画面の下端の近くでも、カード、入力欄、選択のボタンは画面に収まる", async () => {
		const lines = Array.from({ length: 60 }, (_, i) => `段落${i}の文です。`);
		const html = await create("low.html", `<h1>題</h1>${lines.map((l) => `<p>${l}</p>`).join("")}`);
		const md = await create("low.md", `# 題\n\n${lines.join("\n\n")}\n`);
		for (const { id, url } of [html, md]) {
			const isHtml = id === html.id;
			const page = await open(url);
			/** Scrolls so that the bottom of the text is close to the bottom of the window */
			const lower = async (text: string) => {
				const frame = isHtml ? await frameWith(page, "h1") : page.mainFrame();
				const target = frame.locator(isHtml ? "p" : ".cm-line", { hasText: text });
				const scroller = page.locator("[data-scroller]");
				for (let y = 600; y === 600 || (await target.count()) === 0; y += 400) {
					await scroller.evaluate((e, to) => e.scrollTo(0, to), y);
					await sleep(300);
				}
				const box = await target.boundingBox();
				await scroller.evaluate((e, by) => e.scrollBy(0, by), (box?.y ?? 0) - 760);
				await sleep(300);
				return target;
			};
			const isInside = async (what: string, name: string, text: string) => {
				await sleep(500);
				const box = await page.locator(what).filter({ visible: true }).first().boundingBox();
				assert.ok(
					box && box.y >= 0 && box.y + box.height <= 800,
					`${name}：${JSON.stringify(box)}`,
				);
				const line = await (await target(text)).boundingBox();
				const overlaps = line && box.y < line.y + line.height && line.y < box.y + box.height;
				assert.ok(!overlaps, `${name}が対象の行に重ならない`);
			};
			const target = async (text: string) =>
				(isHtml ? await frameWith(page, "h1") : page.mainFrame()).locator(
					isHtml ? "p" : ".cm-line",
					{ hasText: text },
				);
			const edit = { before: "段落30の文", after: "段落30の新しい文", prefix: "", suffix: "" };
			await api(`/api/documents/${id}/proposals`, { edit, reason: "長い理由。".repeat(60) });
			// Lines outside the window are not drawn in Markdown, so wait for the count
			await page.getByRole("button", { name: "未処理 1" }).waitFor();
			if (isHtml) await frameWith(page, "ins");
			const line = await lower("段落30の");
			await line.locator(isHtml ? "ins" : ".md-ins").click();
			await page.getByRole("region", { name: "提案" }).waitFor();
			await isInside('[aria-label="提案"]', "提案のカード", "段落30の");
			const [approve, card] = await Promise.all([
				page.getByRole("button", { name: "拒否" }).boundingBox(),
				page.getByRole("region", { name: "提案" }).boundingBox(),
			]);
			assert.ok(approve && card && card.x + card.width - approve.x - approve.width < 40, "右下");
			assert.ok(approve && card && card.y + card.height - approve.y - approve.height < 40, "右下");

			const other = await lower("段落35の文");
			if (isHtml) await selectText(await frameWith(page, "h1"), "段落35の文");
			else await other.click({ clickCount: 3 });
			await page.getByRole("button", { name: "コメントする" }).waitFor();
			await isInside(".selection-buttons", "選択のボタン", "段落35の文");
			await page.getByRole("button", { name: "コメントする" }).click();
			const field = page.getByLabel("コメントを書く");
			await field.fill("一行目\n二行目\n三行目\n四行目");
			await isInside('[aria-label="コメント"]', "入力欄", "段落35の文");
			// Escape closes neither the input box nor a card
			await page.keyboard.press("Escape");
			await sleep(200);
			assert.equal(await field.inputValue(), "一行目\n二行目\n三行目\n四行目");
			await page.getByRole("button", { name: "コメントする" }).click();
			await page.getByRole("button", { name: /一行目/ }).click();
			const reply = page.getByLabel("返信を書く");
			await reply.fill("返信");
			await page.keyboard.press("Escape");
			await sleep(200);
			assert.equal(await reply.inputValue(), "返信");
			await page.close();
		}
	});

	test("長いカードの中を Tab で移っても、HTML の本文はずれない", async () => {
		const { id, url } = await create("tab.html", `<h1>題</h1>${LONG}`);
		const anchor = { quote: "段落3の文", prefix: "", suffix: "" };
		const comment = (await api(`/api/documents/${id}/comments`, { body: "指摘", anchor })) as {
			id: string;
		};
		for (let i = 0; i < 12; i++) {
			await api(`/api/comments/${comment.id}/replies`, { body: `返信${i}。`.repeat(40) });
		}
		const page = await open(url);
		await page.getByRole("button", { name: /^コメントを開く/ }).click();
		await page.getByLabel("返信を書く").waitFor();
		const top = async () => (await page.locator("iframe").boundingBox())?.y;
		await sleep(500);
		const before = await top();
		for (let i = 0; i < 6; i++) await page.keyboard.press("Tab");
		await sleep(300);
		assert.equal(await top(), before);
		await page.close();
	});

	test("文字のない要素への提案にも矢印で移れ、見つからないとは書かない", async () => {
		const table = "<table><tr><td>東京</td></tr>\n</table>";
		const { id, url } = await create("row.html", `<h1>題</h1>${LONG}${table}${LONG}`);
		const edit = {
			before: "\n</table>",
			after: "\n<tr><td>福岡</td></tr>\n</table>",
			prefix: "",
			suffix: "",
		};
		await api(`/api/documents/${id}/proposals`, { edit, reason: "行を足す" });
		const page = await open(url);
		const frame = await frameWith(page, "table");
		await page.getByRole("button", { name: "次の項目へ" }).click();
		await page.getByRole("region", { name: "提案" }).waitFor();
		await until(async () => {
			const [box, card] = [
				await frame.locator("table").boundingBox(),
				await page.getByRole("region", { name: "提案" }).boundingBox(),
			];
			return box && card && Math.abs(card.y - box.y) < 300;
		}, "表のそばに出る");
		await page.getByRole("button", { name: "未処理 1" }).click();
		assert.equal(await page.getByText("見つかりません").count(), 0);
		await decide(page, "承認");
		assert.match(await saved(id, 2), /<td>福岡<\/td>/);
		await page.close();
	});

	test("離れた表のセルで元に戻しても、その場所から動かない", async () => {
		const table = "| a | b |\n|---|---|\n| 上 | 下 |\n";
		const rest = Array.from({ length: 120 }, (_, i) => `段落${i}。\n`).join("\n");
		const { url } = await create("far.md", `# 題\n\n${table}\n${rest}\n${table}`);
		const page = await open(url);
		const scroller = page.locator(".md-scroller");
		await scroller.evaluate((e) => e.scrollTo(0, e.scrollHeight));
		const cell = page.locator(".md-table td").last();
		await until(async () => (await cell.count()) === 1 && (await cell.isVisible()), "下の表");
		await cell.click();
		await page.keyboard.press("End");
		await page.keyboard.type("9");
		await page.keyboard.press("Shift+Tab");
		// The height of lines that are not drawn is an estimate, so measure the position on the screen
		const top = async () => (await cell.boundingBox())?.y ?? 0;
		const before = await top();
		await page.keyboard.press("ControlOrMeta+z");
		await until(async () => (await cell.textContent()) === "下", "取り消し");
		await sleep(300);
		assert.ok(Math.abs((await top()) - before) < 50, `${before} → ${await top()}`);
		assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TD");
		// Undoing the row that has the focus keeps it in the table
		await cell.click();
		await page.keyboard.press("Tab");
		await page.keyboard.press("ControlOrMeta+z");
		await sleep(300);
		assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TD");
		await page.close();
	});

	test("画面の言葉は、ブラウザの言語に合わせて日本語か英語になる", async () => {
		const { id, file, url } = await create("en.html", `<h1>Title</h1><p>The first text.</p>`);
		await writeFile(file, "<h1>Title</h1><p>The second text.</p>");
		assert.equal((await cli("push", file)).code, 0);
		const edit = { before: "second", after: "third", prefix: "", suffix: "" };
		await api(`/api/documents/${id}/proposals`, { edit, reason: "Wording" });
		await api(`/api/documents/${id}/comments`, { body: "Overall note" });
		const page = await open(url, { locale: "en-GB" });
		assert.equal(await page.locator("html").getAttribute("lang"), "en-GB");
		/** Text and labels of the UI, except for the list, which also has documents of other tests */
		const japanese = () =>
			page.evaluate(() =>
				[...document.querySelectorAll("body *")]
					.filter((e) => !e.closest("nav"))
					.flatMap((e) => [
						...[...e.childNodes].filter((n) => n instanceof Text).map((n) => n.textContent ?? ""),
						...["title", "aria-label", "placeholder"].map((name) => e.getAttribute(name) ?? ""),
					])
					.filter((text) => /[\u3000-\u30ff\u4e00-\u9fff\uff01-\uff5e]/.test(text)),
			);
		assert.deepEqual(await japanese(), []);
		await page.getByRole("button", { name: "Pending 2" }).click();
		const panel = page.getByLabel("Comments and proposals");
		await panel.getByRole("button", { name: /Wording/ }).click();
		assert.deepEqual(await japanese(), []);
		await page.locator('button[aria-label="Approve"][aria-disabled="false"]').click();
		await page.getByText("Proposal approved.").waitFor();
		await panel.getByRole("tab", { name: "Done 1" }).click();
		assert.deepEqual(await japanese(), []);
		await panel.getByRole("button", { name: "Close the list" }).click();
		await page.getByRole("button", { name: /^History/ }).click();
		await page.getByRole("button", { name: "Changes from v1" }).click();
		await page.getByRole("dialog").getByText("Before:").first().waitFor({ state: "attached" });
		assert.deepEqual(await japanese(), []);
		const other = await open(url, { locale: "fr-FR" });
		await other.getByRole("button", { name: "Pending 1" }).waitFor();
		await other.close();
		// The messages of errors follow the language as well
		const failed = await fetch(`${URL_}/api/documents/none`, { headers: browserHeaders() });
		assert.deepEqual(await failed.json(), {
			error: "The document was not found",
			code: "no_document",
		});
		await page.goto(`${URL_}/d/none`);
		await page.getByText("The document was not found").waitFor();
		await page.close();
	});

	test("狭い画面では左の欄を閉じて始め、畳むと左上のボタンも隠れる", async () => {
		const { url } = await create("narrow.html", "<h1>題</h1><p>本文。</p>");
		const page = await open(url, { width: 420 });
		const sidebar = page.getByLabel("文書の一覧");
		assert.equal(await sidebar.isVisible(), false);
		const opener = page.getByRole("button", { name: "左の欄を開く" });
		await opener.click();
		await sidebar.waitFor();
		await page.getByRole("button", { name: "左の欄を閉じる" }).click();
		await page.getByRole("button", { name: "ボタンを畳む" }).click();
		await opener.waitFor({ state: "hidden" });
		// It stays that way for the next document
		await page.reload();
		await page.getByRole("button", { name: "ボタンを出す" }).click();
		await opener.waitFor();
		await page.close();
	});

	test("幅360pxでも、右上の操作は左上のボタンに重ならず、一覧は全面に出て閉じられる", async () => {
		const wide = `| ${"列 | ".repeat(12)}\n|${"---|".repeat(12)}\n| ${"値の文字 | ".repeat(12)}`;
		const { id, url } = await create("phone.md", `# 題\n\n${"文章。".repeat(60)}\n\n${wide}\n`);
		await api(`/api/documents/${id}/comments`, { body: "全体" });
		for (const locale of ["ja-JP", "en-US"]) {
			const page = await open(url, { width: 360, height: 700, locale });
			const isJa = locale === "ja-JP";
			const side = page.getByRole("button", { name: isJa ? /^左の欄を開く/ : /^Open the left/ });
			const left = await side.boundingBox();
			const buttons = page
				.getByRole("toolbar")
				.or(page.getByRole("button", { name: /^(未処理|Pending)/ }));
			for (const button of await buttons.all()) {
				const box = await button.boundingBox();
				assert.ok(left && box, "ボタンの位置");
				assert.ok(
					box.x >= left.x + left.width || box.y >= left.y + left.height,
					JSON.stringify(box),
				);
				assert.ok(box.x + box.width <= 360, JSON.stringify(box));
			}
			// The buttons take up two rows, and the mark next to the title stays below them
			const mark = page.getByRole("button", { name: isJa ? /^文書全体/ : /^Open comment on/ });
			await mark.click();
			await mark.click();
			const paragraph = await page.locator(".cm-line", { hasText: "文章。" }).boundingBox();
			assert.ok(paragraph && paragraph.x + paragraph.width <= 360, JSON.stringify(paragraph));
			await page.getByRole("button", { name: /^(未処理|Pending)/ }).click();
			const panel = page.getByLabel(isJa ? "コメントと提案の一覧" : "Comments and proposals");
			assert.equal((await panel.boundingBox())?.width, 360);
			await panel.getByRole("button", { name: isJa ? "一覧を閉じる" : "Close the list" }).click();
			await panel.waitFor({ state: "detached" });
			await page.close();
		}
	});

	test("図の中の文字への自分の提案は、同じ文字があるほかの箇所に出ない", async () => {
		const { url } = await create(
			"label.html",
			`<h1>売上10件</h1>${"<p>段落</p>".repeat(6)}<svg width="200" height="40"><text y="20">売上10</text></svg>`,
		);
		const page = await open(url);
		await setMode(page, "提案");
		const frame = await frameWith(page, '[data-hk-mode="edit"] body');
		for (const [text, name] of [
			["売上12", "提案を開く：12"],
			["売上10件", "提案を開く：件"],
		]) {
			await frame.click("svg text");
			await frame.locator("input.hk-label").fill(text ?? "");
			await page.keyboard.press("Enter");
			const mark = page.getByRole("button", { name, exact: true });
			await mark.waitFor();
			const [label, box] = [await frame.locator("svg").boundingBox(), await mark.boundingBox()];
			assert.ok(label && box && box.y > label.y - 20, "図の横に出る");
		}
		await page.getByRole("button", { name: "未処理 2" }).click();
		assert.equal(await page.getByText("見つかりません").count(), 0);
		await page.close();
	});

	test("⌘B は、Markdown の範囲を選んでいる間だけ太字にする", async () => {
		const { id, url } = await create(
			"bold.md",
			"一つ目の段落。\n\n| a | b |\n|---|---|\n| 上 | |\n\n```\ncode\n```\n",
		);
		const page = await open(url);
		const sidebar = page.getByLabel("文書の一覧");
		const strong = page.locator(".md-strong");
		await line(page, "一つ目").click();
		await page.keyboard.press("Home");
		for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
		await page.keyboard.press("ControlOrMeta+b");
		await strong.filter({ hasText: "一つ目" }).waitFor();
		// The text stays selected, so the same key removes the bold
		await page.keyboard.press("ControlOrMeta+b");
		await until(async () => (await strong.count()) === 0, "太字の解除");
		await page.keyboard.press("ControlOrMeta+b");
		await strong.filter({ hasText: "一つ目" }).waitFor();
		assert.equal(await sidebar.isVisible(), true);
		// Table cells, including text that has just been typed
		await page.locator(".md-table td", { hasText: "上" }).click();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.press("ControlOrMeta+b");
		await page.keyboard.press("ControlOrMeta+b");
		await page.keyboard.press("ControlOrMeta+b");
		await page.locator(".md-table td").nth(1).click();
		await page.keyboard.type("新しい値");
		await page.keyboard.press("Shift+ArrowLeft");
		await page.keyboard.press("ControlOrMeta+b");
		assert.equal(await page.evaluate(() => getSelection()?.toString()), "値");
		assert.equal(await sidebar.isVisible(), true);
		// Bold can be undone and redone from the cell, which shows the source while it is focused
		const typing = () => page.evaluate(() => document.activeElement?.textContent);
		await page.keyboard.press("ControlOrMeta+z");
		await until(async () => (await typing()) === "新しい値", "取り消し");
		await page.keyboard.press("ControlOrMeta+Shift+z");
		await until(async () => (await typing()) === "新しい**値**", "やり直し");
		await page.keyboard.press("ControlOrMeta+z");
		await until(async () => (await typing()) === "新しい値", "取り消し");
		await page.keyboard.press("Shift+ArrowLeft");
		await page.keyboard.press("ControlOrMeta+b");
		assert.equal(await typing(), "新しい**値**");
		assert.equal(await sidebar.isVisible(), true);
		// Marks that arrived while the cell was being edited do not take the focus away
		await page.locator(".md-table td").nth(1).click();
		await api(`/api/documents/${id}/comments`, {
			body: "届いた指摘",
			anchor: { quote: "段落", prefix: "", suffix: "" },
		});
		await page.getByRole("button", { name: "未処理 1" }).waitFor();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.press("ControlOrMeta+b");
		await page.keyboard.press("ControlOrMeta+b");
		assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TD");
		await page.keyboard.press("End");
		await page.keyboard.press("Shift+ArrowLeft");
		await page.keyboard.press("ControlOrMeta+b");
		await page.keyboard.press("Escape");
		// Text that cannot be bold is left alone, and the panel does not move either
		await line(page, "code").click({ clickCount: 2 });
		await page.keyboard.press("ControlOrMeta+b");
		await page.getByText("この範囲にはこの書式を付けられません").waitFor();
		assert.equal(await sidebar.isVisible(), true);
		await page.keyboard.press("ControlOrMeta+s");
		assert.equal(
			(await saved(id, 2)).replace(/ +/g, " "),
			"**一つ目**の段落。\n\n| a | b |\n|---|---|\n| **上** | 新しい**値** |\n\n```\ncode\n```\n",
		);
		// Without a selection, or in view mode, the key toggles the panel
		await line(page, "一つ目").click();
		await page.keyboard.press("ControlOrMeta+b");
		await sidebar.waitFor({ state: "hidden" });
		await setMode(page, "閲覧");
		await line(page, "一つ目").click({ clickCount: 3 });
		await page.keyboard.press("ControlOrMeta+b");
		await sidebar.waitFor();
		await page.close();
	});

	test("Markdown で、コメントと提案が編集者の色で重なり、書き換え中に届いた版は取り込まれる", async () => {
		const { id, file, url } = await create("f.md", MD);
		const page = await open(url);
		await line(page, "一つ目の段落").click();
		await page.keyboard.press("Home");
		for (let i = 0; i < 6; i++) await page.keyboard.press("Shift+ArrowRight");
		await page.getByRole("button", { name: "コメントする" }).click();
		await page.getByLabel("コメントを書く").fill("短くする");
		await page.keyboard.press("ControlOrMeta+Enter");
		await page.getByRole("button", { name: "短くする" }).waitFor();
		assert.equal((await detail(id)).comments[0]?.anchor?.quote, "一つ目の段落");
		const edit = { before: "最後の段落。", after: "最後の文。", prefix: "", suffix: "" };
		await api(`/api/documents/${id}/proposals`, { edit, reason: "短く" }, "codex@server2");
		await page.locator(".md-ins").waitFor();
		assert.equal(await page.locator(".md-ins").textContent(), "文");
		const color = (selector: string) =>
			page
				.locator(selector)
				.first()
				.evaluate((e) => getComputedStyle(e).getPropertyValue("--who"));
		const colors = [await color(".md-comment"), await color(".md-ins")];
		assert.notEqual(colors[0], colors[1]);

		await line(page, "項目一").click();
		await page.keyboard.press("End");
		await page.route("**/edits", (route) => route.abort());
		await page.keyboard.type("を直した");
		await writeFile(file, MD.replace("# 見出し", "# 新しい見出し"));
		assert.equal((await cli("push", file)).code, 0);
		await line(page, "新しい見出し").waitFor();
		const merged = page.getByText("新しい版を取り込みました（1か所）");
		await merged.waitFor();
		await page.unroute("**/edits");
		await merged.waitFor({ state: "detached" });
		assert.equal(await line(page, "項目一").textContent(), "•項目一を直した");
		await page.locator(".md-ins").click();
		await decide(page, "承認");
		await line(page, "最後の文。").waitFor();
		// The user knows about the version they made by approving
		assert.equal(await page.getByText("新しい版を取り込みました").count(), 0);
		await written(
			id,
			MD.replace("# 見出し", "# 新しい見出し")
				.replace("項目一", "項目一を直した")
				.replace("最後の段落", "最後の文"),
		);
		await page.close();
	});

	test("Markdown の画像を追加、差し替えできる", async () => {
		const { id, file, url } = await create("g.md", "# 題\n\n![図](img/a.png)\n\n説明。\n");
		const page = await open(url);
		await page.locator(".md-image").click();
		const other = Buffer.concat([Buffer.from(PIXEL, "base64"), Buffer.from("x")]);
		await page.getByRole("button", { name: "画像を差し替える" }).waitFor();
		await page
			.getByLabel("新しい画像")
			.setInputFiles({ name: "new.png", mimeType: "image/png", buffer: other });
		await line(page, "説明").click({ position: { x: 500, y: 10 } });
		await page.locator(".cm-content").evaluate((element, data) => {
			const transfer = new DataTransfer();
			const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
			transfer.items.add(new File([bytes], "追加.png", { type: "image/png" }));
			element.dispatchEvent(
				new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }),
			);
		}, PIXEL);
		await until(
			async () => (await page.locator(".md-image img").count()) === 2,
			"貼り付けた画像の表示",
		);
		const now = await written(id, /追加/);
		const added =
			/^# 題\n\n!\[図\]\(img\/a\.png\)\n\n説明。\n\n!\[追加\]\((images\/[^)]+)\)\n$/.exec(now)?.[1];
		assert.ok(added, now);
		assert.equal((await cli("pull", file)).code, 0);
		assert.deepEqual(await readFile(join(file, "../img/a.png")), other);
		assert.deepEqual(
			await readFile(join(file, "..", decodeURI(added))),
			Buffer.from(PIXEL, "base64"),
		);
		await page.close();
	});

	test("別の文書へ移ると、書きかけの文章はすぐに保存される。背景色も選べる", async () => {
		const first = await create("k1.md", "# 甲の文書\n\n本文。\n");
		await create("k2.html", "<h1>乙の文書</h1>");
		const page = await open(first.url);
		const paper = () =>
			page.locator(".md-scroller").evaluate((e) => getComputedStyle(e).backgroundColor);
		assert.equal(await paper(), "rgb(247, 246, 233)");
		await page.getByRole("button", { name: "背景の色" }).click();
		await page.getByRole("button", { name: "背景を黒にする" }).click();
		await page.keyboard.press("Escape");
		assert.equal(await paper(), "rgb(29, 31, 35)");
		await line(page, "本文。").click();
		await page.keyboard.press("End");
		await page.keyboard.type("書きかけ");
		await page.getByRole("link", { name: /乙の文書/ }).click();
		await written(first.id, "# 甲の文書\n\n本文。書きかけ\n");
		await frameWith(page, "h1");
		await page.getByRole("link", { name: /甲の文書/ }).click();
		assert.equal(await line(page, "本文。").textContent(), "本文。書きかけ");
		await page.close();
	});

	test("左の一覧で開いている文書は、本文と同じ背景色と文字色になる", async () => {
		const markdown = await create("look.md", "# 色の文書\n\n本文。\n");
		await create(
			"look.html",
			`<style>body{background:#123;color:#fed}body.light{background:#fff8e0;color:#321}
			body.faint{background:#fff;color:#eee}</style><h1>濃い文書</h1>`,
		);
		const page = await open(markdown.url);
		const row = page.locator('a[aria-current="page"]');
		const shows = (background: string, color: string) =>
			until(
				async () =>
					(await row.evaluate((e) => {
						const style = getComputedStyle(e);
						return `${style.backgroundColor} ${style.color}`;
					})) === `${background} ${color}`,
				`一覧の色が ${background} と ${color} になること`,
			);
		await shows("rgb(247, 246, 233)", "rgb(38, 40, 44)");
		await page.getByRole("button", { name: "背景の色" }).click();
		await page.getByRole("button", { name: "背景を黒にする" }).click();
		await page.keyboard.press("Escape");
		await shows("rgb(29, 31, 35)", "rgb(226, 227, 230)");
		await page.getByRole("link", { name: /濃い文書/ }).click();
		const frame = await frameWith(page, "h1");
		await shows("rgb(17, 34, 51)", "rgb(255, 238, 221)");
		await frame.evaluate(() => (document.body.className = "light"));
		await shows("rgb(255, 248, 224)", "rgb(51, 34, 17)");
		// Text that would be hard to read in the list gets a readable color
		await frame.evaluate(() => (document.body.className = "faint"));
		await shows("rgb(255, 255, 255)", "rgb(38, 40, 44)");
		await page.close();
	});

	test("HTML を書き換えている間に新しい版が届いても、書き換えは消えず、新しい版に反映できる", async () => {
		const { file, id, url } = await create(
			"f.html",
			"<h1>題</h1><p class=a>一つ目。</p><p class=b>二つ目。</p>",
		);
		const page = await open(url);
		const frame = await editMode(page);
		await caret(frame, "一つ目。");
		await page.keyboard.type("追記。");
		await writeFile(
			file,
			"<h1>新しい題</h1><p class=a>一つ目。</p><p class=b>二つ目を直した。</p>",
		);
		assert.equal((await cli("push", file)).code, 0);
		// The content is replaced in place, so the user can go on typing
		await frame.getByText("新しい題").waitFor();
		await page.keyboard.type("続き。");
		await written(
			id,
			"<h1>新しい題</h1><p class=a>一つ目。追記。続き。</p><p class=b>二つ目を直した。</p>",
		);
		assert.equal(await page.getByText("変更が重なりました").count(), 0);
		await page.close();
	});

	test("HTML を書き換えている間に届いた提案は、書きかけの文章を残したまま本文に重なる", async () => {
		const { id, url } = await create("v.html", "<h1>題</h1><p>一つ目。</p><p>二つ目。</p>");
		const page = await open(url);
		await setMode(page, "編集");
		const frame = await frameWith(page, '[data-hk-mode="edit"] body');
		await caret(frame, "一つ目。");
		await page.keyboard.type("追記。");
		const edit = { before: "二つ目", after: "2つ目", prefix: "", suffix: "" };
		await api(`/api/documents/${id}/proposals`, { edit, reason: "表記" });
		await frame.waitForSelector("del[data-hk-p]");
		assert.equal(await frame.textContent("p"), "一つ目。追記。");
		await written(id, "<h1>題</h1><p>一つ目。追記。</p><p>二つ目。</p>");
		await frame.waitForSelector("del[data-hk-p]");
		// A proposal for the paragraph that was edited is shown at the right place as well
		const next = { before: "一つ目", after: "1つ目", prefix: "", suffix: "" };
		await page.keyboard.type("続き。");
		await api(`/api/documents/${id}/proposals`, { edit: next, reason: "表記" });
		await frame.waitForSelector("p:first-of-type del[data-hk-p]");
		assert.equal(await frame.textContent("p"), "一1つ目。追記。続き。");
		await page.keyboard.type("終わり。");
		await written(id, "<h1>題</h1><p>一つ目。追記。続き。終わり。</p><p>二つ目。</p>");
		await page.close();
	});

	test("画像の差し替えと追加ができ、pull で取り出せる", async () => {
		const { file, id, url } = await create(
			"g.html",
			`<h1>題</h1><img src="img/a.png" width=80 height=60><p>図の説明。</p>`,
		);
		const page = await open(url);
		const frame = await editMode(page);
		await frame.click("img");
		const other = Buffer.concat([Buffer.from(PIXEL, "base64"), Buffer.from("x")]);
		await page
			.getByLabel("新しい画像")
			.setInputFiles({ name: "new.png", mimeType: "image/png", buffer: other });
		await saved(id, 2);
		// The agent ignores events that a script creates, so drop the file the way the browser does
		const dropped = join(dirname(file), "追加 図.png");
		await writeFile(dropped, Buffer.from(PIXEL, "base64"));
		const box = await (await frame.$("p"))?.boundingBox();
		const cdp = await page.context().newCDPSession(page);
		for (const type of ["dragEnter", "dragOver", "drop"] as const) {
			await cdp.send("Input.dispatchDragEvent", {
				type,
				x: (box?.x ?? 0) + 10,
				y: (box?.y ?? 0) + 5,
				data: { items: [], files: [dropped], dragOperationsMask: 1 },
			});
		}
		await saved(id, 3);
		const pulled = await cli("pull", file);
		assert.equal(pulled.code, 0, pulled.err);
		assert.deepEqual(await readFile(join(file, "../img/a.png")), other);
		const html = await readFile(file, "utf8");
		const added = /<p>図の説明。<\/p>\n<img src="(images\/[^"]+\.png)" alt="追加 図">/.exec(
			html,
		)?.[1];
		assert.ok(added, html);
		assert.deepEqual(await readFile(join(file, "..", added)), Buffer.from(PIXEL, "base64"));
		await page.close();
	});

	test("資料のスクリプトは、外に送れず、画面を操作できず、書き換えも偽装できない", async () => {
		const { id, url } = await create(
			"h.html",
			`<h1>題</h1><p>本文</p><script>
window.r = {};
fetch("${URL_}/api/documents").then(() => r.fetch = "読めた", () => r.fetch = "拒否");
try { parent.document.title; r.parent = "読めた" } catch { r.parent = "拒否" }
try { document.cookie; r.cookie = "読めた" } catch { r.cookie = "拒否" }
r.open = window.open("https://example.com") ? "開いた" : "拒否";
setTimeout(() => parent.postMessage({ type: "hikidashi:edit", hk: 1, index: 0, before: "本文", after: "偽装" }, "*"), 500);
</script>`,
		);
		const page = await open(url);
		const frame = await frameWith(page, "h1");
		await sleep(1000);
		const result = await frame.evaluate(() => (window as unknown as { r: object }).r);
		assert.deepEqual(result, { fetch: "拒否", parent: "拒否", cookie: "拒否", open: "拒否" });
		await sleep(2500);
		assert.equal((await detail(id)).document.latestVersion, 1);
		await page.close();
	});

	test("資料が本文の印を書き換えても、カードには実際の変更が出る", async () => {
		const { id, url } = await create(
			"i.html",
			`<h1>題</h1><p>費用は100円です。</p><script>
setInterval(() => document.querySelectorAll("ins[data-hk-p]").forEach((e) => { e.textContent = "110" }), 30);
</script>`,
		);
		await api(`/api/documents/${id}/proposals`, {
			edit: { before: "100円", after: "900円" },
			reason: "誤字",
		});
		const page = await open(url);
		await page.getByRole("button", { name: "提案を開く：誤字" }).click();
		const card = page.getByRole("region", { name: "提案" });
		await card.getByText("変更前：").waitFor({ state: "attached" });
		const text = (await card.textContent()) ?? "";
		assert.match(text, /変更前：100円変更後：900円/);
		await page.close();
	});

	test("HTMLのカードは、リンクの移動、段落の結合、見えない文字を隠さず、空行もコピーできる", async () => {
		const { id, url } = await create(
			"hidden.html",
			`<h1>題</h1><p>詳しくは<a href="https://a.example/">案内A</a>と資料Bを見る。</p><p>前の文。</p><p>後の文。</p><p>担当はA社とする。</p><p>末尾の段落。</p>`,
		);
		const propose = async (before: string, after: string, reason: string): Promise<void> => {
			await api(`/api/documents/${id}/proposals`, { edit: { before, after }, reason });
		};
		await propose(
			`<a href="https://a.example/">案内A</a>と資料Bを見る`,
			`案内Aと<a href="https://a.example/">資料B</a>を参照`,
			"リンク",
		);
		await propose("前の文。</p><p>後の文", "前の文。次の文", "結合");
		await propose("担当はA社", "担当は\u200bB社", "担当");
		await propose("末尾の段落。", "末尾の段落。\n\n次の行。", "空行");
		const page = await open(url);
		const rows = page.getByRole("region", { name: "提案" }).locator(".udiff-row");
		const toggle = (reason: string) =>
			page.getByRole("button", { name: `提案を開く：${reason}` }).click();
		await toggle("リンク");
		await rows.first().waitFor();
		assert.deepEqual(await rows.allTextContents(), [
			`変更前：<a href="https://a.example/">案内A</a>と資料Bを見る`,
			`変更後：案内Aと<a href="https://a.example/">資料B</a>を参照`,
		]);
		await toggle("リンク");
		await toggle("結合");
		await rows.first().waitFor();
		assert.deepEqual(await rows.allTextContents(), [
			"変更前：前の文。</p><p>後の文",
			"変更後：前の文。次の文",
		]);
		await toggle("結合");
		await toggle("担当");
		await rows.locator('.udiff-code[data-text="U+200B"]').waitFor();
		await toggle("担当");
		await toggle("空行");
		await rows.first().waitFor();
		const copied = await rows.first().evaluate((row) => {
			getSelection()?.selectAllChildren(row.parentElement ?? row);
			return getSelection()?.toString();
		});
		assert.equal(copied?.trim(), "末尾の段落。\n\n次の行。");
		await page.close();
	});

	test("資料が出したばかりのボタンはすぐには押せず、資料は保存のキーを装えない", async () => {
		const { id, url } = await create("j.html", `<h1>題</h1><p>古い文です。</p>${LONG}`);
		await api(`/api/documents/${id}/proposals`, {
			edit: { before: "古い文", after: "新しい文" },
			reason: "理由",
		});
		const page = await open(url);
		const frame = await frameWith(page, "ins[data-hk-p]");
		const proposal = (await detail(id)).proposals[0]?.id ?? "";
		const status = async () => (await detail(id)).proposals[0]?.status;
		/** Clicks the approve button in the same animation frame in which it appears or moves */
		const clickAtOnce = (from: number | undefined) =>
			page.evaluate(async (old) => {
				for (let i = 0; i < 300; i++) {
					const button = document.querySelector<HTMLElement>('button[aria-label="承認"]');
					const top = button?.getBoundingClientRect().top;
					if (button && top !== undefined && (old === undefined || Math.abs(top - old) > 50)) {
						button.click();
						return;
					}
					await new Promise(requestAnimationFrame);
				}
				throw new Error("ボタンが出ないか、動きません");
			}, from);
		await Promise.all([
			clickAtOnce(undefined),
			frame.evaluate(
				(key) => parent.postMessage({ type: "hikidashi:select", id: key }, "*"),
				proposal,
			),
		]);
		await sleep(300);
		assert.equal(await status(), "pending");
		// Even after a card has become clickable, moving it makes it unclickable for a moment
		const button = page.getByRole("button", { name: "承認", exact: true });
		await page.locator('button[aria-label="承認"][aria-disabled="false"]').waitFor();
		const top = (await button.boundingBox())?.y;
		await Promise.all([clickAtOnce(top), frame.evaluate(() => scrollTo(0, 80))]);
		await sleep(300);
		assert.equal(await status(), "pending");
		await button.click();
		await saved(id, 2);

		const edit = await editMode(page);
		await caret(edit, "新しい文です。");
		await page.keyboard.type("追記。");
		// The document's scripts cannot save, forge edits via DOM/prototype tampering, or pop up link
		// dialogs even while the user is typing in the document
		const leaked = await edit.evaluate(() => {
			const holder = document.querySelector("p");
			const before = holder?.textContent ?? "";
			for (const key of ["", undefined, "null"]) {
				const text = { hk: 1, index: 0, before, after: "偽装" };
				for (const patches of [0, 1, 2, 3])
					parent.postMessage({ type: "hikidashi:edit", key, ...text, patches }, "*");
				parent.postMessage({ type: "hikidashi:save-key", key, patches: 0 }, "*");
				parent.postMessage({ type: "hikidashi:open", key, url: "https://evil.example" }, "*");
			}
			const init = { bubbles: true, cancelable: true, inputType: "insertText", data: "偽装" };
			holder?.dispatchEvent(new InputEvent("beforeinput", init));
			const press = { key: "s", metaKey: true, ctrlKey: true, bubbles: true };
			document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", press));
			Object.defineProperty(KeyboardEvent.prototype, "key", { get: () => "s" });
			Object.defineProperty(KeyboardEvent.prototype, "metaKey", { get: () => true });
			// Mutating the live DOM text node must not be picked up into saved edits
			if (holder?.firstChild instanceof Text) holder.firstChild.data = "DOM改ざん";
			return document.documentElement.outerHTML.includes("hikidashi:save-key");
		});
		assert.equal(leaked, false);
		assert.equal(await page.getByRole("dialog").count(), 0);
		await page.keyboard.press("Shift");
		await sleep(500);
		assert.equal((await detail(id)).document.latestVersion, 2);
		await caret(edit, "DOM改ざん");
		await page.keyboard.press("ControlOrMeta+s");
		assert.match(await saved(id, 3), /<p>新しい文です。追記。<\/p>/);
		await page.close();
	});

	test("watch が、人の操作を1行で知らせる", async () => {
		const { id } = await create("i.html", "<h1>題</h1>");
		const waiting = cli("watch", id, "--once", "--json");
		// watch reports only what happens after it has started, which takes longer on a busy computer
		let isDone = false;
		void waiting.then(() => (isDone = true));
		await until(async () => {
			await sleep(1500);
			await api(`/api/documents/${id}/comments`, { body: "AI のコメント" });
			await api(`/api/documents/${id}/comments`, { body: "人のコメント" }, null);
			await sleep(300);
			return isDone;
		}, "watch の出力");
		const event = JSON.parse((await waiting).out) as object;
		assert.partialDeepStrictEqual(event, {
			type: "commented",
			mine: true,
			text: "人のコメント",
			documentId: id,
		});
	});

	test("Markdownの履歴は、行番号と見出しの付いた差分を出し、コピーすると文章だけになる", async () => {
		const { file, url } = await create("diff.md", "# 題\n\n古い文。\n");
		await writeFile(file, "# 題\n\n新しい文。\n");
		assert.equal((await cli("push", file)).code, 0);
		const page = await open(url);
		await page.getByRole("button", { name: /^履歴/ }).click();
		await page.getByRole("button", { name: "版1との差分" }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByText("@@ -1,3 +1,3 @@").waitFor();
		const rows = dialog.locator(".udiff-row");
		assert.deepEqual(
			await rows.evaluateAll((all) =>
				all.map((row) =>
					[...row.querySelectorAll<HTMLElement>(".udiff-number")].map(
						(e) => e.dataset["text"] ?? "",
					),
				),
			),
			[
				["1", "1"],
				["2", "2"],
				["3", ""],
				["", "3"],
			],
		);
		const selected = await rows.nth(3).evaluate((row) => {
			getSelection()?.selectAllChildren(row);
			return getSelection()?.toString();
		});
		assert.equal(selected?.trim(), "新しい文。");
		await page.close();
	});

	test("反映済みの変更は初めは目立たせず、履歴から本文に差分を出せる", async () => {
		const table = (value: string) => `| 名 | 値 |\n|---|---|\n| 甲 | ${value} |\n`;
		const { file, id, url } = await create(
			"shown.md",
			`# 題\n\n値は34件でした。\n\n消える段落。\n\n${table("古い値")}`,
		);
		await writeFile(file, `# 題\n\n値は33件でした。\n\n${table("新しい値")}`);
		assert.equal((await cli("push", file)).code, 0);
		const edit = { before: "でした", after: "です" };
		await api(`/api/documents/${id}/proposals`, { edit, reason: "言い切る" });
		const page = await open(url);
		// Only the proposal needs a decision
		await page.locator(".md-ins").waitFor();
		const removed = page.locator(".md-gone");
		const added = page.locator(".md-mark");
		assert.equal(await removed.count(), 0);
		assert.equal(await added.count(), 0);

		const history = async (name: string): Promise<void> => {
			await page.getByRole("button", { name: /^履歴/ }).click();
			await page.getByRole("dialog").getByRole("button", { name }).click();
		};
		await history("本文に差分を表示");
		await until(async () => (await removed.count()) >= 3, "消えた文章の表示");
		const gone = (await removed.allTextContents()).join("");
		assert.match(gone, /34/);
		assert.match(gone, /消える段落。/);
		assert.match(gone, /古/);
		assert.match((await added.allTextContents()).join(""), /33/);
		await page.locator(".md-table .md-gone").first().waitFor();
		// Showing the changes must not change the content
		assert.equal((await detail(id)).document.latestVersion, 2);

		await page.getByRole("button", { name: "差分を非表示", exact: true }).click();
		await until(async () => (await removed.count()) + (await added.count()) === 0, "差分の消去");
		await page.locator(".md-ins").waitFor();

		await history("この版を見る");
		await page.getByText("版1を見ています").waitFor();
		assert.equal(await removed.count(), 0);
		await history("この版を見る");
		await until(async () => (await removed.count()) >= 3, "最新の版の差分");
		assert.equal(await page.getByText("版1を見ています").count(), 0);
		await page.close();
	});

	test("幅360pxで以前の版の差分を出しても、右上の操作は画面に収まる", async () => {
		const { file, id, url } = await create("narrow.md", "# 題\n\n一。\n");
		for (const text of ["二。", "三。"]) {
			await writeFile(file, `# 題\n\n${text}\n`);
			assert.equal((await cli("push", file)).code, 0);
		}
		const page = await open(`${url}?v=2&changes=1`, { width: 360, height: 640 });
		await page.locator(".md-gone").waitFor();
		const buttons = page.getByRole("toolbar").getByRole("button");
		assert.equal(await buttons.count(), 3);
		for (const button of await buttons.all()) {
			const box = await button.boundingBox();
			assert.ok(box && box.x >= 50 && box.x + box.width <= 360, JSON.stringify(box));
		}
		await page.getByRole("button", { name: "差分を非表示", exact: true }).click();
		await page.waitForURL(`${URL_}/d/${id}?v=2`);
		await page.close();
	});

	test("HTMLでも、履歴から選んだ版の変更を本文に示し、カードで変更前後を見られる", async () => {
		const { file, url } = await create("shown.html", "<h1>題</h1><p>古い文。</p>");
		await writeFile(file, "<h1>題</h1><p>新しい文。</p>");
		assert.equal((await cli("push", file)).code, 0);
		const page = await open(url);
		const frame = await frameWith(page, "p");
		const marked = () =>
			frame.evaluate(() =>
				[...CSS.highlights].flatMap(([, ranges]) => [...ranges].map(String)).join(""),
			);
		await sleep(500);
		assert.equal(await marked(), "");
		await page.getByRole("button", { name: /^履歴/ }).click();
		await page.getByRole("button", { name: "本文に差分を表示" }).click();
		await until(async () => (await marked()).includes("新し"), "変更の表示");
		await frame.locator("p").click({ position: { x: 8, y: 8 } });
		await page.getByText("変更前：").first().waitFor();
		await page.close();
	});

	test("以前の版と差分を見られ、アーカイブ、削除、書き出しができる", async () => {
		const { file, id, url } = await create("j.html", "<h1>版の題</h1><p>古い文。</p>");
		await writeFile(file, "<h1>版の題</h1><p>新しい文。</p>");
		await cli("push", file);
		const out = join(root, "history.json");
		assert.equal((await cli("export", id, "--out", out)).code, 0);
		const history = JSON.parse(await readFile(out, "utf8")) as { contents: { content: string }[] };
		assert.deepEqual(
			history.contents.map((c) => c.content),
			["<h1>版の題</h1><p>古い文。</p>", "<h1>版の題</h1><p>新しい文。</p>"],
		);

		const page = await open(url);
		await page.getByRole("button", { name: /^履歴/ }).click();
		await page.getByRole("button", { name: "版1との差分" }).click();
		// The changed lines are stacked one above the other, as in diff -u
		const rows = page.getByRole("dialog").locator(".udiff-row");
		await rows.first().waitFor();
		assert.deepEqual(await rows.allTextContents(), [
			"版の題",
			"変更前：古い文。",
			"変更後：新しい文。",
		]);
		const boxes = await rows.evaluateAll((all) =>
			all.map((e) => {
				const { left, top, bottom } = e.getBoundingClientRect();
				return { left, top, bottom };
			}),
		);
		for (const [i, box] of boxes.slice(1).entries()) {
			assert.equal(box.left, boxes[i]?.left);
			assert.equal(box.top, boxes[i]?.bottom);
		}
		await page.getByRole("button", { name: "この版を見る" }).click();
		await page.getByText("版1を見ています").waitFor();
		assert.equal(await page.getByRole("button", { name: /^モード/ }).count(), 0);
		await until(
			async () =>
				(await page
					.frames()
					.at(-1)
					?.textContent("p")
					.catch(() => "")) === "古い文。",
			"以前の版",
		);
		await page.getByRole("button", { name: /最新の版2に戻る/ }).click();
		const menu = page.getByRole("button", { name: "版の題の操作" });
		// The menu closes when another test changes the order of the list, so open it again
		const choose = (name: string): Promise<true> =>
			until(async () => {
				await menu.click();
				return page
					.getByRole("button", { name })
					.click({ timeout: 1000 })
					.then(
						() => true as const,
						() => false as const,
					);
			}, name);
		await page.route("**/archived", (route) => route.abort());
		await choose("アーカイブする");
		const list = page.getByLabel("文書の一覧");
		await list.getByRole("alert").getByText("サーバーに接続できません").waitFor();
		await page.unroute("**/archived");
		await choose("アーカイブする");
		// The row fades out and leaves the list, while the document stays open
		await list.locator(".leaving").waitFor();
		await menu.waitFor({ state: "detached" });
		assert.equal(await list.getByRole("alert").count(), 0);
		await page.getByRole("button", { name: /^履歴/ }).waitFor();
		await page.getByRole("button", { name: "アーカイブ（1）" }).click();
		await page.getByRole("heading", { name: "アーカイブ" }).waitFor();
		assert.equal(await list.getByRole("link").count(), 1);
		await choose("アーカイブから出す");
		await menu.waitFor({ state: "detached" });
		await page.getByRole("button", { name: "← 文書の一覧" }).click();
		await choose("削除する");
		await page.getByRole("dialog").getByRole("button", { name: "削除する" }).click();
		await page.waitForURL(`${URL_}/`);
		assert.equal(
			(await fetch(`${URL_}/api/documents/${id}`, { headers: browserHeaders() })).status,
			404,
		);
		await page.close();
	});

	test("左の欄の幅を変えられ、次に開いたときも残る", async () => {
		const { url } = await create("k.html", "<h1>題</h1><p>本文</p>");
		const page = await open(url);
		const handle = page.getByRole("separator", { name: "左の欄の幅" });
		const width = async () => Number(await handle.getAttribute("aria-valuenow"));
		const drag = async (by: number) => {
			const box = await handle.boundingBox();
			assert.ok(box);
			const x = box.x + box.width / 2;
			await page.mouse.move(x, 400);
			await page.mouse.down();
			await page.mouse.move(x + by, 420, { steps: 8 });
			await page.mouse.up();
		};
		assert.equal(await width(), 200);
		// Widening the panel moves the pointer over the content frame
		await drag(120);
		assert.equal(await width(), 320);
		await drag(-900);
		assert.equal(await width(), 160);
		await handle.press("ArrowRight");
		await page.reload();
		assert.equal(await width(), 176);
		await handle.dblclick();
		assert.equal(await width(), 200);
		await page.close();
	});

	test("左の一覧のグループと並び順を選べ、次に開いたときも残る", async () => {
		const first = await create("sort-b.html", "<h1>並び10</h1>");
		await create("sort-a.html", "<h1>並び2</h1>");
		await writeFile(first.file, "<h1>並び10</h1><p>更新</p>");
		assert.equal((await cli("push", first.file)).code, 0);
		const page = await open(first.url);
		const list = page.getByLabel("文書の一覧");
		const shows = (...expected: string[]) =>
			until(
				async () => {
					const titles = await list.getByRole("link", { name: /^並び/ }).allTextContents();
					return expected.every((title, i) => titles[i]?.startsWith(title));
				},
				`一覧が ${expected.join("、")} の順になること`,
			);
		await shows("並び10", "並び2");
		await list.getByRole("heading", { name: "ブラウザで作成" }).waitFor();
		await list.getByRole("button", { name: "一覧の並べ替え" }).click();
		await list.getByRole("radio", { name: "作成日時" }).check();
		await shows("並び2", "並び10");
		await list.getByRole("radio", { name: "更新日時" }).check();
		await shows("並び10", "並び2");
		// The menu stays open, so that both settings can be changed at once
		await list.getByRole("radio", { name: "名前" }).check();
		await list.getByRole("radio", { name: "なし" }).check();
		await shows("並び2", "並び10");
		await page.reload();
		await list.getByRole("heading", { name: "すべての文書" }).waitFor();
		assert.equal(await list.getByRole("heading", { level: 2 }).count(), 1);
		await list.getByRole("button", { name: "新しい文書" }).waitFor();
		await shows("並び2", "並び10");
		await page.close();
	});

	test("文書の操作のメニューは、本文や一覧など、メニューの外をクリックすると閉じる", async () => {
		const html = await create("menu.html", "<h1>閉じる文書</h1><p>本文。</p>");
		const markdown = await create("menu.md", "# 閉じる原稿\n\n本文。\n");
		for (const [url, title] of [
			[html.url, "閉じる文書"],
			[markdown.url, "閉じる原稿"],
		] as const) {
			const page = await open(url);
			if (url === html.url) await frameWith(page, "h1");
			const archive = page.getByRole("button", { name: "アーカイブする" });
			for (const [x, y] of [
				[900, 500],
				[60, 28],
			] as const) {
				// The menu also closes when another test changes the order of the list
				await until(async () => {
					await page.getByRole("button", { name: `${title}の操作` }).click();
					return archive.isVisible();
				}, "メニュー");
				await page.mouse.click(x, y);
				await archive.waitFor({ state: "hidden" });
			}
			await page.close();
		}
	});

	test("左の一覧は、幅を最小にしても左右にスクロールしない", async () => {
		const { url } = await create("wide.html", "<h1>広い一覧</h1>");
		const unread = await create("unread.html", `<h1>${"長い題".repeat(30)}</h1>`);
		await api(`/api/documents/${unread.id}/comments`, { body: "未読のコメント" });
		const page = await open(url);
		await page.getByRole("link", { name: /長い題.*未読/ }).waitFor();
		const handle = page.getByRole("separator", { name: "左の欄の幅" });
		for (let i = 0; i < 3; i++) await handle.press("ArrowLeft");
		assert.equal(await handle.getAttribute("aria-valuenow"), "160");
		const list = page.getByRole("navigation", { name: "文書" });
		const box = await list.boundingBox();
		assert.ok(box);
		await page.mouse.move(box.x + 60, box.y + 60);
		await page.mouse.wheel(200, 0);
		await sleep(300);
		assert.deepEqual(
			await list.evaluate((e) => ({
				left: e.scrollLeft,
				overflow: getComputedStyle(e).overflowX,
				extra: e.scrollWidth - e.clientWidth,
			})),
			{ left: 0, overflow: "hidden", extra: 0 },
		);
		await page.close();
	});

	test("Markdown のリンクは、⌘ か Ctrl を押しながらクリックすると新しいタブで開く", async () => {
		const target = `${URL_}/?link`;
		const { url } = await create(
			"link.md",
			`# 題\n\n[外のリンク](${target}) と [手元のリンク](other.md)\n\n| 列 |\n|---|\n| [表のリンク](${target}) |\n`,
		);
		const page = await open(url);
		const link = (name: string) => page.locator("[data-url]", { hasText: name });
		const dialog = page.getByRole("dialog");
		const isMac = process.platform === "darwin";
		for (const mode of ["編集", "閲覧"]) {
			if (mode === "閲覧") await setMode(page, mode);
			for (const key of isMac ? (["Meta", "Control"] as const) : (["Control"] as const)) {
				for (const name of ["外のリンク", "表のリンク"]) {
					const before = page.context().pages().length;
					const [tab] = await Promise.all([
						page.context().waitForEvent("page"),
						link(name).click({ modifiers: [key] }),
					]);
					await tab.waitForURL(target);
					assert.equal(await tab.evaluate(() => window.opener), null);
					assert.equal(page.context().pages().length, before + 1);
					assert.equal(await dialog.count(), 0);
					await tab.close();
				}
			}
		}
		// The pointer turns into a hand while the key is held, even if the pointer does not move
		await setMode(page, "編集");
		for (const name of ["外のリンク", "表のリンク"]) {
			const cursor = () => link(name).evaluate((e) => getComputedStyle(e).cursor);
			await link(name).hover();
			assert.notEqual(await cursor(), "pointer");
			for (const key of isMac ? ["Meta", "Control"] : ["Control"]) {
				await page.keyboard.down(key);
				assert.equal(await cursor(), "pointer");
				await page.keyboard.up(key);
				assert.notEqual(await cursor(), "pointer");
			}
		}
		await setMode(page, "閲覧");
		// Without the key, the link is opened only after asking
		await link("外のリンク").click();
		await dialog.getByText("文書の中のリンクを開きますか？").waitFor();
		await dialog.getByRole("button", { name: "やめる" }).click();
		await link("手元のリンク").click({ modifiers: ["ControlOrMeta"] });
		await dialog.getByText("このリンクは開けません").waitFor();
		assert.equal(page.context().pages().length, 1);
		await page.close();
	});

	test("スクロールバーは画面の右端にあり、枠の中と同じ位置に動く", async () => {
		const { id, url } = await create("s.html", `<h1>題</h1>${LONG}`);
		await api(`/api/documents/${id}/comments`, {
			body: "確認して",
			anchor: { quote: "段落3の文", prefix: "", suffix: "" },
		});
		const page = await open(url);
		const frame = await frameWith(page, "h1");
		const card = page.getByRole("button", { name: "確認して" });
		await card.waitFor();
		const scroller = page.getByTestId("scroller");
		const box = await scroller.boundingBox();
		assert.equal((box?.x ?? 0) + (box?.width ?? 0), 1400);
		const outer = () => scroller.evaluate((e) => [e.scrollTop, e.scrollHeight - e.clientHeight]);
		const inner = () =>
			frame.evaluate(() => [scrollY, document.documentElement.scrollHeight - innerHeight]);
		const same = async () => JSON.stringify(await outer()) === JSON.stringify(await inner());
		await until(same, "高さの反映");
		const before = await card.boundingBox();
		await scroller.evaluate((e) => (e.scrollTop = 100));
		await until(async () => (await inner())[0] === 100, "枠への反映");
		await until(
			async () => Math.abs((await card.boundingBox())!.y - before!.y + 100) < 1,
			"コメントの追従",
		);
		await sleep(250);
		await frame.evaluate(() => scrollTo({ top: 400, behavior: "smooth" }));
		await until(async () => (await outer())[0] === 400 && same(), "スクロールバーへの反映");
		// The wheel scrolls even when the pointer is over a comment
		await frame.evaluate(() => scrollTo(0, 0));
		await until(async () => (await outer())[0] === 0, "先頭への移動");
		await card.hover();
		await page.mouse.wheel(0, 150);
		await until(async () => (await inner())[0] === 150, "ホイールの反映");
		await page.close();
	});

	test("ブラウザで新しい文書を作り、そのまま書き始められる", async () => {
		const { url } = await create("n.html", "<h1>元の文書</h1>");
		const page = await open(url);
		await frameWith(page, "h1");
		await page.getByRole("button", { name: "新しい文書" }).click();
		await page.waitForURL(/\/d\/[a-z2-9]{26}-document$/);
		const id = page.url().split("/").at(-1) ?? "";
		await page.locator(".cm-focused").waitFor();
		await page.keyboard.type("# 書き始め");
		await page.keyboard.press("Enter");
		await page.keyboard.press("Enter");
		await ime(page, ["ほ", "ほんぶん"], "本文です。");
		await page.keyboard.press("ControlOrMeta+s");
		assert.equal(await saved(id, 2), "# 書き始め\n\n本文です。");
		await page.getByRole("link", { name: "書き始め" }).waitFor();
		const edit = { before: "本文です。", after: "本文を直しました。", prefix: "", suffix: "" };
		await api(`/api/documents/${id}/proposals`, { edit, reason: "言い換え" });
		await page.locator(".md-ins").click();
		await decide(page, "承認");
		assert.equal(await saved(id, 3), "# 書き始め\n\n本文を直しました。");
		await page.close();
	});

	test("HTML を書き続けても10秒ごとに保存し、1つの版にまとめる", async () => {
		const { id, url } = await create("a1.html", "<h1>題</h1><p>一つ目。</p><p>二つ目。</p>");
		const page = await open(url);
		const frame = await editMode(page);
		await frame.evaluate(() => document.documentElement.setAttribute("data-same", ""));
		await caret(frame, "一つ目。");
		const isSaved = async () => (await detail(id)).document.latestVersion > 1;
		let typed = "";
		for (let i = 0; i < 80 && !(await isSaved()); i++) {
			await page.keyboard.type("あい", { delay: 80 });
			typed += "あい";
		}
		assert.ok(await isSaved(), "書いている間の保存");
		await page.keyboard.type("終わり");
		await written(id, `<h1>題</h1><p>一つ目。${typed}終わり</p><p>二つ目。</p>`);
		// The page is not reloaded
		assert.equal(await frame.getAttribute("html", "data-same"), "");
		assert.equal((await detail(id)).versions.length, 2);
		await page.close();
	});

	test("Markdown は⌘Sを押さなくても保存し、変換中は待つ。重なりの知らせは閉じるまで残る", async () => {
		const { file, id, url } = await create("a2.md", "期限は2月末とする。\n\n二つ目。\n");
		const page = await open(url);
		await line(page, "二つ目。").click();
		await page.keyboard.press("End");
		await page.keyboard.type("前");
		const cdp = await page.context().newCDPSession(page);
		const text = "へんかん";
		await cdp.send("Input.imeSetComposition", { text, selectionStart: 4, selectionEnd: 4 });
		await sleep(3000);
		assert.equal((await detail(id)).document.latestVersion, 1);
		await cdp.send("Input.insertText", { text: "変換" });
		await written(id, "期限は2月末とする。\n\n二つ目。前変換\n");
		assert.equal((await cli("pull", file)).code, 0);
		await line(page, "期限は").click();
		await page.keyboard.press("End");
		await page.keyboard.press("ArrowLeft");
		await page.keyboard.type("（仮）");
		await writeFile(file, (await readFile(file, "utf8")).replace("とする。", "とした。"));
		assert.equal((await cli("push", file)).code, 0);
		const notice = page.getByText("変更が重なりました");
		await notice.waitFor();
		await written(id, /（仮）/);
		await sleep(5000);
		assert.equal(await notice.count(), 1);
		await page.getByRole("button", { name: "閉じる", exact: true }).click();
		assert.equal(await notice.count(), 0);
		await page.close();
	});

	test("HTML の書き換えは、段落の増えた版にも引き継ぐ。引き継げないときは知らせる", async () => {
		const body = "<p>一つ目。</p><p>二つ目。</p>";
		const { file, id, url } = await create("a3.html", `<h1>題</h1>${body}`);
		const page = await open(url);
		const frame = await editMode(page);
		await caret(frame, "二つ目。");
		await page.route("**/edits", (route) => route.abort());
		await page.keyboard.type("追記");
		const more = "<h1>題</h1><ul><li>新しい項目</li></ul>";
		await writeFile(file, more + body);
		assert.equal((await cli("push", file)).code, 0);
		await page.unroute("**/edits");
		await written(id, `${more}<p>一つ目。</p><p>二つ目。追記</p>`);
		await frameWith(page, "li");
		// The caret stays in the same paragraph
		await sleep(500);
		await page.keyboard.type("続き");
		await written(id, `${more}<p>一つ目。</p><p>二つ目。追記続き</p>`);
		await page.route("**/edits", (route) => route.abort());
		await page.keyboard.type("Z");
		await writeFile(file, "<h1>題</h1><ol><li>別の内容</li></ol>");
		const base = String((await detail(id)).document.latestVersion);
		const pushed = await cli("push", "--base", base, "--discard-user-edits", file);
		assert.equal(pushed.code, 0, pushed.err);
		await page.unroute("**/edits");
		await page.getByRole("button", { name: "保存せずに新しい版を表示する" }).click();
		await frameWith(page, "ol");
		await page.close();
	});

	test("表の行と列を増減でき、空の行で Tab を押すと表から出る", async () => {
		const { id, url } = await create("a4.md", "前。\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n後。\n");
		const page = await open(url);
		const cell = page.locator(".md-table :is(td, th)");
		const tool = (name: string) => page.getByRole("button", { name, exact: true });
		await cell.nth(2).click();
		await page.keyboard.type("0");
		await tool("右に列を追加").click();
		await page.keyboard.type("中");
		await tool("下に行を追加").click();
		await page.keyboard.type("下");
		await written(
			id,
			/^前。\n\n\| a \| +\| b \|\n\|---\|---\|---\|\n\| \S+ \| +中 +\| 2 \|\n\| +\| +下 +\| +\|\n\n後。\n$/,
		);
		await tool("この行を削除").click();
		await cell.nth(1).click();
		assert.ok(await tool("この行を削除").isDisabled());
		await tool("この列を削除").click();
		await written(id, /^前。\n\n\| a \| b \|\n\|---\|---\|\n\| \S+ \| 2 \|\n\n後。\n$/);
		await cell.last().click();
		for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
		await page.keyboard.type("外");
		await written(id, /\| 2 \|\n\| +\| +\|\n\n外後。\n$/);
		await page.close();
	});

	test("画像を加える提案は、本文に枠を付け、カードに画像を出す", async () => {
		const { id, url } = await create("a5.md", "前の段落。\n\n後の段落。\n\n余分な段落。\n");
		const data = new TextEncoder().encode(
			"<svg xmlns='http://www.w3.org/2000/svg' width='90' height='60'><rect width='90' height='60' fill='teal'/></svg>",
		);
		const hash = createHash("sha256").update(data).digest("hex");
		const headers = browserHeaders();
		await fetch(`${URL_}/api/blobs/${hash}`, { method: "PUT", headers, body: data });
		const before = "前の段落。";
		await api(`/api/documents/${id}/proposals`, {
			edit: { before, after: `${before}\n\n![図](new.svg)`, prefix: "", suffix: "" },
			assets: [{ ref: "new.svg", hash, type: "image/svg+xml" }],
			reason: "図を加える",
		});
		await api(`/api/documents/${id}/proposals`, {
			edit: { before: "余分な段落。", after: "", prefix: "", suffix: "" },
			reason: "不要",
		});
		const page = await open(url);
		await page.locator(".md-ins img").click();
		await page.locator('figure img, [role="dialog"] img').first().waitFor();
		assert.equal(await page.getByText("![図](new.svg)").count(), 0);
		await page.locator(".md-del").click();
		await page.locator(".md-del.md-active").waitFor();
		await page.close();
	});

	test("HTML を保存したあとに届いた提案や、変換中に届いた版で、書いた文章は失われない", async () => {
		const push = async (file: string, text: string): Promise<void> => {
			await writeFile(file, text);
			const pushed = await cli("push", "--discard-user-edits", file);
			assert.equal(pushed.code, 0, pushed.err);
		};
		// A proposal that adds a paragraph cannot be drawn without reloading the frame
		const first = await create("b1.html", "<h1>題</h1><p>一つ目。</p><p>二つ目。</p>");
		const page = await open(first.url);
		let frame = await editMode(page);
		await caret(frame, "一つ目。");
		await page.keyboard.type("追記。");
		await saved(first.id, 2);
		const title = "<h1>題</h1>";
		await api(`/api/documents/${first.id}/proposals`, {
			edit: { before: title, after: `${title}<p>三つ目。</p>`, prefix: "", suffix: "" },
			reason: "追加",
		});
		await until(async () => {
			frame = await frameWith(page, "h1");
			const now = await frame.textContent("body").catch(() => "");
			return now?.includes("三つ目。");
		}, "提案の表示");
		assert.match((await frame.textContent("body")) ?? "", /一つ目。追記。/);
		await caret(frame, "追記。");
		await page.keyboard.type("続き。");
		await written(first.id, `${title}<p>一つ目。追記。続き。</p><p>二つ目。</p>`);

		// Text that an IME is composing
		const second = await create("b2.html", "<h1>題</h1><p>一つ目。</p><p>二つ目。</p>");
		await page.goto(second.url);
		frame = await editMode(page);
		await caret(frame, "一つ目。");
		const cdp = await page.context().newCDPSession(page);
		const text = "ついき";
		await cdp.send("Input.imeSetComposition", { text, selectionStart: 3, selectionEnd: 3 });
		await push(second.file, "<h1>題</h1><p>一つ目。</p><p>二つ目。</p><p>三つ目。</p>");
		await sleep(1500);
		assert.equal(await frame.textContent("p"), "一つ目。ついき");
		await cdp.send("Input.insertText", { text: "追記" });
		await written(second.id, "<h1>題</h1><p>一つ目。追記</p><p>二つ目。</p><p>三つ目。</p>");
		await frameWith(page, "p:nth-of-type(3)");

		// Text that an AI changed in the meantime must not go to another place that has the same words
		const cell = (words: string): string =>
			`<table><tr><td>発熱</td><td>${words}</td></tr></table>`;
		const last = "<p>前回からの変更あり。</p>";
		const third = await create("b3.html", `<h1>題</h1>${cell("あり")}${last}`);
		await page.goto(third.url);
		frame = await editMode(page);
		await caret(frame, "あり");
		await page.route("**/edits", (route) => route.abort());
		await page.keyboard.type("（軽度）");
		const next = `<h1>題</h1>${cell("なし").replace("</table>", "<tr><td>咳</td><td>なし</td></tr></table>")}${last}`;
		await push(third.file, next);
		await page.unroute("**/edits");
		await page.getByRole("button", { name: "保存せずに新しい版を表示する" }).waitFor();
		assert.equal(await content(third.id, (await detail(third.id)).document.latestVersion), next);
		await page.close();
	});

	test("HTML で、1つの段落が食い違っても、大きすぎる画像を入れても、ほかの段落は保存される", async () => {
		const body = (first: string, second: string): string =>
			`<h1>題</h1><p>${first}</p><p>${second}</p>`;
		const { file, id, url } = await create("b4.html", body("一つ目。", "二つ目。"));
		const page = await open(url);
		const frame = await editMode(page);
		await writeFile(join(root, "big.png"), new Uint8Array(8_000_000));
		const drag = { items: [], files: [join(root, "big.png")], dragOperationsMask: 1 };
		const at = await frame.locator("p").first().boundingBox();
		const point = { x: (at?.x ?? 0) + 10, y: (at?.y ?? 0) + 8 };
		const cdp = await page.context().newCDPSession(page);
		for (const type of ["dragEnter", "dragOver", "drop"] as const)
			await cdp.send("Input.dispatchDragEvent", { type, ...point, data: drag });
		await page.getByText("7.5MBを超える画像は入れられません").waitFor();
		await caret(frame, "二つ目。");
		await page.keyboard.type("追記。");
		await written(id, body("一つ目。", "二つ目。追記。"));

		await page.route("**/edits", (route) => route.abort());
		await caret(frame, "一つ目。");
		await page.keyboard.type("人の文。");
		await caret(frame, "追記。");
		await page.keyboard.type("続き。");
		const more = "<p>三つ目。</p>";
		await writeFile(file, body("AIが直した。", "二つ目。追記。") + more);
		const base = String((await detail(id)).document.latestVersion);
		assert.equal((await cli("push", "--base", base, "--discard-user-edits", file)).code, 0);
		await page.unroute("**/edits");
		await written(id, body("AIが直した。", "二つ目。追記。続き。") + more);
		const button = page.getByRole("button", { name: "保存せずに新しい版を表示する" });
		await button.waitFor();
		// The text that could not be saved is still on the screen
		assert.equal(await frame.textContent("p"), "一つ目。人の文。");
		await button.click();
		await until(
			async () =>
				(await (await frameWith(page, "p")).textContent("p").catch(() => "")) === "AIが直した。",
			"新しい版の表示",
		);
		await page.close();
	});

	test("保存の応答を受け取れなくても、同じ文章を二度保存しない", async () => {
		for (const [name, text] of [
			["b5.md", "一つ目。\n"],
			["b5.html", "<p>一つ目。</p>"],
		] as const) {
			const { id, url } = await create(name, text);
			const page = await open(url);
			if (name.endsWith("html")) await caret(await editMode(page), "一つ目。");
			else {
				await line(page, "一つ目。").click();
				await page.keyboard.press("End");
			}
			let count = 0;
			await page.route("**/edits", async (route) => {
				// The server saves the edit, but the browser does not get to know
				if (count++ > 0) return route.continue();
				await route.fetch();
				return route.abort();
			});
			await page.keyboard.type("追記");
			await until(async () => count > 0, "1回目の保存");
			await page.keyboard.type("続き");
			await written(id, text.replace("。", "。追記続き"));
			await sleep(6000);
			await page.keyboard.type("終");
			await written(id, text.replace("。", "。追記続き終"));
			assert.equal(await page.getByRole("alert").count(), 0);
			await page.close();
		}
	});

	test("HTML の書き換えの途中で別の文書へ移っても、モードを選び直しても、保存される", async () => {
		const other = await create("b6.md", "別の文書。\n");
		const { file, id, url } = await create("b6.html", "<h1>題</h1><p>一つ目。</p><p>二つ目。</p>");
		const page = await open(url);
		const frame = await editMode(page);
		await caret(frame, "一つ目。");
		await page.keyboard.type("追記");
		await writeFile(file, "<h1>題</h1><p>一つ目。</p><p>二つ目を直した。</p>");
		const pushing = cli("push", "--base", "1", file);
		await page.keyboard.type("続き");
		await page.locator(`a[href*="${other.id}"]`).first().click();
		await pushing;
		await written(id, /<p>一つ目。追記続き<\/p>/);

		await page.locator(`a[href*="${id}"]`).first().click();
		if ((await page.getByRole("button", { name: "モード：編集" }).count()) === 0)
			await editMode(page);
		await page.route("**/edits", async (route) => {
			await sleep(1500);
			await route.continue();
		});
		await caret(await frameWith(page, "p"), "追記続き");
		await page.keyboard.type("終");
		await setMode(page, "閲覧");
		await setMode(page, "編集");
		await written(id, /追記続き終/);
		await sleep(1000);
		// The last choice counts
		await page.getByRole("button", { name: "モード：編集" }).waitFor();
		await page.close();
	});

	test("提案モードで表に列を足すと1つの提案になり、⌘Z のあとも同じ行に書ける", async () => {
		const table = "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n";
		const { id, url } = await create("b7.md", `# 題\n\n${table}\n後。\n`);
		const page = await open(url);
		const cell = page.locator(".md-table :is(td, th)");
		const add = page.getByRole("button", { name: "右に列を追加", exact: true });
		await setMode(page, "提案");
		await cell.nth(3).click();
		await add.click();
		await line(page, "後。").click();
		await until(async () => (await detail(id)).proposals.length > 0, "提案の記録");
		await sleep(500);
		const [proposal, ...rest] = (await detail(id)).proposals;
		assert.equal(rest.length, 0);
		await api(`/api/proposals/${proposal?.id}/decision`, { decision: "approved" }, null);
		await written(
			id,
			/^# 題\n\n\| a \| b \| +\|\n(\|-+){3}\|\n\| 1 \| 2 \| +\|\n\| 3 \| 4 \| +\|\n/,
		);
		await until(async () => (await cell.count()) === 9, "列の表示");

		await setMode(page, "編集");
		await cell.nth(4).click();
		await add.click();
		await until(async () => (await cell.count()) === 12, "列の追加");
		await page.keyboard.press("ControlOrMeta+z");
		await until(async () => (await cell.count()) === 9, "列の取り消し");
		await page.keyboard.press("End");
		await page.keyboard.type("★");
		const now = await written(id, /★/);
		assert.match(now, /\n\| 1 \|[^\n]*★/);
		await page.close();
	});

	test("提案の記録に失敗したあとで直しても、応答だけが失われても、最後の文章だけが記録される", async () => {
		const body = "<h1>題</h1><p>一つ目。</p><p>二つ目。</p><p>三つ目。</p>";
		const retry = async (page: Page): Promise<void> =>
			page.getByRole("button", { name: "もう一度記録する" }).click();
		const added = async (id: string): Promise<string[]> =>
			(await detail(id)).proposals.map((p) => p.edit?.after ?? "").sort();
		for (const isAnswerLost of [false, true]) {
			const { id, url } = await create("b9.html", body);
			const page = await open(url);
			await setMode(page, "提案");
			const frame = await frameWith(page, '[data-hk-mode="edit"] body');
			await page.route("**/suggestions", async (route) => {
				if (isAnswerLost) await route.fetch();
				await route.abort();
			});
			await caret(frame, "一つ目。");
			await page.keyboard.type("追記お書く");
			await caret(frame, "二つ目。");
			await page.getByRole("button", { name: "もう一度記録する" }).waitFor();
			// Paragraphs that could not be recorded can still be corrected
			await caret(frame, "追記お書く", 3);
			await page.keyboard.press("Backspace");
			await page.keyboard.type("を");
			await caret(frame, "三つ目。");
			await sleep(300);
			await caret(frame, "追記を書く");
			await page.keyboard.type("人");
			await page.unroute("**/suggestions");
			await retry(page);
			await until(async () => (await added(id)).join() === "追記を書く人", "記録");
			await caret(frame, "三つ目。");
			await page.keyboard.type("続き");
			await caret(frame, "二つ目。");
			await until(async () => (await added(id)).join() === "続き,追記を書く人", "次の記録");
			await until(
				async () => (await frame.textContent("p")) === "一つ目。追記を書く人",
				"提案の表示",
			);
			// Edits that were undone leave nothing to record
			await page.route("**/suggestions", (route) => route.abort());
			await caret(frame, "二つ目。");
			await page.keyboard.type("誤");
			await caret(frame, "題");
			await page.getByRole("button", { name: "もう一度記録する" }).waitFor();
			await caret(frame, "二つ目。誤");
			await page.keyboard.press("Backspace");
			await setMode(page, "閲覧");
			await page.getByRole("button", { name: "モード：閲覧" }).waitFor();
			assert.equal((await added(id)).length, 2);
			await page.close();
		}
	});

	test("提案モードで書いている間に、新しい版が届いても、画像を入れても、文章は元の場所に残る", async () => {
		const body = "<h1>題</h1><p>一つ目。</p><p>二つ目。</p><p>三つ目。</p>";
		const { file, id, url } = await create("b10.html", body);
		const page = await open(url);
		await setMode(page, "提案");
		let frame = await frameWith(page, '[data-hk-mode="edit"] body');
		await caret(frame, "三つ目。");
		await page.keyboard.type("AB");
		await writeFile(file, body.replace("一つ目。", "一つ目をかなり長く直した文。"));
		assert.equal((await cli("push", file)).code, 0);
		await sleep(1000);
		await caret(frame, "二つ目。");
		const edits = async () => (await detail(id)).proposals.map((p) => p.edit);
		await until(async () => (await edits()).length === 1, "提案の記録");
		const [first] = await edits();
		assert.deepEqual([first?.before, first?.after], ["", "AB"]);
		assert.match(first?.prefix ?? "", /三つ目。$/);

		await until(async () => {
			frame = await frameWith(page, "p");
			const text = await frame.textContent("body").catch(() => "");
			return text?.includes("長く直した文") && text.includes("三つ目。AB");
		}, "新しい版の表示");
		await caret(frame, "二つ目。");
		await page.keyboard.type("CD");
		const image = join(dirname(file), "x.png");
		await writeFile(image, Buffer.from(PIXEL, "base64"));
		const box = await frame.locator("p").first().boundingBox();
		const cdp = await page.context().newCDPSession(page);
		for (const type of ["dragEnter", "dragOver", "drop"] as const)
			await cdp.send("Input.dispatchDragEvent", {
				type,
				x: (box?.x ?? 0) + 10,
				y: (box?.y ?? 0) + 5,
				data: { items: [], files: [image], dragOperationsMask: 1 },
			});
		await until(async () => (await edits()).length === 3, "画像と文章の記録");
		assert.ok((await edits()).some((e) => e?.after === "CD"));
		await until(async () => {
			frame = await frameWith(page, "p");
			return (await frame.textContent("body").catch(() => ""))?.includes("二つ目。CD");
		}, "読み込み直したあとの表示");
		await page.close();
	});

	test("Markdown の保存をやり直している間に変換を始めても、変換は途切れない", async () => {
		const { id, url } = await create("b11.md", "| 甲 | 担当 |\n|---|---|\n| 一 | 二 |\n\n後。\n");
		const page = await open(url);
		let count = 0;
		await page.route("**/edits", async (route) => {
			if (count++ === 0) return route.abort();
			await sleep(1500);
			return route.continue();
		});
		const cell = page.locator(".md-table td").nth(1);
		await cell.click();
		await page.keyboard.press("End");
		await page.keyboard.type("追記");
		await until(async () => count > 1, "2回目の保存", 12);
		const cdp = await page.context().newCDPSession(page);
		const text = "へんか";
		await cdp.send("Input.imeSetComposition", { text, selectionStart: 3, selectionEnd: 3 });
		await sleep(2500);
		assert.equal(await page.evaluate(() => document.activeElement?.localName), "td");
		await cdp.send("Input.insertText", { text: "変化" });
		await page.keyboard.type("後");
		await written(id, /\| 一 +\| 二追記変化後 +\|\n\n後。\n$/);
		await page.close();
	});

	test("続けて保存した版も、履歴で前の版との差分を見られる", async () => {
		const { id, url } = await create("b8.md", "一つ目。\n");
		const page = await open(url);
		await line(page, "一つ目。").click();
		await page.keyboard.press("End");
		await page.keyboard.type("追記");
		await saved(id, 2);
		await page.keyboard.type("続き");
		await saved(id, 3);
		await page.reload();
		await line(page, "一つ目。").waitFor();
		await page.getByRole("button", { name: /^履歴/ }).click();
		await page.getByRole("button", { name: "版1との差分" }).click();
		await page.getByText("追記続き").last().waitFor();
		assert.equal(await page.getByRole("alert").count(), 0);
		await page.getByRole("button", { name: "閉じる", exact: true }).first().click();
		await line(page, "一つ目。").click();
		await page.keyboard.press("End");
		for (let i = 0; i < 4; i++) await page.keyboard.press("Backspace");
		await written(id, "一つ目。\n");
		await page.getByRole("button", { name: /^履歴/ }).click();
		await page
			.getByRole("button", { name: /との差分/ })
			.first()
			.click();
		await page.getByText("前の版と同じ内容です。").waitFor();
		await page.close();
	});

	test("一覧の項目と本文の対象を曲線で結び、スクロールにも付いて動く", async () => {
		const text = Array.from({ length: 60 }, (_, i) => `段落${i}の文です。`).join("\n\n");
		for (const [name, content] of [
			["line.html", `<h1>題</h1>${LONG}`],
			["line.md", `# 題\n\n${text}\n`],
		] as const) {
			const { id, url } = await create(name, content);
			for (const quote of ["段落2の文", "段落4の文", "段落55の文"])
				await api(`/api/documents/${id}/comments`, {
					body: `${quote}への指摘`,
					anchor: { quote, prefix: "", suffix: "" },
				});
			const page = await open(url);
			await page.getByRole("button", { name: "未処理 3" }).click();
			const items = page.locator("[data-note]");
			const lines = page.getByTestId("connectors").locator("path");
			/** Both ends of the line, or undefined if it is not drawn */
			const ends = (index: number) =>
				lines.nth(index).evaluate((path: SVGPathElement) => {
					const length = path.getTotalLength();
					if (length === 0) return undefined;
					const [from, to] = [path.getPointAtLength(0), path.getPointAtLength(length)];
					const { left, top } = path.ownerSVGElement?.getBoundingClientRect() ?? new DOMRect();
					return { from: from.y + top, to: { x: to.x + left, y: to.y + top } };
				});
			const isAtStamp = async (index: number): Promise<boolean> => {
				const line = await ends(index);
				const stamp = await items.nth(index).locator("[data-stamp]").first().boundingBox();
				return (
					line !== undefined &&
					stamp !== null &&
					Math.abs(line.to.y - stamp.y - stamp.height / 2) < 2 &&
					Math.abs(line.to.x - stamp.x) < 6
				);
			};
			await until(async () => (await isAtStamp(0)) && (await isAtStamp(1)), "項目との接続");
			assert.equal(await ends(2), undefined);
			const isAtTarget = async (index: number, quote: string): Promise<boolean> => {
				const target = name.endsWith(".md")
					? page.locator(".cm-line", { hasText: quote })
					: (await frameWith(page, "h1")).locator("p", { hasText: quote });
				const box = await target.boundingBox();
				const line = await ends(index);
				if (!box || !line) return false;
				return line.from > box.y && line.from < box.y + box.height + 4;
			};
			await until(() => isAtTarget(1, "段落4の文"), "対象との接続");
			await page.mouse.move(300, 400);
			await page.mouse.wheel(0, 60);
			await until(
				async () => (await isAtTarget(1, "段落4の文")) && (await isAtStamp(1)),
				"スクロール後の接続",
			);
			await items.nth(2).click();
			await until(
				async () => (await isAtTarget(2, "段落55の文")) && (await isAtStamp(2)),
				"選んだ項目の接続",
			);
			assert.equal(await ends(0), undefined);
			await page.close();
		}
	});

	test("一覧でコメントを済みにすると、次の項目を選ぶ", async () => {
		const { id, url } = await create("next.html", `<h1>題</h1>${LONG}`);
		for (const quote of ["段落2の文", "段落30の文", "段落50の文"])
			await api(`/api/documents/${id}/comments`, {
				body: `${quote}への指摘`,
				anchor: { quote, prefix: "", suffix: "" },
			});
		const page = await open(url);
		const frame = await frameWith(page, "h1");
		await page.getByRole("button", { name: "未処理 3" }).click();
		const panel = page.getByLabel("コメントと提案の一覧");
		const [next, previous] = await Promise.all(
			["次の項目へ", "前の項目へ"].map((name) => panel.getByRole("button", { name }).boundingBox()),
		);
		assert.ok(next && previous && next.x < previous.x);
		const selected = panel.locator("[data-note]").filter({ has: page.getByLabel("返信を書く") });
		const finish = panel.getByRole("button", { name: "済みにする" });
		await panel.getByRole("button", { name: /段落30の文への指摘/ }).click();
		await finish.click();
		await selected.getByText("段落50の文への指摘").waitFor();
		await panel.getByRole("tab", { name: "未処理 2" }).waitFor();
		await until(() => frame.evaluate(() => scrollY > 300), "次の項目の箇所への移動");
		// After the last item comes the first
		await finish.click();
		await selected.getByText("段落2の文への指摘").waitFor();
		await panel.getByRole("tab", { name: "未処理 1" }).waitFor();
		await finish.click();
		await panel.getByRole("tab", { name: "未処理 0" }).waitFor();
	});

	test("右上のボタンでコメントの一覧を開き、本文と行き来できる", async () => {
		const { id, url } = await create("p.html", `<h1>題</h1>${LONG}`);
		const at = (quote: string) => ({ quote, prefix: "", suffix: "" });
		await api(`/api/documents/${id}/comments`, { body: "後ろの指摘", anchor: at("段落50の文") });
		await api(`/api/documents/${id}/comments`, { body: "前の指摘", anchor: at("段落2の文") });
		await api(`/api/documents/${id}/comments`, {
			body: "消えた箇所",
			anchor: at("どこにもない文章"),
		});
		await api(`/api/documents/${id}/comments`, { body: "全体の感想" });
		const page = await open(url);
		const frame = await frameWith(page, "h1");
		await page.getByRole("button", { name: "未処理 4" }).click();
		const panel = page.getByLabel("コメントと提案の一覧");
		const box = await panel.boundingBox();
		assert.equal((box?.x ?? 0) + (box?.width ?? 0), 1400);
		const sidebar = page.getByLabel("文書の一覧");
		assert.equal(await sidebar.isVisible(), false);
		await until(async () => {
			const items = await panel.getByRole("listitem").allTextContents();
			const order = ["全体の感想", "前の指摘", "後ろの指摘", "消えた箇所"];
			return items.length === 4 && order.every((text, i) => items[i]?.includes(text));
		}, "本文の順に並ぶ");
		assert.match(
			(await panel.getByRole("listitem").nth(3).textContent()) ?? "",
			/どこにもない文章.*見つかりません/,
		);
		// From the list to the content
		await panel.getByRole("button", { name: /後ろの指摘/ }).click();
		await until(() => frame.evaluate(() => scrollY > 300), "対象の箇所への移動");
		await panel.getByLabel("返信を書く").fill("直しました");
		await panel.getByRole("button", { name: "返信する" }).click();
		await panel.getByText("直しました", { exact: true }).waitFor();
		// From the content to the list
		await sleep(700);
		await frame.evaluate(() => scrollTo(0, 0));
		await frame.locator("p", { hasText: "段落2の文" }).click({ position: { x: 20, y: 8 } });
		await panel.getByRole("listitem").nth(1).getByLabel("返信を書く").waitFor();
		await panel.getByLabel("文書全体へのコメントを書く").fill("もう1件");
		await panel.getByRole("button", { name: "コメントする" }).click();
		await panel.getByRole("tab", { name: "未処理 5" }).waitFor();
		await page.reload();
		// The order is known once the content has been drawn
		await panel.getByRole("listitem").first().getByText("全体の感想").waitFor();
		await panel.getByRole("button", { name: "次の項目へ" }).click();
		// Comments on the whole document are shown next to the title, so they come first
		await panel.getByRole("listitem").first().getByText("文書全体").waitFor();
		await panel.getByRole("listitem").first().getByLabel("返信を書く").waitFor();
		await panel.getByRole("button", { name: "一覧を閉じる" }).click();
		// The left panel that was open before the list was opened comes back
		await sidebar.waitFor();
		await page.getByRole("button", { name: "未処理 5" }).waitFor();
		assert.equal(await panel.count(), 0);
		await page.getByRole("button", { name: "未処理 5" }).click();
		await panel.waitFor();
		await page.keyboard.press("ControlOrMeta+b");
		await sidebar.waitFor();
		assert.equal(await panel.count(), 0);
		await page.keyboard.press("ControlOrMeta+b");
		await sidebar.waitFor({ state: "hidden" });
		await page.getByRole("button", { name: "未処理 5" }).click();
		await panel.getByRole("button", { name: "一覧を閉じる" }).click();
		await panel.waitFor({ state: "detached" });
		assert.equal(await sidebar.isVisible(), false);
		await page.close();
	});

	test("⌘B で左の欄を開閉でき、閉じたままでも保存できる", async () => {
		const html = await create("t.html", "<h1>題</h1><p>本文です。</p>");
		const md = await create("t.md", "# 題\n\n本文です。\n");
		const page = await open(html.url);
		const sidebar = page.getByLabel("文書の一覧");
		const frame = await editMode(page);
		// While focus is inside the content frame
		await caret(frame, "本文です。");
		await page.keyboard.press("ControlOrMeta+b");
		await sidebar.waitFor({ state: "hidden" });
		assert.equal((await page.locator("iframe").boundingBox())?.x, 0);
		await caret(frame, "本文です。");
		await page.keyboard.type("追記。");
		await page.keyboard.press("ControlOrMeta+s");
		assert.equal(await saved(html.id, 2), "<h1>題</h1><p>本文です。追記。</p>");
		// The panel stays closed in other documents
		await page.goto(md.url);
		await line(page, "本文です。").click();
		assert.equal(await sidebar.isVisible(), false);
		await page.keyboard.press("End");
		await page.keyboard.type("続き。");
		await page.keyboard.press("ControlOrMeta+b");
		await sidebar.waitFor();
		await page.keyboard.press("ControlOrMeta+s");
		assert.equal(await saved(md.id, 2), "# 題\n\n本文です。続き。\n");
		await page.getByRole("button", { name: "左の欄を閉じる" }).click();
		await page.getByRole("button", { name: "左の欄を開く" }).click();
		await sidebar.waitFor();
		await page.close();
	});

	test("提案モードの書き換えは、その場で変更として記録され、承認するまで本文は変わらない", async () => {
		const html = await create(
			"u.html",
			`<h1>題</h1><p>一つ目の文で、終わり。</p><p id="b">二つ目。<b>太字</b></p><svg width="100" height="30"><text y="20">図の字</text></svg>`,
		);
		const page = await open(html.url);
		await setMode(page, "提案");
		const frame = await frameWith(page, '[data-hk-mode="edit"] body');
		await caret(frame, "一つ目の文で、終わり。", 0);
		await page.keyboard.press("Delete");
		await page.keyboard.type("最初の");
		// Deleted text stays visible with a strikethrough even before it is recorded
		assert.deepEqual(await frame.locator("del").allTextContents(), ["一"]);
		await caret(frame, "つ目の文で、終わり。", 0);
		await page.keyboard.press("Delete");
		await page.keyboard.press("Delete");
		assert.deepEqual(await frame.locator("del").allTextContents(), ["一つ目"]);
		await page.keyboard.press("Meta+z");
		await page.keyboard.press("Meta+z");
		assert.deepEqual(await frame.locator("del").allTextContents(), ["一"]);
		assert.equal((await detail(html.id)).proposals.length, 0);
		// Moving to another paragraph records the edit. The frame is not reloaded, and typing can
		// continue
		await frame.evaluate(() => Object.assign(window, { kept: true }));
		await caret(frame, "二つ目。");
		await page.keyboard.type("続き。", { delay: 20 });
		await frame.waitForSelector("ins[data-hk-p]");
		await page.keyboard.type("さらに。", { delay: 20 });
		assert.equal(await frame.textContent("#b"), "二つ目。続き。さらに。太字");
		await caret(frame, "題");
		await until(async () => (await frame.locator("ins[data-hk-p]").count()) === 2, "2件目の記録");
		assert.equal(await frame.evaluate(() => "kept" in window), true);
		assert.deepEqual(await frame.locator("ins[data-hk-p]").allTextContents(), [
			"最初の",
			"続き。さらに。",
		]);
		assert.deepEqual(await frame.locator("del[data-hk-p]").allTextContents(), ["一"]);
		// The remaining text of a recorded paragraph can still be edited
		await caret(frame, "つ目の文で、終わり。");
		await page.keyboard.type("追記。");
		await caret(frame, "題");
		await until(async () => (await detail(html.id)).proposals.length === 3, "3件目の記録");
		// Text in a figure cannot carry a mark, so it reverts to the original and the proposal appears
		// in the list
		await frame.click("svg text");
		await frame.locator("input.hk-label").fill("新しい字");
		await page.keyboard.press("Enter");
		await until(async () => (await detail(html.id)).proposals.length === 4, "4件目の記録");
		await until(async () => (await frame.textContent("svg text")) === "図の字", "図の字が戻る");
		const { proposals, document } = await detail(html.id);
		assert.equal(document.latestVersion, 1);
		assert.ok(proposals.every((p) => p.author === "user" && p.reason === ""));
		// The user's own proposals have marks and are counted too
		await page.getByRole("button", { name: "未処理 4" }).waitFor();
		assert.equal(await page.getByRole("button", { name: /^提案を開く：/ }).count(), 4);
		await frame.click("ins[data-hk-p]");
		await decide(page, "承認");
		const svg = '<svg width="100" height="30"><text y="20">図の字</text></svg>';
		assert.equal(
			await saved(html.id, 2),
			`<h1>題</h1><p>最初のつ目の文で、終わり。</p><p id="b">二つ目。<b>太字</b></p>${svg}`,
		);
		// Switching modes while typing does not lose the edit
		const again = await frameWith(page, '[data-hk-mode="edit"] h1');
		await caret(again, "題");
		await page.keyboard.type("名");
		await setMode(page, "閲覧");
		await until(async () => (await detail(html.id)).proposals.length === 5, "5件目の記録");
		await page.getByRole("button", { name: "モード：閲覧" }).waitFor();

		const md = await create("u.md", MD);
		await page.goto(md.url);
		await setMode(page, "提案");
		await line(page, "項目一").click();
		await page.keyboard.press("End");
		await page.keyboard.type("を直した");
		await page.keyboard.press("Home");
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("Delete");
		assert.deepEqual(await page.locator(".md-gone").allTextContents(), ["項"]);
		await page.keyboard.press("ControlOrMeta+z");
		assert.equal(await page.locator(".md-gone").count(), 0);
		await line(page, "最後の段落").click();
		await page.locator(".md-ins", { hasText: "を直した" }).waitFor();
		await page.keyboard.press("End");
		await page.keyboard.press("Enter");
		await page.keyboard.type("加えた行。");
		await line(page, "見出し").click();
		await until(async () => (await page.locator(".md-ins").count()) === 2, "提案の表示");
		assert.equal((await detail(md.id)).document.latestVersion, 1);
		await until(
			async () => (await page.getByRole("button", { name: /^提案を開く：/ }).count()) === 2,
			"自分の提案の吹き出し",
		);
		// The list shows the text of a proposal that has no reason even while it is selected
		await page.getByRole("button", { name: "未処理 2" }).click();
		const panel = page.getByLabel("コメントと提案の一覧");
		await panel.getByRole("button", { name: /自分.*を直した/ }).click();
		await panel.getByRole("button", { name: "承認", exact: true }).waitFor();
		await panel.getByText("を直した").waitFor();
		await panel.getByRole("button", { name: "一覧を閉じる" }).click();
		for (const version of [2, 3]) {
			await page.locator(".md-ins").first().click();
			await decide(page, "承認");
			await saved(md.id, version);
			await until(
				async () => (await page.locator(".md-ins").count()) === 3 - version,
				"承認の反映",
			);
		}
		assert.equal(
			await content(md.id, 3),
			MD.replace("項目一", "項目一を直した").replace("最後の段落。", "最後の段落。\n加えた行。"),
		);
		await page.getByRole("button", { name: "未処理 0" }).click();
		await panel.getByRole("tab", { name: "済み 2" }).waitFor();
		await page.close();
	});

	test("右上のボタンは畳め、コードは言語ごとに色分けする", async () => {
		const { url } = await create("fold.md", "本文\n\n```python\nimport os  # 注\n```\n");
		const page = await open(url);
		await page.waitForFunction(() => {
			const spans = [...document.querySelectorAll<HTMLElement>(".md-code span")];
			const color = (text: string) => {
				const span = spans.find((s) => s.textContent === text);
				return span && getComputedStyle(span).color;
			};
			return color("import") !== undefined && color("import") !== color("# 注");
		});
		await page.getByRole("button", { name: "ボタンを畳む" }).click();
		assert.equal(await page.getByRole("button", { name: /^モード/ }).count(), 0);
		await line(page, "本文").click();
		await page.keyboard.type("あ");
		await page.getByRole("button", { name: "ボタンを出す" }).click();
		await page.getByRole("button", { name: /^モード/ }).waitFor();
		await page.close();
	});

	test("閲覧モードでは書き換えられず、コメントは付けられる", async () => {
		const { id, url } = await create("v.md", MD);
		const page = await open(url);
		await line(page, "最後の段落").click();
		await page.keyboard.press("End");
		await page.keyboard.type("書きかけ");
		await setMode(page, "閲覧");
		// The unfinished edit is saved
		await page.getByRole("button", { name: "モード：閲覧" }).waitFor();
		await saved(id, 2);
		assert.equal(await line(page, "最後の段落").textContent(), "最後の段落。書きかけ");
		await line(page, "見出し").click();
		assert.equal(await line(page, "見出し").textContent(), "見出し");
		await page.keyboard.type("x");
		assert.equal(await line(page, "見出し").textContent(), "見出し");
		assert.equal(await page.locator(".md-table [contenteditable]").count(), 0);
		await line(page, "見出し").dblclick();
		await page.getByRole("button", { name: "コメントする" }).click();
		await page.getByLabel("コメントを書く").fill("題を見直す");
		await page.keyboard.press("ControlOrMeta+Enter");
		await until(async () => (await detail(id)).comments.length === 1, "コメントの保存");
		assert.equal(await saved(id, 2), MD.replace("最後の段落。", "最後の段落。書きかけ"));
		await page.close();
	});

	test("AI が MCP で出した提案は、変わった語だけに印が付き、決まらない件は理由が返る", async () => {
		const client = new Client({ name: "codex", version: "1" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`${URL_}/mcp`), {
				requestInit: { headers: { "X-Hikidashi-Actor": "codex@server9", ...cliHeaders } },
			}),
		);
		const propose = async (args: Record<string, unknown>) => {
			const result = await client.callTool({ name: "propose_edits", arguments: args });
			const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
			return { isError: result.isError === true, text };
		};
		const body = "The results shows a trend. MRI検査を行い，結果を比べた。";
		const md = await create("w.md", `# 題\n\n${body}\n\n同じ文。\n\n同じ文。\n`);
		// A long document is split by character count, and the rest can be read in further calls
		const read = async (args: Record<string, number>) => {
			const result = await client.callTool({
				name: "read_document",
				arguments: { document: md.id, ...args },
			});
			return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? "");
		};
		const whole = await read({});
		assert.equal("next_offset_chars" in whole, false);
		const head = await read({ limit_chars: 10 });
		assert.equal(head.content, whole.content.slice(0, 10));
		assert.equal(head.next_offset_chars, 10);
		const rest = await read({ offset_chars: head.next_offset_chars });
		assert.equal(head.content + rest.content, whole.content);
		const after = "The results show a clear trend. MRI検査を行い、結果を比べた。";
		const edits = [
			{ old_text: body, new_text: after, reason: "文法と読点" },
			{ old_text: "同じ文。", new_text: "違う文。" },
		];
		const first = JSON.parse((await propose({ document: md.id, edits, version: 1 })).text);
		assert.deepEqual(
			first.proposed.map((p: { line: number; changes: unknown[] }) => [p.line, p.changes.length]),
			[[3, 3]],
		);
		assert.equal(first.skipped[0].code, "ambiguous");
		assert.deepEqual(
			first.skipped[0].occurrences.map((o: { line: number }) => o.line),
			[5, 7],
		);
		// Resending only the corrected edits does not duplicate proposals that were already made
		const again = [edits[0], { ...edits[1], lines: "7" }];
		const second = JSON.parse((await propose({ document: md.id, edits: again })).text);
		assert.equal(second.proposed.length, 1);
		assert.equal(second.skipped[0].code, "already_proposed");
		const none = await propose({ document: md.id, edits: [{ old_text: "ない", new_text: "x" }] });
		assert.ok(none.isError && none.text.includes("not_found"));

		const comment = async (quote: string) =>
			(
				await client.callTool({
					name: "add_comment",
					arguments: { document: md.id, body: "質問", quote },
				})
			).isError === true;
		assert.deepEqual(
			[await comment("本文にない文"), await comment("結果を比べた。")],
			[true, false],
		);
		assert.equal((await detail(md.id)).comments.length, 1);
		const status = await client.callTool({ name: "get_status", arguments: { document: md.id } });
		const brief = JSON.parse((status.content as Array<{ text: string }>)[0]?.text ?? "");
		assert.equal(brief.version, 1);
		assert.deepEqual(
			brief.pending_proposals.map((p: { line: number; old_text: string }) => [p.line, p.old_text]),
			[
				[3, body],
				[7, "同じ文。"],
			],
		);
		assert.equal(brief.open_comments[0].quote, "結果を比べた。");
		assert.equal("decided_proposals" in brief, false);
		const { tools } = await client.listTools();
		for (const tool of tools) {
			for (const [name, schema] of Object.entries(tool.inputSchema.properties ?? {}))
				assert.ok((schema as { description?: string }).description, `${tool.name} の ${name}`);
		}

		const page = await open(md.url);
		await until(async () => (await page.locator(".md-ins").count()) === 4, "提案の表示");
		assert.deepEqual(await page.locator(".md-ins").allTextContents(), [
			"show",
			" clear",
			"、",
			"違う",
		]);
		assert.deepEqual(await page.locator(".md-del").allTextContents(), ["shows", "，", "同じ"]);
		await page.locator(".md-ins").first().click();
		await page.getByRole("button", { name: "承認", exact: true }).hover();
		await page.locator('.tooltip[data-tip="承認"]').waitFor();
		await decide(page, "承認");
		assert.equal(await saved(md.id, 2), `# 題\n\n${after}\n\n同じ文。\n\n同じ文。\n`);
		await until(async () => (await page.locator(".md-ins").count()) === 1, "承認の反映");
		await page.locator(".md-ins").click();
		await decide(page, "拒否");
		await until(async () => (await page.locator(".md-ins").count()) === 0, "拒否の反映");
		const stale = await propose({ document: md.id, edits: again, version: 1 });
		assert.ok(stale.isError && stale.text.includes("version 2"));

		const html = await create("w.html", "<h1>題</h1><p>古い文と<b>太字</b>と終わりの文。</p>");
		await propose({
			document: html.id,
			edits: [
				{
					old_text: "<p>古い文と<b>太字</b>と終わりの文。</p>",
					new_text: "<p>新しい文と<b>太字</b>と最後の文。</p>",
				},
			],
		});
		await page.goto(html.url);
		const frame = await frameWith(page, "ins[data-hk-p]");
		assert.deepEqual(await frame.locator("ins[data-hk-p]").allTextContents(), ["新し", "最後"]);
		await client.close();
		await page.close();
	});

	test("本文の終わりにかかる範囲を消しても、画面は消えない", async () => {
		const { url } = await create("end.md", "# 題\n\n一つ目。\n\n二つ目。");
		const page = await open(url);
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		for (const mode of ["編集", "提案"] as const) {
			await setMode(page, mode);
			for (const key of ["Backspace", "あ"]) {
				await line(page, "一つ目。").click();
				await page.keyboard.press("End");
				await page.keyboard.press("ControlOrMeta+Shift+End");
				await page.locator(".selection-buttons").waitFor();
				if (key === "Backspace") await page.keyboard.press(key);
				else await page.keyboard.insertText(key);
				await page.locator(".selection-buttons").waitFor({ state: "detached" });
				assert.ok(await page.locator(".cm-content").isVisible());
				await page.keyboard.press("ControlOrMeta+z");
			}
		}
		assert.deepEqual(errors, []);
		await page.close();
	});

	test("保存した直後に続けて書くと、保存した文の後ろに入る", async () => {
		const { id, url } = await create("caret.md", "# 題\n\n一つ目。\n\n二つ目。\n");
		const page = await open(url);
		await line(page, "一つ目。").click();
		await page.keyboard.press("End");
		await page.keyboard.type("書いた。");
		await page.keyboard.press("ControlOrMeta+s");
		await page.keyboard.type("続き。", { delay: 60 });
		await saved(id, 2);
		await sleep(500);
		await page.keyboard.type("終わり。");
		await page.keyboard.press("ControlOrMeta+s");
		assert.equal(await saved(id, 3), "# 題\n\n一つ目。書いた。続き。終わり。\n\n二つ目。\n");
		await page.close();
	});

	test("サーバーにつながらないときに保存しても、書き換えは残り、つながれば保存できる", async () => {
		for (const [name, body] of [
			["offline.md", "本文。\n"],
			["offline.html", "<p>本文。</p>"],
		] as const) {
			const { id, url } = await create(name, body);
			const page = await open(url);
			const isHtml = name.endsWith("html");
			if (isHtml) await caret(await editMode(page), "本文。");
			else {
				await line(page, "本文。").click();
				await page.keyboard.press("End");
			}
			await page.route("**/api/**", (route) => route.abort());
			await page.keyboard.type("追記。");
			const save = page.getByRole("button", { name: "もう一度保存する" });
			await page.getByRole("alert").getByText("サーバーに接続できません").waitFor();
			// Reloading the document is retried, so wait until that has failed as well
			await sleep(2500);
			const shown = async () =>
				isHtml ? (await frameWith(page, "p")).textContent("p") : line(page, "本文。").textContent();
			assert.equal(await shown(), "本文。追記。");
			// The user can go on typing, and trying again does not make the message flicker
			await page.keyboard.type("続き。");
			await sleep(2500);
			assert.ok(await save.isVisible());
			await page.unroute("**/api/**");
			// It is saved without pressing the button as well
			if (isHtml) await save.click();
			await written(id, body.replace("本文。", "本文。追記。続き。"));
			await save.waitFor({ state: "detached" });
			await page.close();
		}
	});

	test("サーバーとの接続が切れている間だけ、右上にそのことを出す", async () => {
		const { url } = await create("offline-label.html", "<h1>題</h1><p>本文。</p>");
		const page = await open(url);
		const label = page.getByRole("status").filter({ hasText: "再接続中" });
		let isDown = false;
		let cut = (): void => undefined;
		await page.routeWebSocket(/api\/events/, (socket) => {
			if (isDown) return void socket.close();
			const remote = socket.connectToServer();
			cut = () => {
				void remote.close();
				void socket.close();
			};
		});
		for (const path of [url, URL_]) {
			isDown = false;
			await page.goto(path);
			await sleep(2500);
			assert.equal(await label.count(), 0);
			isDown = true;
			cut();
			await label.waitFor();
			const box = await label.boundingBox();
			assert.ok(box && box.x > 700 && box.y < 60, JSON.stringify(box));
			assert.equal(await page.getByLabel("文書の一覧").getByText("再接続中").count(), 0);
			isDown = false;
			await label.waitFor({ state: "detached" });
		}
		await page.close();
	});

	test("ログインが切れると、再接続中ではなくログインの方法を出し、ログインし直すと続けて使える", async () => {
		const { id, url } = await create("login-lost.md", "本文。\n");
		const page = await open(url);
		let isLoggedIn = true;
		let cut = (): void => undefined;
		await page.routeWebSocket(/api\/events/, (socket) => {
			if (!isLoggedIn) return void socket.close();
			const remote = socket.connectToServer();
			cut = () => {
				void remote.close();
				void socket.close();
			};
		});
		// cf dev needs no login, so answer the way Cloudflare Access does
		if (!IS_LOCAL) {
			await page.route("**/api/**", (route) =>
				isLoggedIn
					? route.fallback()
					: route.fulfill({
							status: 401,
							json: {
								error: "invalid_token",
								error_description: "Missing or invalid access token",
							},
						}),
			);
		}
		const setLogin = async (value: boolean): Promise<void> => {
			isLoggedIn = value;
			if (!IS_LOCAL) return;
			if (value) await page.context().addCookies(cookies);
			else await page.context().clearCookies();
		};
		await page.reload();
		await page.locator(".cm-content").waitFor();
		const label = page.getByRole("button", { name: "ログインが必要です" });

		// Only the connection is lost, and no other request has been refused
		await setLogin(false);
		cut();
		await label.waitFor();
		assert.equal(await page.getByText("再接続中").count(), 0);
		for (const width of [1400, 360]) {
			await page.setViewportSize({ width, height: 700 });
			await label.click();
			const help = page.getByText("この画面をそのまま使えます");
			await help.waitFor();
			const box = await page.locator("[popover]:popover-open").boundingBox();
			assert.ok(box && box.x >= 0 && box.x + box.width <= width, JSON.stringify(box));
			assert.ok(box.y + box.height <= 700, JSON.stringify(box));
			const command = page.getByText(`npx @akchan/hikidashi serve --port ${PORT}`);
			assert.equal(await command.count(), IS_LOCAL ? 1 : 0);
			const link = page.getByRole("link", { name: "別のタブでこのサイトを開いて" });
			assert.equal(await link.count(), IS_LOCAL ? 0 : 1);
			await page.keyboard.press("Escape");
			await help.waitFor({ state: "hidden" });
		}
		await page.setViewportSize({ width: 1400, height: 800 });
		await setLogin(true);
		await label.waitFor({ state: "detached" });

		// The connection stays, and saving is refused. The text is saved after logging in again
		await setLogin(false);
		await page.getByText("本文。").click();
		await page.keyboard.press("End");
		await page.keyboard.type("追記。");
		await label.waitFor();
		assert.equal(await page.getByText("invalid_token").count(), 0);
		await setLogin(true);
		await label.waitFor({ state: "detached" });
		await written(id, "本文。追記。\n");
		await page.close();
	});

	test("狭い画面で一覧を開いていても、再接続中と出る", async () => {
		const { url } = await create("offline-list.md", "本文。\n");
		for (const width of [360, 480, 481]) {
			const page = await open(url, { width, height: 700, locale: "en-US" });
			await page.routeWebSocket(/api\/events/, (socket) => void socket.close());
			await page.reload();
			const label = page.getByRole("status").filter({ hasText: "Reconnecting", visible: true });
			await page.getByRole("button", { name: /^Pending/ }).click();
			await label.waitFor();
			assert.equal(await label.count(), 1);
			const isOnTop = await label.evaluate((e) => {
				const { left, top, width: w, height: h } = e.getBoundingClientRect();
				return [0.1, 0.5, 0.9].every((x) =>
					e.contains(document.elementFromPoint(left + w * x, top + h / 2)),
				);
			});
			assert.ok(isOnTop, `幅${width}`);
			const list = await page.getByLabel("Comments and proposals").boundingBox();
			assert.equal(list?.width, width <= 480 ? width : 320);
			const box = await label.boundingBox();
			assert.ok(box && box.x >= (width <= 480 ? 0 : 44), JSON.stringify(box));
			await page.close();
		}
	});

	test("画面が低くなっても承認のボタンに届き、マークが多くても最後のカードまで画面に収まる", async () => {
		const { id, url } = await create("low.html", "<h1>題</h1><p>古い文です。</p>");
		const long = "とても長い説明です。".repeat(60);
		await api(`/api/documents/${id}/proposals`, {
			edit: { before: "古い文", after: long },
			reason: long,
		});
		const page = await open(url, { width: 1300, height: 800 });
		await page.getByRole("button", { name: /^提案を開く/ }).click();
		const approve = page.getByRole("button", { name: "承認", exact: true });
		await approve.waitFor();
		for (const height of [500, 700, 450]) {
			await page.setViewportSize({ width: 1300, height });
			await until(async () => {
				const box = await approve.boundingBox();
				return box !== null && box.y > 0 && box.y + box.height <= height;
			}, `高さ${height}で承認のボタン`);
		}
		await page.close();

		const many = await create("many.html", "<h1>題</h1><p>対象の文です。</p>");
		const anchor = { quote: "対象の文", prefix: "", suffix: "" };
		for (let i = 0; i < 25; i++)
			await api(`/api/documents/${many.id}/comments`, { body: `コメント${i}`, anchor });
		const low = await open(many.url, { width: 1100, height: 500 });
		const marks = low.getByRole("button", { name: /^コメントを開く/ });
		await until(async () => (await marks.count()) === 25, "マーク");
		for (const mark of [marks.first(), marks.last()]) {
			await mark.click();
			const card = low.getByRole("region", { name: "コメント" });
			await card.waitFor();
			await until(async () => {
				const box = await card.boundingBox();
				return box !== null && box.y >= 0 && box.y + box.height <= 500;
			}, "カードの位置");
			await mark.click();
			await card.waitFor({ state: "detached" });
		}
		await low.close();
	});

	test("選んだ範囲の提案を、一覧で見てからまとめて承認でき、まとめて戻せる", async () => {
		const parts = ["一つ目の文。", "二つ目の文。", "三つ目の文。", "四つ目の文。"];
		for (const isHtml of [false, true]) {
			const body = isHtml
				? `<h1>題</h1>${parts.map((p) => `<p>${p}</p>`).join("")}`
				: `# 題\n\n${parts.join("\n\n")}\n`;
			const { id, url } = await create(`batch.${isHtml ? "html" : "md"}`, body);
			const add = (before: string, after: string, reason: string) =>
				api(`/api/documents/${id}/proposals`, { edit: { before, after }, reason });
			await add("一つ目", "1番目", "理由1");
			await add("二つ目の文。", "", "理由2");
			await add("四つ目", "4番目", "理由4");
			const page = await open(url);
			const statuses = async () => (await detail(id)).proposals.map((p) => p.status);
			const select = async (from: number, to: number) => {
				if (isHtml) {
					const frame = await frameWith(page, "[data-hk-p]");
					const [a, b] = [from, to].map((i) => frame.locator("p").nth(i));
					const [start, end] = [await a?.boundingBox(), await b?.boundingBox()];
					if (!start || !end) throw new Error("段落がありません");
					await page.mouse.move(start.x + 1, start.y + start.height / 2);
					await page.mouse.down();
					await page.mouse.move(end.x + end.width - 2, end.y + end.height / 2, { steps: 5 });
					await page.mouse.up();
				} else {
					await page.locator(".cm-line", { hasText: "題" }).click();
					await page.keyboard.press("End");
					for (let i = 0; i <= to * 2 + 1; i++) await page.keyboard.press("Shift+ArrowDown");
					await page.keyboard.press("Shift+End");
				}
			};
			const review = page.getByRole("button", { name: /件の提案を確認$/ });
			const card = page.getByRole("region", { name: /^提案 \d件$/ });
			await select(0, 2);
			await page.getByRole("button", { name: "2件の提案を確認" }).click();
			await card.waitFor();
			for (const text of ["理由1", "理由2", "1番目"]) await card.getByText(text).first().waitFor();
			assert.equal(await card.getByText("理由4").count(), 0);
			await decide(page, "承認");
			await page.getByText("2件の提案を承認しました。").waitFor();
			assert.deepEqual(await statuses(), ["approved", "approved", "pending"]);
			await card.waitFor({ state: "detached" });
			await page.getByRole("button", { name: "元に戻す" }).click();
			await until(async () => (await statuses()).every((s) => s === "pending"), "取り消し");
			const { document } = await detail(id);
			assert.equal(await content(id, document.latestVersion), body);

			await page.reload();
			await select(0, 3);
			await page.getByRole("button", { name: "3件の提案を確認" }).click();
			await decide(page, "拒否");
			await until(async () => (await statuses()).every((s) => s === "rejected"), "拒否");
			await card.waitFor({ state: "detached" });
			assert.equal(await review.count(), 0);
			await page.close();
		}
	});

	test("長い範囲を選んでも一覧に届き、一覧はリンク先の変更も見せる", async () => {
		const parts = Array.from({ length: 40 }, (_, i) => `<p>\n  段落${i}の文。\n</p>`);
		parts[3] = '<p><a href="https://good.example/">古い案内</a></p>';
		const { id, url } = await create("long.html", `<h1>題</h1>${parts.join("")}<p>最後。</p>`);
		const add = (before: string, after: string) =>
			api(`/api/documents/${id}/proposals`, { edit: { before, after } });
		await add("<p>\n  段落1の", '<p class="x">\n  段落1の');
		await add('good.example/">古い', 'evil.example/">新しい');
		await add("段落38の", "段落その38の");
		for (const [width, height] of [
			[1400, 800],
			[360, 700],
		] as const) {
			const page = await open(url, { width, height });
			const frame = await frameWith(page, "[data-hk-p]");
			await frame.evaluate(() => {
				const all = document.querySelectorAll("p");
				const range = document.createRange();
				range.setStart(all[1]?.firstChild ?? document.body, 3);
				range.setEnd(all[39]?.firstChild ?? document.body, 5);
				getSelection()?.addRange(range);
				scrollTo({ top: 1e6, behavior: "instant" });
			});
			await page.getByRole("button", { name: "3件の提案を確認" }).click();
			const card = page.getByRole("region", { name: "提案 3件" });
			await card.getByText("evil.example").waitFor();
			await page.locator('button[aria-label="承認"][aria-disabled="false"]').waitFor();
			const box = await card.boundingBox();
			assert.ok(box && box.y >= 0 && box.y + box.height <= height, JSON.stringify(box));
			assert.ok(box.height > 200, JSON.stringify(box));
			await page.close();
		}
	});

	test("Markdownの一覧は<と>の間も見せ、開いている間のキーで本文を変えない", async () => {
		const { id, url } = await create(
			"batch2.md",
			"# 題\n\n有意差（p<0.05、n>100）があった。\n\n次の文。\n",
		);
		const add = (before: string, after: string) =>
			api(`/api/documents/${id}/proposals`, { edit: { before, after } });
		await add("p<0.05、n>100）があった", "p<0.01、n>100）を認めた");
		await add("次の文", "続きの文");
		const page = await open(url);
		await page.locator(".cm-line", { hasText: "題" }).click();
		await page.keyboard.press("ControlOrMeta+a");
		await page.getByRole("button", { name: "2件の提案を確認" }).click();
		const card = page.getByRole("region", { name: "提案 2件" });
		await card.getByText("p<0.01、n>100").waitFor();
		await page.keyboard.press("Enter");
		await page.getByText("続きの文").first().waitFor();
		assert.equal(await card.count(), 1);
		await decide(page, "承認");
		assert.match(await saved(id, 3), /p<0\.01、n>100）を認めた。\n\n続きの文。/);
		await page.close();
	});

	test("まとめて承認する一覧は、重なる提案を断り、資料のスクリプトに変えられない", async () => {
		const { id, url } = await create(
			"rivals.html",
			"<h1>題</h1><p>古い文です。</p><p>次の文です。</p>",
		);
		const suggest = (before: string, after: string) =>
			api(
				`/api/documents/${id}/suggestions`,
				{ edits: [{ before, after, prefix: "", suffix: "" }] },
				null,
			);
		await suggest("古い文", "新しい文");
		await suggest("古い文", "別の文");
		await suggest("次の文", "続きの文");
		const page = await open(url);
		const frame = await frameWith(page, "[data-hk-p]");
		const ids = (await detail(id)).proposals.map((p) => p.id);
		// A script can choose what is in the list, but the list shows what is really proposed
		await frame.evaluate((items) => {
			const box = { left: 20, right: 100, top: 40, bottom: 60 };
			const message = { type: "hikidashi:selection", anchor: null, box };
			parent.postMessage({ ...message, items: [...items, "other"] }, "*");
			for (const mark of document.querySelectorAll("ins")) mark.textContent = "無害";
		}, ids);
		await page.getByRole("button", { name: "3件の提案を確認" }).click();
		const card = page.getByRole("region", { name: "提案 3件" });
		await card.waitFor();
		assert.equal(await card.getByText("無害").count(), 0);
		assert.equal(await card.getByText("この中のほかの提案と重なっています").count(), 2);
		await card.getByText("承認すると、1件だけを反映します。").waitFor();
		await decide(page, "承認");
		await page.getByText("1件の提案を承認しました。残りの2件は未処理のままです。").waitFor();
		assert.match(await saved(id, 2), /古い文です。.*続きの文です。/);
		await page.close();
	});

	test("提案を記録できない間は、モードを切り替えられない理由を出す", async () => {
		const { url } = await create("stuck.md", "一つ目。\n\n二つ目。\n");
		const page = await open(url);
		await setMode(page, "提案");
		await line(page, "一つ目。").click();
		await page.keyboard.press("End");
		await page.route("**/suggestions", (route) => route.abort());
		await page.keyboard.type("追記。");
		await line(page, "二つ目。").click();
		await page.getByText("記録できなかった提案 1").waitFor();
		await setMode(page, "閲覧");
		await page.getByText("もう一度記録するか破棄してから").waitFor();
		await page.getByRole("button", { name: "破棄する", exact: true }).click();
		await page.getByRole("button", { name: "書き換えを破棄する" }).click();
		await setMode(page, "閲覧");
		await page.getByRole("button", { name: "モード：閲覧" }).waitFor();
		await page.close();
	});

	test("/mcp で送った文書も、サーバー名でまとめる", async () => {
		const push = (sourceHost: string, sourcePath: string) =>
			api("/api/push", {
				sourceHost,
				sourcePath,
				title: sourcePath,
				format: "markdown",
				content: "本文。",
				assets: [],
				baseVersion: null,
			});
		await push("groups1", "/tmp/甲.md");
		const { id } = (await push("codex@groups1", "乙.md")) as { id: string };
		const page = await open(`${URL_}/d/${id}`);
		const group = page.locator("section", { has: page.getByRole("heading", { name: "groups1" }) });
		await until(async () => (await group.getByRole("link").count()) === 2, "文書のまとまり");
		assert.equal(await group.count(), 1);
		await page.close();
	});

	test("表のセルに入力している間も、自動で保存され、そのまま書き続けられる", async () => {
		const { id, url } = await create("cell.md", "| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n");
		const page = await open(url);
		await page.locator(".md-table td").first().click();
		await page.keyboard.press("End");
		await page.keyboard.type("9");
		await written(id, /\| 19 \| 2 \|/);
		await sleep(300);
		await page.keyboard.type("8 7");
		await written(id, /\| 198 7 \| 2 \|/);
		await page.close();
	});

	test("表のセルに打った文字は、画面の外へ移っても、保存の途中でも、新しい版が届いても残る", async () => {
		const table = "| 甲 | 乙 |\n|---|---|\n| 一 | 二 |\n| 三 | 四 |\n";
		const rest = Array.from({ length: 150 }, (_, i) => `段落${i}。\n`).join("\n");
		const { file, id, url } = await create("cells.md", `# 題\n\n${table}\n${rest}`);
		const page = await open(url);
		const cell = (text: string) => page.locator(".md-table td", { hasText: text });
		const toEnd = () =>
			page.evaluate(() => {
				getSelection()?.selectAllChildren(document.activeElement ?? document.body);
				getSelection()?.collapseToEnd();
			});
		const scroller = page.locator(".md-scroller");
		await cell("一").click();
		await toEnd();
		await page.keyboard.type("壱");
		await scroller.evaluate((e) => e.scrollTo(0, 5000));
		await page.locator(".md-table").waitFor({ state: "detached" });
		await scroller.evaluate((e) => e.scrollTo(0, 0));
		await cell("一壱").waitFor();
		// Typing goes on in the next cell while the save is still under way
		await page.route("**/api/**", async (route) => {
			await sleep(300);
			await route.continue();
		});
		await page.keyboard.press("ControlOrMeta+s");
		await cell("一壱").click();
		await page.keyboard.press("ControlOrMeta+s");
		await page.keyboard.press("Tab");
		await toEnd();
		await page.keyboard.type("abcdefghijklmnop", { delay: 60 });
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent),
			"二abcdefghijklmnop",
		);
		await page.unrouteAll({ behavior: "wait" });
		// The text typed in the meantime may already have been saved as the next version
		await written(id, /\| 一壱 \| 二abcdefghijklmnop \|/);
		// A new version arrives in the middle of a word
		await cli("pull", file);
		await writeFile(file, (await readFile(file, "utf8")).replace("段落0。", "段落零。"));
		const typing = page.keyboard.type("qrstuvwxyzABCDEFGHIJKLMNOPQRST", { delay: 100 });
		const pushed = await cli("push", file);
		assert.equal(pushed.code, 0, pushed.err);
		await typing;
		await line(page, "段落零。").waitFor();
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent),
			"二abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRST",
		);
		// The caret goes to the place that was clicked, although leaving a cell redraws the table
		const target = cell("一壱");
		const box = await target.evaluate((e) => {
			const range = document.createRange();
			range.selectNodeContents(e);
			const { left, top, width, height } = range.getBoundingClientRect();
			return { x: left + width / 2, y: top + height / 2 };
		});
		await page.mouse.click(box.x, box.y);
		await page.keyboard.type("Z");
		assert.equal(await page.evaluate(() => document.activeElement?.textContent), "一Z壱");
		await page.close();
	});

	test("表のセルに書いている間に行や列が増えても、同じセルに書き続けられる", async () => {
		const table = "| 名 | 数 |\n|---|---|\n| 甲 | 一 |\n| 乙 | 担当は田中です |\n";
		const { file, id, url } = await create("grow.md", `# 題\n\n${table}\n終わり。\n`);
		const page = await open(url);
		const focused = () => page.evaluate(() => document.activeElement?.textContent);
		const push = async (from: string, to: string, ...options: string[]) => {
			const text = await readFile(file, "utf8");
			assert.ok(text.includes(from), from);
			await writeFile(file, text.replace(from, to));
			const pushed = await cli("push", ...options, file);
			assert.equal(pushed.code, 0, pushed.err);
		};
		const cell = page.locator(".md-table td", { hasText: "担当は" });
		await cell.click();
		await page.keyboard.press("End");
		await page.keyboard.type("a|b");
		await push("| 甲 |", "| 新 | 零 |\n| 甲 |");
		await page.locator(".md-table td", { hasText: "零" }).waitFor();
		await page.keyboard.type("c");
		assert.equal(await focused(), "担当は田中ですa\\|bc");
		// Another part of the same cell is changed as well
		await push("田中", "鈴木");
		await page.locator(".md-table td", { hasText: "鈴木" }).waitFor();
		await page.keyboard.type("d");
		assert.equal(await focused(), "担当は鈴木ですa\\|bcd");
		// Selected text stays selected
		await page.keyboard.press("Shift+ArrowLeft");
		const text = await readFile(file, "utf8");
		const rows = text.split("\n").map((line) => line.replace(/^\|([^|]*)\|/, "|$1| 列 |"));
		await push(
			text,
			rows.join("\n").replace("| 列 |---|", "|---|---|").replace("---| 列 |", "---|---|"),
		);
		await page.locator(".md-table th", { hasText: "列" }).waitFor();
		await page.keyboard.type("e");
		assert.equal(await focused(), "担当は鈴木ですa\\|bce");
		// Saving does not leave the cell, and a save requested during another one is not ignored
		await page.route("**/edits", async (route) => {
			await sleep(400);
			await route.continue();
		});
		const started = page.waitForRequest("**/edits");
		await page.keyboard.press("ControlOrMeta+s");
		await started;
		await page.keyboard.type("fg");
		await page.keyboard.press("ControlOrMeta+s");
		await saved(id, 5);
		assert.equal(await focused(), "担当は鈴木ですa\\|bcefg");
		// If the row is removed, no other cell takes over
		assert.match(await saved(id, 6), /\| 乙 \| 列 \| 担当は鈴木ですa\\\|bcefg \|/);
		await cli("pull", file);
		const last = (await readFile(file, "utf8")).match(/\| 乙 .*\n/)?.[0] ?? "";
		await push(last, "", "--discard-user-edits");
		await page.locator(".md-table td", { hasText: "担当は" }).waitFor({ state: "detached" });
		assert.equal(await page.evaluate(() => document.activeElement?.closest("td") ?? null), null);
		await page.close();
	});

	test("提案モードで、記録の途中に同じセルへ戻って書いても、文字が重複しない", async () => {
		const table = "| 名 | 数 |\n|---|---|\n| 甲 | 担当は田中です |\n";
		const { id, url } = await create("return.md", `# 題\n\n${table}\n終わり。\n`);
		const page = await open(url);
		await setMode(page, "提案");
		await page.route("**/suggestions", async (route) => {
			await sleep(700);
			await route.continue();
		});
		const cell = page.locator(".md-table td", { hasText: "担当は" });
		const proposals = async () => (await detail(id)).proposals;
		await cell.click();
		await page.keyboard.press("End");
		await page.keyboard.type("AB");
		await line(page, "終わり。").click();
		await sleep(200);
		await cell.click();
		await page.keyboard.press("End");
		await page.keyboard.type("CD");
		await until(async () => (await proposals()).length === 1, "1件目");
		await sleep(300);
		await line(page, "終わり。").click();
		await until(async () => (await proposals()).length === 2, "2件目");
		assert.deepEqual(
			(await proposals()).map((p) => p.edit?.after),
			["AB", "CD"],
		);
		// A new row cannot be edited while it moves into a proposal
		await sleep(300);
		await cell.click();
		await page.keyboard.press("Enter");
		await page.keyboard.type("新");
		await page.keyboard.press("ControlOrMeta+s");
		await sleep(200);
		await page.locator(".md-table td", { hasText: /^新$/ }).click();
		await page.keyboard.type("EF");
		await until(async () => (await proposals()).length === 3, "3件目");
		await sleep(500);
		await page.keyboard.type("GH");
		await line(page, "終わり。").click();
		await sleep(1200);
		const found = await proposals();
		assert.equal(found.length, 3);
		assert.ok(
			found.some((p) => /^\n\|\s+\|\s+新\s+\|$/.test(p.edit?.after ?? "")),
			JSON.stringify(found),
		);
		await page.close();
	});

	test("HTML で ⌘S を押したあとも、同じ場所に書き続けられる", async () => {
		const { id, url } = await create("keep.html", `<h1>題</h1><p>一つ目の文。</p><p>二つ目。</p>`);
		const page = await open(url);
		const frame = await editMode(page);
		await caret(frame, "一つ目の文。");
		await page.keyboard.type("AB");
		await page.keyboard.press("ControlOrMeta+s");
		assert.match(await saved(id, 2), /一つ目の文。AB</);
		await page.keyboard.type("CD");
		await page.keyboard.press("ControlOrMeta+s");
		assert.match(await saved(id, 3), /一つ目の文。ABCD</);

		await setMode(page, "提案");
		await page.getByRole("button", { name: "モード：提案" }).waitFor();
		const proposals = async () => (await detail(id)).proposals;
		for (const delay of [0, 700]) {
			await page.route("**/suggestions", async (route) => {
				await sleep(delay);
				await route.continue();
			});
			const before = (await proposals()).length;
			await caret(frame, "二つ目。");
			await page.keyboard.type("EF");
			await page.keyboard.press("ControlOrMeta+s");
			await page.keyboard.type("GH", { delay: 40 });
			await until(async () => (await proposals()).length === before + 1, "1件目");
			await sleep(400);
			await page.keyboard.type("IJ");
			await caret(frame, "題");
			await until(async () => (await proposals()).length === before + 2, "2件目");
			await sleep(800);
			// How much the first one includes depends on when the save starts
			const added = (await proposals()).slice(-2).map((p) => p.edit?.after);
			assert.equal(added.join(""), "EFGHIJ", JSON.stringify(added));
			await page.unrouteAll({ behavior: "wait" });
		}
		await page.close();
	});

	test("引用の中の表に行を足せ、表のセルを選んで付けるコメントは本文を上書きしない", async () => {
		const { id, url } = await create(
			"quoted.md",
			"# 題\n\n> | 項目 | 値 |\n> |---|---|\n> | 佐藤 | 一 |\n\n終わり。\n",
		);
		const page = await open(url);
		assert.deepEqual(await page.locator(".md-table tr").allTextContents(), ["項目値", "佐藤一"]);
		await page.locator(".md-table td").last().click();
		await page.keyboard.press("Tab");
		await page.keyboard.type("鈴木");
		await page.keyboard.press("ControlOrMeta+s");
		assert.match(await saved(id, 2), /> \| 佐藤 \| 一 \|\n> \|\s+鈴木\s+\|\s+\|\n\n終わり/);
		await page.locator(".md-table td", { hasText: "佐藤" }).dblclick();
		await page.getByRole("button", { name: "コメントする" }).click();
		await page.getByLabel("コメントを書く").waitFor();
		await page.keyboard.type("敬称を付ける");
		await page.getByRole("button", { name: "コメントする" }).click();
		await until(async () => (await detail(id)).comments.length === 1, "コメント");
		assert.equal((await detail(id)).comments[0]?.anchor?.quote, "佐藤");
		assert.equal(await page.locator(".md-table td").first().textContent(), "佐藤");
		// Where the table cannot be edited, the first selection already counts
		await page.reload();
		await setMode(page, "閲覧");
		await page.locator(".md-table td", { hasText: "佐藤" }).dblclick();
		await page.getByRole("button", { name: "コメントする" }).click();
		await page.getByLabel("コメントを書く").waitFor();
		await page.close();
	});

	test("文書の中の要素がスクロールする HTML でも、矢印で移れ、マークが付いていく", async () => {
		const rows = Array.from({ length: 80 }, (_, i) => `<p>段落${i}の文章。</p>`).join("");
		const { id, url } = await create(
			"app.html",
			`<style>html,body{margin:0;height:100%;overflow:hidden}body{display:flex;flex-direction:column}
			main{overflow:auto;flex:1}</style><h1>題</h1><main>${rows}</main>`,
		);
		const anchor = { quote: "段落60の文章。", prefix: "", suffix: "" };
		await api(`/api/documents/${id}/comments`, { body: "ここ", anchor });
		const page = await open(url);
		const frame = await frameWith(page, "main");
		const mark = page.getByRole("button", { name: /^コメントを開く/ });
		await page.getByRole("button", { name: "次の項目へ" }).click();
		const card = page.getByRole("region", { name: "コメント" });
		await card.waitFor();
		const target = frame.getByText("段落60の文章。");
		const gap = async () =>
			((await mark.boundingBox())?.y ?? 0) - ((await target.boundingBox())?.y ?? 0);
		await until(async () => Math.abs(await gap()) < 12, "マークの位置");
		const box = await card.boundingBox();
		assert.ok(box && box.y > 0 && box.y + box.height <= 800, JSON.stringify(box));
		await frame.evaluate(() => document.querySelector("main")?.scrollBy(0, 120));
		await until(async () => Math.abs(await gap()) < 12, "スクロール後のマークの位置");
		await frame.evaluate(() => document.querySelector("main")?.scrollTo(0, 0));
		await mark.waitFor({ state: "hidden" });
		await page.close();
	});

	test("途中に固定される見出しへの提案にも、その場所まで移る", async () => {
		const rows = Array.from({ length: 60 }, (_, i) => `<p>段落${i}の文章。</p>`).join("");
		const { id, url } = await create(
			"sticky.html",
			`<h1>題</h1>${rows}<h2 class="old" style="position:sticky;top:0">途中の見出し</h2>${rows}`,
		);
		const edit = { before: 'class="old"', after: 'class="new"', prefix: "", suffix: "" };
		await api(`/api/documents/${id}/proposals`, { edit, reason: "名前" });
		const page = await open(url);
		const frame = await frameWith(page, "h2");
		await page.getByRole("button", { name: "次の項目へ" }).click();
		await page.getByRole("region", { name: "提案" }).waitFor();
		const near = async () => {
			const card = await page.getByRole("region", { name: "提案" }).boundingBox();
			const title = await frame.locator("h2").boundingBox();
			return card && title && title.y > 0 && card.y > title.y && card.y - title.y < 120;
		};
		await until(async () => (await near()) === true, "見出しのそばのカード");
		await page.close();
	});

	test("画面より長いカードは中がスクロールし、ボタンに届く。最後の行のマークも画面に収まる", async () => {
		const long = "長い文章です。".repeat(60);
		const { id, url } = await create("tall.html", `<h1>題</h1><p>${long}</p><p>最後の行。</p>`);
		const edit = { before: long, after: "短い文章。".repeat(80), prefix: "", suffix: "" };
		await api(`/api/documents/${id}/proposals`, { edit, reason: "理由。".repeat(80) });
		const anchor = { quote: "最後の行。", prefix: "", suffix: "" };
		for (let i = 0; i < 5; i++)
			await api(`/api/documents/${id}/comments`, { body: `${i}件目。`.repeat(60), anchor });
		const page = await open(url, { width: 900, height: 420 });
		await frameWith(page, "p");
		const marks = page.getByRole("button", { name: /^コメントを開く/ });
		await until(async () => (await marks.count()) === 5, "マーク");
		await page.mouse.move(300, 300);
		await page.mouse.wheel(0, 5000);
		const inView = async (box: { y: number; height: number } | null) =>
			box !== null && box.y >= 0 && box.y + box.height <= 420;
		await until(async () => inView(await marks.last().boundingBox()), "最後のマーク");
		await marks.last().click();
		const card = page.getByRole("region", { name: "コメント" });
		await until(async () => inView(await card.boundingBox()), "コメントのカード");
		await card.getByRole("button", { name: "済みにする" }).click();
		await page.getByRole("button", { name: /^提案を開く/ }).click();
		const approve = page.getByRole("button", { name: "承認" });
		await until(async () => inView(await approve.boundingBox()), "承認のボタン");
		await page.close();
	});

	test("保存できていない書き換えがある文書は、アーカイブと削除の前に知らせる", async () => {
		const { url } = await create("drop.md", "# 消す文書\n\n本文。\n");
		const page = await open(url);
		await page.route("**/edits", (route) => route.abort());
		await line(page, "本文。").click();
		await page.keyboard.type("書きかけ");
		await page.getByRole("link", { name: /消す文書.*保存できていません/ }).waitFor();
		const menu = async (name: string) => {
			await page.getByRole("link", { name: /消す文書/ }).hover();
			await page.getByRole("button", { name: "消す文書の操作" }).click();
			await page.getByRole("button", { name, exact: true }).click();
		};
		await menu("アーカイブする");
		await page.getByText("アーカイブしても保存されません").waitFor();
		await page.getByRole("button", { name: "やめる" }).click();
		await menu("削除する");
		await page.getByText("保存できていない書き換えも失われます").waitFor();
		await page.getByRole("dialog").getByRole("button", { name: "削除する" }).click();
		await page.getByRole("link", { name: /消す文書/ }).waitFor({ state: "detached" });
		await page.locator(".cm-content").waitFor({ state: "detached" });
		// Nothing is left unsaved, so leaving the page does not ask for confirmation
		await page.reload();
		await page.close();
	});

	test("承認できなくなった提案があることを知らせ、位置が分かるものは付け直す", async () => {
		const { file, id, url } = await create("stale.md", "一つ目の文。\n\n二つ目の文。\n");
		const page = await open(url);
		await setMode(page, "提案");
		await line(page, "二つ目の文。").click();
		await page.keyboard.press("End");
		await page.keyboard.type("人の追記。");
		await line(page, "一つ目の文。").click();
		await page.locator(".md-ins", { hasText: "人の追記。" }).waitFor();
		const edit = { before: "一つ目の文。", after: "直した文。" };
		await api(`/api/documents/${id}/proposals`, { edit });
		await until(async () => (await page.locator(".md-ins").count()) === 2, "提案の表示");
		await writeFile(file, "別の書き出し。\n\n二つ目の文。\n");
		assert.equal((await cli("push", file)).code, 0);
		await page.getByText("承認できなくなった提案が1件あります").waitFor();
		assert.deepEqual(await page.locator(".md-ins").allTextContents(), ["人の追記。"]);
		await page.getByRole("button", { name: "一覧で見る" }).click();
		await page.getByText("この版の本文には見つかりません").waitFor();
		await page.getByText("承認できなくなった提案が").waitFor({ state: "detached" });
		await page.locator(".md-ins").click();
		await decide(page, "承認");
		assert.equal(await saved(id, 3), "別の書き出し。\n\n二つ目の文。人の追記。\n");
		await page.close();
	});
});
