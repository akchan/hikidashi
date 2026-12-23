import assert from "node:assert/strict";
import { test } from "node:test";
import { extractDataUris, findBlobRefs, toBase64 } from "./blob-ref.ts";
import { diffRegions, resolveSplit, separateRegions } from "./diff.ts";
import { EditError, applyEdits, locateQuote, makeEdit, rebaseEdit } from "./locate.ts";
import { briefStatus } from "./brief.ts";
import { hasQuote } from "./mcp.ts";
import { planEdits, type EditRequest } from "./plan.ts";
import type { DocumentStatus, Edit } from "./schema.ts";
import { htmlTitle, keyOf, localRefs, renderHtml, replaceText, toLocalPath, visibleLines } from "./html.ts";
import { markdownTitle, markdownToHtml } from "./markdown.ts";

const none = { assetUrl: () => undefined, assetText: () => undefined };
const annotate = (source: string) => renderHtml(source, none);

const edit = (source: string, before: string, after: string): string => {
	const ref = [...annotate(source).refs.values()].find((r) => r.text === before);
	assert.ok(ref, `not mapped: ${before}`);
	return replaceText(source, [{ ref, text: after }]);
};

test("対象の文字だけを置き換え、崩れたタグや属性の書き方は変えない", () => {
	const s = "<!DOCTYPE html>\n<P CLASS=a  id='b'>古い文<br>次の行\n<p>別の段落";
	assert.equal(edit(s, "古い文", "新しい文"), s.replace("古い文", "新しい文"));
});
test("記号は実体参照にする", () => {
	assert.equal(edit("<p>x</p>", "x", "a<b&c"), "<p>a&lt;b&amp;c</p>");
});
test("実体参照を含む文も書き換えられる", () => {
	assert.equal(edit("<p>A&amp;B&copy;</p>", "A&B©", "A&C©"), "<p>A&amp;C©</p>");
});
test("CRLF の文書を LF に変えない", () => {
	const s = "<p>一行目</p>\r\n<p>二行目</p>\r\n";
	assert.equal(edit(s, "二行目", "２行目"), "<p>一行目</p>\r\n<p>２行目</p>\r\n");
});
test("同じ文が複数あっても、選んだ1つだけを変える", () => {
	const s = "<p>同じ</p><p>同じ</p>";
	const ref = annotate(s).refs.get(keyOf(1, 0));
	assert.ok(ref);
	assert.equal(replaceText(s, [{ ref, text: "違う" }]), "<p>同じ</p><p>違う</p>");
});
test("表の外へ移される文字は対象から外すか、正しい位置を指す", () => {
	const s = "<table>はみ出し<tr><td>中</td></tr></table>";
	for (const r of annotate(s).refs.values()) assert.equal(s.slice(r.start, r.end), r.text);
});
test("スクリプトの中は対象にしない", () => {
	assert.equal(annotate("<script>const a='文字'</script>").refs.size, 0);
});

