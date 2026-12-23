// 画面、CLI、サーバーを実際に動かして、レビューの流れを通しで試す。
// 普段の文書には触れないように、一時フォルダのデータで別のサーバーを起動する。
// E2E_TARGET=local なら、cf dev の代わりに hikidashi serve で試す（先に build:local が要る）。
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, globSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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

/** 組に分けて同時に動かすときは、組ごとに変える */
const PORT = Number(process.env["E2E_PORT"] ?? 5187);
const IS_LOCAL = process.env["E2E_TARGET"] === "local";
const URL_ = `http://${IS_LOCAL ? "127.0.0.1" : "localhost"}:${PORT}`;
const SERVER = join(import.meta.dirname, "..");
const CLI = join(SERVER, "../cli/src/main.ts");
let root = "";
let server: ChildProcess;
let browser: Browser;
/** serve のときの、ブラウザの Cookie と CLI のトークン。cf dev では空のまま */
let cookies: Awaited<ReturnType<BrowserContext["cookies"]>> = [];
let cliHeaders: Record<string, string> = {};

/** 入っている Chromium の版が playwright-core の期待と違っても使えるようにする */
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
const browserHeaders = (): Record<string, string> =>
	cookies.length === 0 ? {} : { Cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; ") };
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
const detail = async (id: string) => (await api(`/api/documents/${id}`)) as DocumentDetail;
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
async function open(url: string): Promise<Page> {
	const page = await browser.newPage({
		viewport: { width: 1400, height: 800 },
		storageState: { cookies, origins: [] },
	});
	page.setDefaultTimeout(8000);
	await page.goto(url);
	await page.locator("iframe, .cm-content").first().waitFor();
	return page;
}
/** 描き直しで枠が入れ替わるので、条件に合う枠が出るまで待つ */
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
/** 押せるようになってから押す。押せないうちに click を呼ぶと、Playwright が画面をスクロールさせる */
async function decide(page: Page, label: "承認" | "拒否"): Promise<void> {
	const button = page.locator(`button[aria-label="${label}"][aria-disabled="false"]`);
	await button.waitFor();
	await button.click();
}
/** 日本語入力の変換と確定 */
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
	((await api(`/api/documents/${id}/versions/${version}`)) as { content: string }).content;
const saved = async (id: string, version: number): Promise<string> => {
	await until(
		async () => (await detail(id)).document.latestVersion === version,
		`版${version}の保存`,
	);
	return content(id, version);
};
/** 枠の中の文字の、指定した位置にカーソルを置く */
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

async function until<T>(run: () => Promise<T | undefined | false>, what: string): Promise<T> {
	for (let i = 0; i < 60; i++) {
		const value = await run();
		if (value) return value;
		await sleep(100);
	}
	throw new Error(`時間内に起きませんでした：${what}`);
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
	);
	return URL_;
}
/** hikidashi serve を起動し、端末に出たログイン用の URL を返す */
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
	// 依存の準備で起きる最初の読み込み直しを、ここで済ませる
	const page = await browser.newPage();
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
	test("コメントを付け、AI の返信が本文のそばに届き、解決できる", async () => {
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
			() => frame.evaluate(() => CSS.highlights.get("hk-0")?.size === 1),
			"自分の色での強調",
		);
		const line = await frame.locator("p", { hasText: "段落3の文" }).first().boundingBox();
		const box = await card.boundingBox();
		assert.ok(line && box && Math.abs(line.y - box.y) < 40, "該当する行の横に出る");
		await api(`/api/comments/${comments[0]?.id}/replies`, { body: "表2にあります" });
		await page.getByRole("button", { name: "表2にあります" }).click();
		const status = await cli("status", url);
		assert.match(status.out, /「段落3の文」[\s\S]*根拠は？[\s\S]*表2にあります/);
		await page.getByRole("button", { name: "解決にする" }).click();
		await until(
			async () => (await page.getByLabel("コメント", { exact: true }).count()) === 0,
			"解決したコメントが消える",
		);
		await page.getByRole("button", { name: "コメント", exact: true }).click();
		await page.getByRole("tab", { name: "済み 1" }).click();
		await page.getByLabel("コメントの一覧").getByText("根拠は？").waitFor();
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
		assert.equal((await detail(id)).comments[0]?.anchor?.element?.label, "図：構成図");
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
		await page.getByRole("button", { name: "次のコメントへ" }).click();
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
						// 承認した提案は、提案した AI の色の変更として残る
						CSS.highlights.get("hk-2")?.size === 1,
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
		// 別の行に立てた式の、すぐ後とすぐ前に加える文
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
		// 開いたカードは次のマークに重なるので、閉じてから次へ進む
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
		await page.getByText("保存していない書き換え 1").waitFor();
		await caret(frame, "生成した文");
		await page.keyboard.type("x");
		await page.getByRole("status").getByText("スクリプトが作ったもの").waitFor();
		assert.equal(await frame.textContent("#g"), "生成した文");
		await page.getByRole("button", { name: "保存する" }).click();
		await page.getByText("保存していない書き換え").waitFor({ state: "detached" });
		await saved(id, 2);

		const status = await cli("status", file);
		assert.match(status.out, /書き換えた箇所[\s\S]*A&amp;B の[\s\S]*合計 A&amp;B の/);
		await writeFile(file, source.replace("100円", "200円"));
		const conflict = await cli("push", file);
		assert.equal(conflict.code, 3);
		assert.equal(
			await readFile(`${file}.remote-v2`, "utf8"),
			source.replace("A&amp;B", "合計 A&amp;B"),
		);
		const refused = await cli("pull", file);
		assert.equal(refused.code, 1);
		assert.match(refused.err, /サーバーにない変更/);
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
		await writeFile(file, "# 題\n\n人が直した文。\n\n加えた文。\n");
		const refused = await push({});
		assert.ok(refused.isError);
		assert.match(refused.text, /base_version を2にして push_file/);
		assert.doesNotMatch(refused.text, /--base/);
		assert.match(await readFile(`${file}.remote-v2`, "utf8"), /人が直した文。/);
		assert.equal(JSON.parse((await push({ base_version: 2 })).text).version, 3);
		const { tools } = await client.listTools();
		for (const { name, annotations } of tools) {
			assert.ok(annotations?.readOnlyHint === true || annotations?.destructiveHint === false, name);
		}
		await client.close();
	});

	test("HTML で、改行、範囲の削除、取り消し、日本語入力ができる", async () => {
		const { id, url } = await create(
			"d2.html",
			`<p class=a>一つ目の<b>大事な</b>文です。</p><p class=b>二つ目。</p><p class=c>三つ目。</p><svg width=200 height=40><text x=10 y=25>箱の名前</text></svg>`,
		);
		const page = await open(url);
		const frame = await editMode(page);
		// 太字をまたいで消す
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
		// 全部消してから入力する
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
		await page.getByText("保存していない書き換え 4").waitFor();
		await page.getByRole("button", { name: "保存する" }).click();
		assert.equal(
			await saved(id, 2),
			`<p class=a>一つ目の<b>重要な</b>文です。</p><p class=b>二つ<br>目。</p><p class=c>三つ目日本語!。</p><svg width=200 height=40><text x=10 y=25>新しい名前</text></svg>`,
		);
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
		await page.getByText("保存していない書き換え").waitFor({ state: "detached" });
		// 保存したあとも続けて書ける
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
		// 選んだまま、続けて別の書式を付けられる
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
		// 書式の変更も、提案として記録できる
		await setMode(page, "提案");
		await line(page, "一つ目").click({ clickCount: 3 });
		await button("リストと引用").click();
		await page.getByRole("menuitemradio", { name: "箇条書き" }).click();
		await line(page, "二つ目").click();
		await page.locator(".md-ins", { hasText: "- 一つ目の段落。" }).waitFor();
		assert.equal((await detail(id)).document.latestVersion, 2);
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
		const colors = [await color(".md-mark"), await color(".md-ins")];
		assert.notEqual(colors[0], colors[1]);

		await line(page, "項目一").click();
		await page.keyboard.press("End");
		await page.keyboard.type("を直した");
		await writeFile(file, MD.replace("# 見出し", "# 新しい見出し"));
		assert.equal((await cli("push", file)).code, 0);
		await line(page, "新しい見出し").waitFor();
		assert.equal(await line(page, "項目一").textContent(), "•項目一を直した");
		await page.locator(".md-ins").click();
		await decide(page, "承認");
		await line(page, "最後の文。").waitFor();
		await page.getByText("保存していない書き換え 1").waitFor();
		await page.getByRole("button", { name: "保存する" }).click();
		assert.equal(
			await saved(id, 4),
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
		await page.getByText("保存していない書き換え 1").waitFor();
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
		await page.getByRole("button", { name: "保存する" }).click();
		const now = await saved(id, 2);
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

	test("別の文書を見て戻っても、保存していない書き換えは残る。背景色も選べる", async () => {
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
		await frameWith(page, "h1");
		await page.getByRole("link", { name: /甲の文書.*未保存/ }).click();
		assert.equal(await line(page, "本文。").textContent(), "本文。書きかけ");
		await page.getByRole("button", { name: "捨てる" }).click();
		assert.equal(await line(page, "本文。").textContent(), "本文。");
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
		await page.getByText("書き換えている間に新しい版が届きました").waitFor();
		assert.equal(await frame.textContent(".a"), "一つ目。追記。");
		await page.getByRole("button", { name: "保存する" }).click();
		assert.equal(
			await saved(id, 3),
			"<h1>新しい題</h1><p class=a>一つ目。追記。</p><p class=b>二つ目を直した。</p>",
		);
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
		await page.getByRole("button", { name: "保存する" }).click();
		const text = await saved(id, 2);
		assert.equal(text, "<h1>題</h1><p>一つ目。追記。</p><p>二つ目。</p>");
		await frameWith(page, "del[data-hk-p]");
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
		await page.getByText("保存していない書き換え 1").waitFor();
		await frame.evaluate((data) => {
			const transfer = new DataTransfer();
			transfer.items.add(
				new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], "追加 図.png", {
					type: "image/png",
				}),
			);
			document
				.querySelector("p")
				?.dispatchEvent(
					new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }),
				);
		}, PIXEL);
		await page.getByText("保存していない書き換え 2").waitFor();
		await page.getByText("内容を見る").click();
		await page.getByText("img/a.png を差し替え").waitFor();
		await page.getByText("画像を追加").waitFor();
		await page.getByRole("button", { name: "保存する" }).click();
		await until(async () => (await detail(id)).document.latestVersion === 2, "保存");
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
		assert.equal(await page.getByText("保存していない書き換え").count(), 0);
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

	test("資料が出したばかりのボタンや、選んだばかりのボタンは、すぐには押せない", async () => {
		const { id, url } = await create("j.html", `<h1>題</h1><p>古い文です。</p>${LONG}`);
		await api(`/api/documents/${id}/proposals`, {
			edit: { before: "古い文", after: "新しい文" },
			reason: "理由",
		});
		const page = await open(url);
		const frame = await frameWith(page, "ins[data-hk-p]");
		const proposal = (await detail(id)).proposals[0]?.id ?? "";
		const status = async () => (await detail(id)).proposals[0]?.status;
		/** 承認のボタンが出るか動くかした、その描画のうちに押す */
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
		// 押せるようになったカードを動かしても、動いた直後は押せない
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
		await page.getByText("保存していない書き換え 1").waitFor();
		await edit.evaluate(() => parent.postMessage({ type: "hikidashi:save-key" }, "*"));
		await page.locator("button:focus", { hasText: "保存する" }).waitFor();
		// 本文に打っているつもりで続ける間は、Enter でも空白でも保存されない
		for (const key of ["Enter", "a", " ", "i", "Enter"])
			await page.keyboard.press(key, { delay: 20 });
		await sleep(300);
		assert.equal((await detail(id)).document.latestVersion, 2);
		await page.locator('button:focus[aria-disabled="false"]').waitFor();
		await page.keyboard.press("Enter");
		assert.match(await saved(id, 3), /新しい文です。追記。/);
		await page.close();
	});

	test("watch が、人の操作を1行で知らせる", async () => {
		const { id } = await create("i.html", "<h1>題</h1>");
		const waiting = cli("watch", id, "--once", "--json");
		await sleep(1500);
		await api(`/api/documents/${id}/comments`, { body: "AI のコメント" });
		await api(`/api/documents/${id}/comments`, { body: "人のコメント" }, null);
		const event = JSON.parse((await waiting).out) as object;
		assert.partialDeepStrictEqual(event, {
			type: "commented",
			mine: true,
			text: "人のコメント",
			documentId: id,
		});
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
		await page.getByRole("dialog").getByText("古い文。").waitFor();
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
		await menu.click();
		await page.getByRole("button", { name: "アーカイブ", exact: true }).click();
		await page.getByRole("button", { name: "アーカイブ（1）" }).waitFor();
		await page.getByRole("button", { name: "アーカイブ（1）" }).click();
		await menu.click();
		await page.getByRole("button", { name: "削除", exact: true }).click();
		await page.getByRole("button", { name: "削除する" }).click();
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
		// 広げるときは、本文の枠の上を通る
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
		// コメントの上でもホイールで動く
		await frame.evaluate(() => scrollTo(0, 0));
		await until(async () => (await outer())[0] === 0, "先頭への移動");
		await card.hover();
		await page.mouse.wheel(0, 150);
		await until(async () => (await inner())[0] === 150, "ホイールの反映");
		await page.close();
	});

	test("ブラウザで新しいドキュメントを作り、そのまま書き始められる", async () => {
		const { url } = await create("n.html", "<h1>元の文書</h1>");
		const page = await open(url);
		await frameWith(page, "h1");
		await page.getByRole("button", { name: "新しいドキュメント" }).click();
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
		await page.getByRole("button", { name: "コメント 4" }).click();
		const panel = page.getByLabel("コメントの一覧");
		const box = await panel.boundingBox();
		assert.equal((box?.x ?? 0) + (box?.width ?? 0), 1400);
		const sidebar = page.getByLabel("文書の一覧");
		assert.equal(await sidebar.isVisible(), false);
		await until(async () => {
			const items = await panel.getByRole("listitem").allTextContents();
			const order = ["前の指摘", "後ろの指摘", "消えた箇所", "全体の感想"];
			return items.length === 4 && order.every((text, i) => items[i]?.includes(text));
		}, "本文の順に並ぶ");
		assert.match(
			(await panel.getByRole("listitem").nth(2).textContent()) ?? "",
			/どこにもない文章.*見つかりません/,
		);
		// 一覧から本文へ
		await panel.getByRole("button", { name: /後ろの指摘/ }).click();
		await until(() => frame.evaluate(() => scrollY > 300), "対象の箇所への移動");
		await panel.getByLabel("返信を書く").fill("直しました");
		await panel.getByRole("button", { name: "返信する" }).click();
		await panel.getByText("直しました", { exact: true }).waitFor();
		// 本文から一覧へ
		await sleep(700);
		await frame.evaluate(() => scrollTo(0, 0));
		await frame.locator("p", { hasText: "段落2の文" }).click({ position: { x: 20, y: 8 } });
		await panel.getByRole("listitem").first().getByLabel("返信を書く").waitFor();
		await panel.getByLabel("文書全体へのコメントを書く").fill("もう1件");
		await panel.getByRole("button", { name: "コメントする" }).click();
		await panel.getByRole("tab", { name: "未処理 5" }).waitFor();
		await page.reload();
		await panel.waitFor();
		await panel.getByRole("button", { name: "次のコメントへ" }).click();
		await panel.getByRole("listitem").first().getByLabel("返信を書く").waitFor();
		await panel.getByRole("button", { name: "コメント", exact: true }).click();
		// 一覧を開く前に開いていた左の欄が戻る
		await sidebar.waitFor();
		await page.getByRole("button", { name: "コメント 5" }).waitFor();
		assert.equal(await panel.count(), 0);
		await page.getByRole("button", { name: "コメント 5" }).click();
		await panel.waitFor();
		await page.keyboard.press("ControlOrMeta+b");
		await sidebar.waitFor();
		assert.equal(await panel.count(), 0);
		await page.keyboard.press("ControlOrMeta+b");
		await sidebar.waitFor({ state: "hidden" });
		await page.getByRole("button", { name: "コメント 5" }).click();
		await panel.getByRole("button", { name: "コメント", exact: true }).click();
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
		// 本文の枠の中にいるとき
		await caret(frame, "本文です。");
		await page.keyboard.press("ControlOrMeta+b");
		await sidebar.waitFor({ state: "hidden" });
		assert.equal((await page.locator("iframe").boundingBox())?.x, 0);
		await caret(frame, "本文です。");
		await page.keyboard.type("追記。");
		await page.keyboard.press("ControlOrMeta+s");
		await page.locator('button:focus[aria-disabled="false"]', { hasText: "保存する" }).waitFor();
		await page.keyboard.press("Enter");
		assert.equal(await saved(html.id, 2), "<h1>題</h1><p>本文です。追記。</p>");
		// 閉じた状態は、別の文書でも続く
		await page.goto(md.url);
		await line(page, "本文です。").click();
		assert.equal(await sidebar.isVisible(), false);
		await page.keyboard.press("End");
		await page.keyboard.type("続き。");
		await page.getByRole("button", { name: "保存する" }).waitFor();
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
		// 消した文字は、記録する前から打ち消し線で残る
		assert.deepEqual(await frame.locator("del").allTextContents(), ["一"]);
		await caret(frame, "つ目の文で、終わり。", 0);
		await page.keyboard.press("Delete");
		await page.keyboard.press("Delete");
		assert.deepEqual(await frame.locator("del").allTextContents(), ["一つ目"]);
		await page.keyboard.press("Meta+z");
		await page.keyboard.press("Meta+z");
		assert.deepEqual(await frame.locator("del").allTextContents(), ["一"]);
		assert.equal((await detail(html.id)).proposals.length, 0);
		// 別の段落へ移ると記録される。枠は読み直されず、そのまま書き続けられる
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
		// 記録した段落の、残りの文字も書き換えられる
		await caret(frame, "つ目の文で、終わり。");
		await page.keyboard.type("追記。");
		await caret(frame, "題");
		await until(async () => (await detail(html.id)).proposals.length === 3, "3件目の記録");
		// 印を重ねられない図の字は、元の表示に戻して一覧に出す
		await frame.click("svg text");
		await frame.locator("input.hk-label").fill("新しい字");
		await page.keyboard.press("Enter");
		await until(async () => (await detail(html.id)).proposals.length === 4, "4件目の記録");
		await until(async () => (await frame.textContent("svg text")) === "図の字", "図の字が戻る");
		const { proposals, document } = await detail(html.id);
		assert.equal(document.latestVersion, 1);
		assert.ok(proposals.every((p) => p.author === "自分" && p.reason === ""));
		// コメントの印は付かず、変更をクリックすると承認と拒否ができる
		assert.equal(await page.getByRole("button", { name: /を開く：/ }).count(), 0);
		await frame.click("ins[data-hk-p]");
		await decide(page, "承認");
		const svg = '<svg width="100" height="30"><text y="20">図の字</text></svg>';
		assert.equal(
			await saved(html.id, 2),
			`<h1>題</h1><p>最初のつ目の文で、終わり。</p><p id="b">二つ目。<b>太字</b></p>${svg}`,
		);
		// 書いている途中でモードを変えても失われない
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
		assert.equal(await page.getByRole("button", { name: /を開く：/ }).count(), 0);
		await page.getByRole("button", { name: "コメント", exact: true }).waitFor();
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
		assert.equal(await page.getByRole("button", { name: "保存する" }).count(), 0);
		await page.getByRole("button", { name: "ボタンを出す" }).click();
		await page.getByRole("button", { name: "保存する" }).waitFor();
		await page.close();
	});

	test("閲覧モードでは書き換えられず、コメントは付けられる", async () => {
		const { id, url } = await create("v.md", MD);
		const page = await open(url);
		await line(page, "最後の段落").click();
		await page.keyboard.press("End");
		await page.keyboard.type("書きかけ");
		await setMode(page, "閲覧");
		// 書きかけは消えない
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
		await setMode(page, "編集");
		await page.getByRole("button", { name: "保存する" }).click();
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
		// 長い文書は、文字数で区切って続きを読める
		const read = async (args: Record<string, number>) => {
			const result = await client.callTool({
				name: "read_document",
				arguments: { document: md.id, ...args },
			});
			return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? "");
		};
		const whole = await read({});
		assert.equal("nextOffsetChars" in whole, false);
		const head = await read({ limit_chars: 10 });
		assert.equal(head.content, whole.content.slice(0, 10));
		assert.equal(head.nextOffsetChars, 10);
		const rest = await read({ offset_chars: head.nextOffsetChars });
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
		// 直した件だけを送り直しても、すでに出した提案は増えない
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
			brief.pendingProposals.map((p: { line: number; before: string }) => [p.line, p.before]),
			[
				[3, body],
				[7, "同じ文。"],
			],
		);
		assert.equal(brief.openComments[0].quote, "結果を比べた。");
		assert.equal("decidedProposals" in brief, false);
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
		assert.ok(stale.isError && stale.text.includes("版2"));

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
});