test("相対パスを文書のフォルダから見た形にそろえる", () => {
	assert.equal(toLocalPath("./img/a%20b.png?v=1#x"), "img/a b.png");
	assert.equal(toLocalPath("../font.woff2", "css"), "font.woff2");
	assert.equal(toLocalPath("../secret"), "../secret");
	for (const v of ["https://a.test/x", "//a.test/x", "/etc/passwd", "data:,x", "#a", ""]) {
		assert.equal(toLocalPath(v), undefined);
	}
});
test("参照しているファイルを集める", () => {
	const s = `<link rel="stylesheet" href="a.css"><style>b{background:url('bg.png')}</style>
<img src="x.jpg" srcset="x.jpg 1x, y.jpg 2x"><script src="z.js"></script><a href="page.html">l</a><svg><image href="s.png"/></svg>`;
	assert.deepEqual(localRefs(s).sort(), ["a.css", "bg.png", "s.png", "x.jpg", "y.jpg", "z.js"]);
});
test("画像・CSS・スクリプトを本文に埋め込む", () => {
	const s = `<!doctype html><html><head><link rel=stylesheet href="css/a.css"></head><body><img alt=x src=x.jpg><script defer src="z.js"></script></body></html>`;
	const { html } = renderHtml(s, {
		assetUrl: (r) => `data:,${r}`,
		assetText: (r) => (r === "css/a.css" ? "b{background:url(bg.png)}" : "f('</script>')"),
		head: "<!--head-->",
	});
	assert.equal(
		html,
		`<!doctype html><html><head><!--head--><style>b{background:url("data:,css/bg.png")}</style></head><body><img data-hk-img="0" alt=x src="data:,x.jpg"><script defer >f('<\\/script>')</script></body></html>`,
	);
});
test("埋め込み画像を本文から外し、元の文字列に戻せる", async () => {
	const base64 = toBase64(new Uint8Array(40_000).fill(7));
	const s = `<img src="data:image/png;base64,${base64}"><script>const a="data:image/png;base64,${base64}"</script><img src="data:image/gif;base64,R0lGODlh">`;
	const { content, blobs } = await extractDataUris(s);
	assert.equal(blobs.length, 1);
	assert.ok(content.length < 500);
	let restored = content;
	for (const x of findBlobRefs(content, () => `data:image/png;base64,${base64}`).reverse()) {
		restored = restored.slice(0, x.start) + x.text + restored.slice(x.end);
	}
	assert.equal(restored, s);
	assert.ok(renderHtml(content, { ...none, assetUrl: () => "data:,ok" }).html.includes('src="data:,ok"'));
});
test("題名を取り出す", () => {
	assert.equal(htmlTitle("<svg><title>図</title></svg><h1>見出し</h1>"), "見出し");
	assert.equal(htmlTitle("<title> 題 名 </title><h1>見出し</h1>"), "題 名");
	assert.equal(markdownTitle("```\n# 違う\n```\n# 本当の題\n"), "本当の題");
	assert.equal(markdownTitle('---\ntitle: "前書き"\n---\n# 見出し'), "前書き");
});
test("Markdown の表・数式・脚注・生の HTML を変換する", () => {
	const html = markdownToHtml("# 題\n\n|a|b|\n|-|-|\n|1|2|\n\n$x^2$ 注[^1]\n\n<kbd>K</kbd>\n\n[^1]: 脚注の文\n");
	for (const part of ["<table>", "x^2", "脚注の文", "<kbd>K</kbd>"]) assert.ok(html.includes(part), part);
});

const at = (content: string, before: string, after: string) => {
	const start = content.indexOf(before);
	return makeEdit(content, start, start + before.length, after);
};
test("変更の対象は、位置、前後の文、対象そのものの順に決める", () => {
	const table = `<tr>${"<td>○</td>".repeat(40)}</tr>`;
	const third = table.indexOf("○", table.indexOf("○", table.indexOf("○") + 1) + 1);
	const edited = applyEdits(table, [makeEdit(table, third, third + 1, "×")]);
	assert.equal(edited.indexOf("×"), third);
	const s = "はじめの文。対象の文。終わりの文。";
	assert.equal(applyEdits(`追加。${s}`, [at(s, "対象の文", "新しい文")]), "追加。はじめの文。新しい文。終わりの文。");
	assert.equal(applyEdits("別の文。対象の文だけ残った。", [at(s, "対象の文", "新")]), "別の文。新だけ残った。");
	assert.throws(() => applyEdits("何もない", [at(s, "対象の文", "新")]), EditError);
	assert.throws(() => applyEdits("a a", [{ before: "a", after: "b", prefix: "", suffix: "" }]), /2か所/);
	assert.throws(() => applyEdits(s, [at(s, "対象の文", "x"), at(s, "の文。終", "y")]), EditError);
	assert.equal(applyEdits(s, [at(s, "終わりの", "B"), at(s, "はじめの", "A")]), "A文。対象の文。B文。");
});
test("別の変更を反映したあとも、同じ文が並ぶ中の対象を見失わない", () => {
	const s = "はじめ。\n同じ文。\n同じ文。\n同じ文。\n";
	const second = s.indexOf("同じ文", s.indexOf("同じ文") + 1);
	const edit = makeEdit(s, second, second + 3, "違う文");
	const run = (edits: Edit[]) => {
		const next = applyEdits(s, edits);
		const moved = rebaseEdit(s, edits, next, edit);
		return moved && applyEdits(next, [moved]);
	};
	const third = s.lastIndexOf("同じ文");
	assert.equal(run([at(s, "はじめ。", "とても長い書き出し。"), makeEdit(s, third, third + 3, "末尾")]), "とても長い書き出し。\n同じ文。\n違う文。\n末尾。\n");
	assert.equal(run([makeEdit(s, second - 1, second, "")]), "はじめ。\n同じ文。違う文。\n同じ文。\n");
	assert.equal(run([makeEdit(s, second + 2, second + 4, "x")]), undefined);
	assert.equal(run([edit]), undefined);
	assert.equal(run([makeEdit(s, second, second, "x")]), "はじめ。\n同じ文。\nx違う文。\n同じ文。\n");
});
test("コメントの引用を探す", () => {
	const text = "費用は100円です。別の費用は200円です。";
	const quote = (q: string, prefix = "", suffix = "") => locateQuote(text, { quote: q, prefix, suffix })?.start;
	assert.equal(quote("費用は", "別の", "200円"), text.lastIndexOf("費用は"));
	assert.equal(quote("費 用は\n100円"), 0);
	assert.equal(quote("費用は", "まったく違う文", "まったく違う文"), undefined);
	assert.equal(quote("ない文"), undefined);
	const found = (now: string, prefix = "", suffix = "") => {
		const at = locateQuote(now, { quote: "取込と台帳の設計はよくまとまっている。", prefix, suffix });
		return at && now.slice(at.start, at.end);
	};
	assert.equal(found("前。取込と台帳の画面の設計はよくまとまっている。後。"), "取込と台帳の画面の設計はよくまとまっている。");
	assert.equal(found("最初の説明です。設計は良い。次の説明です。", "最初の説明です。", "次の説明です。"), "設計は良い。");
	assert.equal(found("関係のない文だけがあります。"), undefined);
});
test("HTML の提案を del と ins で見せる", () => {
	const s = `<title>題</title><ul><li>一つ目</li></ul><p>古い<b>文</b>です</p><script>const a="古い値"</script><svg><text>図の字</text></svg>`;
	const show = (before: string, after: string) => {
		const e = at(s, before, after);
		const start = e.at ?? 0;
		return renderHtml(s, { ...none, marks: [{ id: "p1", start, end: start + before.length, after }] });
	};
	assert.ok(show("古い<b>文</b>", "新しい文").html.includes('<del data-hk-p="p1">古い<b data-hk="2">文</b></del><ins data-hk-p="p1">新しい文</ins>です'));
	assert.ok(show("<p>古い<b>文</b>です</p>", "<p>新</p>").marked.has("p1"));
	for (const [before, after] of [["題", "x"], ["<li>一つ目</li>", "<li>x</li>"], ["い<b>文", "x"], ["文", "<b>x"], ["古い値", "x"], ["図の字", "x"]] as const) {
		assert.equal(show(before, after).marked.size, 0, before);
	}
});
const marked = (before: string, after: string, split?: "word" | "char"): string => {
	let out = "";
	let last = 0;
	for (const r of diffRegions(before, after, split)) {
		out += `${before.slice(last, r.start)}[${before.slice(r.start, r.end)}|${after.slice(r.from, r.to)}]`;
		last = r.end;
	}
	return out + before.slice(last);
};
test("変わった語だけを取り出し、日本語は1文字ごとに比べる", () => {
	assert.equal(marked("The results shows a trend.", "The results show a clear trend."), "The results [shows|show] a [|clear ]trend.");
	assert.equal(marked("one two three four", "one 2 3 four"), "one [two three|2 3] four");
	assert.equal(marked("MRI検査を行い，比べた。", "MRA検査を行い、比べた。"), "[MRI|MRA]検査を行い[，|、]比べた。");
	assert.equal(marked("MRI検査を行い，比べた。", "MRA検査を行い、比べた。", "char"), "MR[I|A]検査を行い[，|、]比べた。");
	// 書き直した文に、短い一致を点々と残さない
	assert.equal(marked("他の位置と比べて誤差が大きい傾向を認めた。", "上行の1.1mm、下行の0.9mmより大きかった。").split("[").length, 2);
	// タグ、数式、リンクの途中では切らない
	assert.equal(marked('<p class="a">文</p>', '<p class="b">文</p>'), '[<p class="a">|<p class="b">]文</p>');
	assert.equal(marked("値 $x^2$ と [図1](a.png) 。", "値 $x^3$ と [図2](a.png) 。"), "値 [$x^2$|$x^3$] と [[図1](a.png)|[図2](a.png)] 。");
	assert.deepEqual([resolveSplit("cjk", "a", "あ"), resolveSplit("cjk", "a", "b"), diffRegions("a", "a")], ["char", "word", []]);
	const long = "本研究では大動脈の径を測った。".repeat(330);
	const started = performance.now();
	diffRegions(long, long.replaceAll("径を", "直径を"));
	assert.ok(performance.now() - started < 1500);
});
test("記号の片方だけにかかる変更は分けず、行ごとの追加はその行だけにする", () => {
	const show = (a: string, b: string) => separateRegions(a, b).map((r) => [a.slice(r.start, r.end), b.slice(r.from, r.to)]);
	assert.deepEqual(show("古い文と、終わり。", "新しい文と、最後。"), [["古", "新し"], ["終わり", "最後"]]);
	assert.deepEqual(show("値は太字です。古い。", "値は**太字**です。新しい。"), [["太字", "**太字**"], ["古", "新し"]]);
	assert.deepEqual(show("値は**太字です。", "値は太字です。"), [["値は**太字です。", "値は太字です。"]]);
	assert.deepEqual(show("- 一\n- 二", "- 一\n- **三**\n- 二").length, 1);
	assert.deepEqual(show("方法", "## 方法"), [["方法", "## 方法"]]);
	assert.deepEqual(show("2024年の対象は全部で120例", "2025年の対象は全部で118例").length, 2);
	assert.deepEqual(show("段落。", "段落。\n\n**次**の段落。"), [["", "\n\n**次**の段落。"]]);
});
test("提案を重ねても、書き換えられる文字の位置は元の本文と合う", () => {
	const s = "<p>古い文と<b>太字</b>と終わり。</p>";
	const marks = [{ id: "p1", start: 3, end: 5, after: "新しい" }, { id: "p2", start: 7, end: 7, after: "x" }];
	const { html, refs } = renderHtml(s, { ...none, marks });
	assert.ok(html.includes("</ins>文と<ins"), html);
	for (const ref of refs.values()) assert.equal(s.slice(ref.start, ref.end), ref.text);
	assert.deepEqual([...refs].map(([key, ref]) => [key, ref.text]), [[keyOf(0, 0), "文と"], [keyOf(0, 1), "と終わり。"], [keyOf(1, 0), "太字"]]);
});
test("AI の変更の一覧から、位置が決まるものだけを提案にする", () => {
	const s = "# 題\n\n対象は120例。\n\n- 対象は6か所。\n- **太字**の文。\n";
	const run = (edits: EditRequest[], pending: Parameters<typeof planEdits>[3] = []) => planEdits(s, edits, "word", pending);
	const codes = (edits: EditRequest[]) => run(edits).skipped.map((k) => [k.index, k.code]);
	const { planned, skipped } = run([
		{ old_text: "120例", new_text: "118例", reason: "除外" },
		{ old_text: "対象は", new_text: "計測は" },
		{ old_text: "ない文", new_text: "x" },
		{ old_text: "太字の文", new_text: "x" },
		{ old_text: "題", new_text: "題" },
	]);
	assert.deepEqual(planned.map((p) => [p.index, p.line, p.reason, p.changes]), [[0, 3, "除外", [{ delete: "120", insert: "118" }]]]);
	assert.deepEqual(skipped.map((k) => k.code), ["ambiguous", "not_found", "not_found", "no_change"]);
	assert.deepEqual(skipped[0]?.occurrences?.map((o) => o.line), [3, 5]);
	assert.match(skipped[2]?.detail ?? "", /記号/);
	assert.equal(applyEdits(s, run([{ old_text: "対象は", new_text: "計測は", replace_all: true }]).planned.map((p) => p.edit)), s.replaceAll("対象は", "計測は"));
	assert.equal(applyEdits(s, run([{ old_text: "対象は", new_text: "計測は", lines: "4-" }]).planned.map((p) => p.edit)), s.replace("- 対象は", "- 計測は"));
	assert.deepEqual(codes([{ old_text: "対象は", new_text: "x", lines: "1,6-9" }]), [[0, "not_found"]]);
	assert.deepEqual(codes([{ old_text: "120例", new_text: "x" }, { old_text: "例。", new_text: "y" }, { old_text: "題", new_text: "z" }]), [[0, "conflict"], [1, "conflict"]]);
	assert.deepEqual(planEdits("aaa", [{ old_text: "aa", new_text: "b", replace_all: true }], "word", []).skipped.map((k) => k.code), ["conflict"]);
	const edit = planned[0]?.edit ?? null;
	const pending = [{ id: "p1", edit }] as Parameters<typeof planEdits>[3];
	assert.deepEqual(run([{ old_text: "120例", new_text: "118例" }], pending).skipped.map((k) => k.code), ["already_proposed"]);
	assert.deepEqual(run([{ old_text: "120例。", new_text: "118例。" }], pending).planned[0]?.overlaps, ["p1"]);
});
test("離れた変更は、それぞれを del と ins で見せる", () => {
	const s = "<p>古い文と<b>太字</b>と終わりの文。</p>";
	const start = 3;
	const whole = { id: "p1", start, end: s.length - 4, after: "新しい文と<b>太字</b>と最後の文。" };
	const parts = diffRegions(s.slice(start, whole.end), whole.after).map((r) => ({ start: start + r.start, end: start + r.end, text: whole.after.slice(r.from, r.to) }));
	const { html } = renderHtml(s, { ...none, marks: [{ ...whole, parts }] });
	assert.equal(html.match(/<del/g)?.length, 2);
	assert.ok(html.includes("<b data-hk=\"1\">太字</b>と<del"));
	const broken = [...parts, { start: 9, end: 12, text: "x" }];
	assert.equal(renderHtml(s, { ...none, marks: [{ ...whole, parts: broken }] }).html.match(/<del/g)?.length, 1);
});
test("見える文章を行にする", () => {
	assert.deepEqual(visibleLines("<h1>a <b>b</b></h1><script>x</script><table><tr><td>1<td>2</table>"), ["a b", "1", "2"]);
});

test("コメントの引用は、画面に表示される文章から探す", () => {
	const md = "# 題\n\n値は**太字**で、金額は$5と$6。A &amp; B。\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n";
	for (const quote of ["値は太字で", "金額は$5と$6", "A &amp; B", "甲"]) assert.ok(hasQuote("markdown", md, quote), quote);
	for (const quote of ["ない文", "**太字**"]) assert.ok(!hasQuote("markdown", md, quote), quote);
	const html = "<title>窓</title><p class=x>A&amp;B の<b>費用</b>\n です。</p><script>s='秘密'</script>";
	assert.ok(hasQuote("html", html, "A&B の費用です。"));
	for (const quote of ["秘密", "<b>費用</b>", "窓"]) assert.ok(!hasQuote("html", html, quote), quote);
});

test("get_status は、場所が決まらないときだけ前後の文を付ける", () => {
	const old = "# 題\n\n甲。同じ。乙。同じ。\n\n消す文。残る文。\n\n古い。\n";
	const by = { author: "ai@s", mine: false, createdAt: 1 };
	const at = (content: string, before: string, after: string, from = 0): Edit => {
		const start = content.indexOf(before, from);
		return makeEdit(content, start, start + before.length, after);
	};
	const now = old.replace("消す文。", "").replace("古い。", "新しい。");
	const proposal = (id: string, edit: Edit | null, status: "pending" | "approved" | "rejected") => ({
		...{ id, documentId: "d", baseVersion: 1, edit, reason: "", ...by, status },
		...{ decidedAt: null, resultVersion: null },
		assets: edit ? [] : [{ ref: "a.png", hash: "0".repeat(64), type: "image/png" }],
	});
	const comment = (id: string, quote: string | null) => ({
		...{ id, documentId: "d", version: 1, body: "問", ...by, resolvedAt: null, replies: [] },
		anchor: quote === null ? null : { quote, prefix: "前", suffix: "" },
	});
	const status: DocumentStatus = {
		document: {
			...{ id: "d", title: "題", format: "markdown", sourceHost: "s", sourcePath: "/p" },
			...{ latestVersion: 3, createdAt: 1, updatedAt: 1, expiresAt: 1, archived: false },
			...{ pendingProposals: 0, openComments: 0, unread: 0 },
		},
		lastPushedVersion: 1,
		humanEdits: [
			{ version: 2, at: 1, edits: [at(old, "消す文。", "")] },
			{ version: 3, at: 1, edits: [] },
		],
		openComments: [comment("c1", "甲。"), comment("c2", "同じ。"), comment("c3", null)],
		pendingProposals: [
			proposal("p1", at(now, "残る文。", "別の文。"), "pending"),
			proposal("p2", at(now, "同じ。", "違う。", now.indexOf("乙")), "pending"),
			proposal("p3", null, "pending"),
		],
		decidedProposals: [
			proposal("p4", at(old, "古い。", "新しい。"), "approved"),
			proposal("p5", at(old, "ない文", "x"), "rejected"),
		],
	};
	const text = now.replace(/\s+/g, "");
	const brief = briefStatus(status, now, (q) => text.split(q).length - 1);
	assert.deepEqual(Object.keys(brief).slice(0, 5), ["id", "title", "format", "version", "lastPushedVersion"]);
	const [removed, images] = brief.humanEdits ?? [];
	assert.equal(removed?.line, 5);
	assert.ok(removed?.suffix?.startsWith("残る文。"));
	assert.deepEqual(images, { version: 3 });
	assert.deepEqual(brief.openComments, [
		{ id: "c1", quote: "甲。", body: "問", author: "ai@s" },
		{ id: "c2", quote: "同じ。", prefix: "前", body: "問", author: "ai@s" },
		{ id: "c3", body: "問", author: "ai@s" },
	]);
	const [plain, twice, image] = brief.pendingProposals ?? [];
	assert.deepEqual(plain, { id: "p1", line: 5, before: "残る文。", after: "別の文。", author: "ai@s" });
	assert.equal(twice?.line, 3);
	assert.ok(twice?.prefix?.endsWith("乙。"));
	assert.deepEqual(image, { id: "p3", images: ["a.png"], author: "ai@s" });
	const [approved, lost] = brief.decidedProposals ?? [];
	assert.deepEqual(approved, {
		...{ id: "p4", status: "approved", line: 7, before: "古い。", after: "新しい。", author: "ai@s" },
	});
	assert.equal(lost?.status, "rejected");
	assert.equal(lost && "line" in lost, false);
	const none = { ...status, humanEdits: [], openComments: [], pendingProposals: [], decidedProposals: [] };
	assert.equal(Object.keys(briefStatus(none, now, () => 1)).length, 5);
});
