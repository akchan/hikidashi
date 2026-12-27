import assert from "node:assert/strict";
import { test } from "node:test";
import { extractDataUris, findBlobRefs, toBase64 } from "./blob-ref.ts";
import { isConflicting } from "./conflict.ts";
import { lostEdits } from "./keep.ts";
import { diffRegions, resolveSplit, separateRegions } from "./diff.ts";
import { EditError, applyEdits, followChanges, locateQuote, makeEdit, mergeEdits, rebaseEdit } from "./locate.ts";
import { briefStatus } from "./brief.ts";
import { anchorOf, pageOf } from "./mcp.ts";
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
		`<!doctype html><html><head><!--head--><style>b{background:url("data:,css/bg.png")}</style></head><body><img data-hk-img="0" data-hk-box="0" alt=x src="data:,x.jpg"><script defer >f('<\\/script>')</script></body></html>`,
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
	assert.throws(() => applyEdits("a a", [{ before: "a", after: "b", prefix: "", suffix: "" }]), /appears 2 times/);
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
	// Short matches should not be left scattered through a rewritten sentence
	assert.equal(marked("他の位置と比べて誤差が大きい傾向を認めた。", "上行の1.1mm、下行の0.9mmより大きかった。").split("[").length, 2);
	// Never split in the middle of a tag, formula, or link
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
	assert.deepEqual(planned.map((p) => [p.index, p.line, p.reason, p.changes]), [[0, 3, "除外", [{ old_text: "120", new_text: "118" }]]]);
	assert.deepEqual(skipped.map((k) => k.code), ["ambiguous", "not_found", "not_found", "no_change"]);
	assert.deepEqual(skipped[0]?.occurrences?.map((o) => o.line), [3, 5]);
	assert.match(skipped[2]?.detail ?? "", /markup/);
	assert.equal(applyEdits(s, run([{ old_text: "対象は", new_text: "計測は", replace_all: true }]).planned.map((p) => p.edit)), s.replaceAll("対象は", "計測は"));
	assert.equal(applyEdits(s, run([{ old_text: "対象は", new_text: "計測は", lines: "4-" }]).planned.map((p) => p.edit)), s.replace("- 対象は", "- 計測は"));
	assert.deepEqual(codes([{ old_text: "対象は", new_text: "x", lines: "1,6-9" }]), [[0, "not_found"]]);
	assert.deepEqual(codes([{ old_text: "120例", new_text: "x" }, { old_text: "例。", new_text: "y" }, { old_text: "題", new_text: "z" }]), [[0, "conflict"], [1, "conflict"]]);
	assert.deepEqual(planEdits("aaa", [{ old_text: "aa", new_text: "b", replace_all: true }], "word", []).skipped.map((k) => k.code), ["conflict"]);
	const edit = planned[0]?.edit ?? null;
	const pending = [{ id: "p1", edit, assets: [], author: "user" }] as unknown as Parameters<typeof planEdits>[3];
	assert.deepEqual(run([{ old_text: "120例", new_text: "118例" }], pending).skipped.map((k) => k.code), ["already_proposed"]);
	const rival = run([{ old_text: "120例。", new_text: "118例。" }, { old_text: "6か所", new_text: "7か所" }], pending);
	assert.deepEqual(rival.planned.map((p) => p.index), [1]);
	assert.deepEqual(rival.skipped.map((k) => [k.index, k.code, k.proposals]), [[0, "conflict", [{ id: "p1", author: "user", old_text: "120例", new_text: "118例" }]]]);
});
test("片方を承認するともう片方を承認できなくなる変更だけを、重なりとみなす", () => {
	const s = "甲の値は10で、乙の値は20だった。";
	const change = (before: string, after: string) => {
		const start = s.indexOf(before);
		return { edit: makeEdit(s, start, start + before.length, after), assets: [] };
	};
	const insertion = { edit: makeEdit(s, 7, 7, "約"), assets: [] };
	const cases: Array<[ReturnType<typeof change>, ReturnType<typeof change>, boolean]> = [
		[change("10", "11"), change("20", "21"), false],
		[change("値は10で", "値は11で"), change("10", "12"), true],
		// Only the unchanged part overlaps
		[change("甲の値は10で、", "丙の値は10で、"), change("、乙の値は20", "、乙の値は21"), false],
		[change("甲の値は10で、", "丙の値は10で、"), change("10", "12"), true],
		// Insertions next to a change or next to each other can both be approved
		[change("甲の値は10で、", "丙の値。"), { edit: makeEdit(s, 8, 8, "x"), assets: [] }, false],
		[change("甲の値は10で、", "丙の値は10で、"), insertion, true],
		[insertion, { edit: makeEdit(s, 7, 7, "x"), assets: [] }, false],
		[insertion, change("だった", "である"), false],
	];
	for (const [a, b, expected] of cases) {
		assert.equal(isConflicting(s, a, b), expected, JSON.stringify([a, b]));
		assert.equal(isConflicting(s, b, a), expected);
	}
	const lines = "- 未定\n- 未定\n- 未定\n";
	const line = (n: number, after: string) => ({ edit: makeEdit(lines, n * 5, n * 5 + 5, after), assets: [] });
	assert.equal(isConflicting(lines, line(1, "- 設計\n"), line(1, "- 実装\n")), true);
	assert.equal(isConflicting(lines, line(1, ""), line(1, "- 実装\n")), true);
	assert.equal(isConflicting(lines, line(1, "- 設計\n"), line(2, "- 実装\n")), false);
	const image = (hash: string) => ({ edit: null, assets: [{ ref: "a.png", hash, type: "image/png" }] });
	assert.equal(isConflicting(s, image("1"), image("2")), true);
	assert.equal(isConflicting(s, image("1"), change("10", "11")), false);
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

const hasQuote = (format: "html" | "markdown", source: string, quote: string): boolean => {
	try {
		return anchorOf(format, source, { quote }).quote === quote;
	} catch {
		return false;
	}
};
test("コメントの引用は、画面に表示される文章から探す", () => {
	const md = "# 題\n\n値は**太字**で、金額は$5と$6。A &amp; B。\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n";
	for (const quote of ["値は太字で", "金額は$5と$6", "A &amp; B", "甲"]) assert.ok(hasQuote("markdown", md, quote), quote);
	for (const quote of ["ない文", "**太字**"]) assert.ok(!hasQuote("markdown", md, quote), quote);
	const html = "<title>窓</title><p class=x>A&amp;B の<b>費用</b>\n です。</p><script>s='秘密'</script>";
	assert.ok(hasQuote("html", html, "A&B の費用です。"));
	for (const quote of ["秘密", "<b>費用</b>", "窓"]) assert.ok(!hasQuote("html", html, quote), quote);
	const marked = "## 詳細\n\n- 項目A\n1. 手順\n\n> 引用の\n> 続き\n\n![図の説明](a.png)\n\n\\*星\\*\n";
	for (const quote of ["詳細", "項目A", "手順", "引用の続き", "*星*"]) assert.ok(hasQuote("markdown", marked, quote), quote);
	for (const quote of ["## 詳細", "- 項目A", "1. 手順", "> 引用の", "図の説明"]) assert.ok(!hasQuote("markdown", marked, quote), quote);
});
test("引用が何か所もあるときは、前後の文字で1つに決める", () => {
	const md = "東の費用は高い。\n\n西の費用は安い。\n";
	assert.throws(() => anchorOf("markdown", md, { quote: "費用" }), /appears 2 times[\s\S]*東の[\s\S]*西の/);
	assert.throws(() => anchorOf("markdown", md, { quote: "費用", before: "北の" }), /No place matches before and after/);
	const anchor = anchorOf("markdown", md, { quote: "費用", before: "西の", after: "は" });
	assert.deepEqual(anchor, { quote: "費用", prefix: "東の費用は高い。西の", suffix: "は安い。" });
	const text = "東の費用は高い。西の費用は安い。";
	assert.equal(locateQuote(text, anchor)?.start, text.lastIndexOf("費用"));
});
test("本文を分けて返すとき、絵文字の途中で切らない", () => {
	const s = "あ😀い😀";
	assert.deepEqual(pageOf(s, 0, 2), { start: 0, end: 1 });
	assert.deepEqual(pageOf(s, 1, 1), { start: 1, end: 3 });
	assert.deepEqual(pageOf(s, 2, 10), { start: 1, end: 6 });
	for (const limit of [1, 2, 3, 4]) {
		let [out, next] = ["", 0];
		while (next < s.length) {
			const page = pageOf(s, next, limit);
			const part = s.slice(page.start, page.end);
			assert.ok(part.isWellFormed() && page.end > next);
			out += part;
			next = page.end;
		}
		assert.equal(out, s);
	}
});
test("新しい版の本文に合わせて、提案の位置を付け直す", () => {
	const s = "# 題\n\n期間9か月とする。\n予算は上限とする。\n\n同じ。\n同じ。\n";
	const insertAt = s.indexOf("\n\n同じ。");
	const insert = makeEdit(s, insertAt, insertAt, "（予備費を含む）");
	const run = (next: string, edit: Edit) => {
		const moved = followChanges(s, next)(edit);
		return moved && applyEdits(next, [moved]);
	};
	const shorter = s.replace("期間9か月", "期間は9か月");
	assert.equal(run(shorter, insert), shorter.replace("上限とする。", "上限とする。（予備費を含む）"));
	const longer = `前書き。\n\n${s.replace("予算は上限とする。", "予算は、上限とする。追記。")}`;
	assert.equal(run(longer, insert), longer.replace("上限とする。", "上限とする。（予備費を含む）"));
	const last = s.lastIndexOf("同じ。");
	const second = makeEdit(s, last, last + 2, "違う");
	assert.equal(run(longer, second), longer.replace("同じ。\n同じ。", "同じ。\n違う。"));
	assert.equal(run(s.replace("同じ。\n同じ。", "同じ。\n別物。"), second), undefined);
	const top = makeEdit(s, s.indexOf("期間"), s.indexOf("期間"), "移行の");
	const added = s.replace("期間", "新しい段落。\n\n期間");
	assert.equal(run(added, top), added.replace("期間", "移行の期間"));
});
test("同じ位置への挿入は、承認した順によらず同じ並びになる", () => {
	const s = "項目一\n";
	const [first, second] = [makeEdit(s, 3, 3, "漢字"), makeEdit(s, 3, 3, "Z")];
	const run = (done: Edit, rest: Edit, comesFirst: boolean) => {
		const next = applyEdits(s, [done]);
		const moved = rebaseEdit(s, [done], next, rest, comesFirst);
		return moved && applyEdits(next, [moved]);
	};
	assert.equal(run(first, second, true), "項目一Z漢字\n");
	assert.equal(run(second, first, false), "項目一Z漢字\n");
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
			{ ...proposal("p6", at(old, "消す文。", "x"), "pending"), author: "user", mine: true },
		],
		decidedProposals: [
			proposal("p4", at(old, "古い。", "新しい。"), "approved"),
			proposal("p5", at(old, "ない文", "x"), "rejected"),
		],
	};
	const text = now.replace(/\s+/g, "");
	const brief = briefStatus(status, now, (q) => text.split(q).length - 1);
	assert.deepEqual(Object.keys(brief).slice(0, 5), ["id", "title", "format", "version", "last_pushed_version"]);
	const [removed, images] = brief.human_edits ?? [];
	assert.equal(removed?.line, 5);
	assert.ok(removed?.after?.startsWith("残る文。"));
	assert.deepEqual(images, { version: 3 });
	assert.deepEqual(brief.open_comments, [
		{ id: "c1", quote: "甲。", body: "問", author: "ai@s" },
		{ id: "c2", quote: "同じ。", before: "前", body: "問", author: "ai@s" },
		{ id: "c3", body: "問", author: "ai@s" },
	]);
	const [plain, twice, image, stale] = brief.pending_proposals ?? [];
	assert.deepEqual(plain, { id: "p1", line: 5, old_text: "残る文。", new_text: "別の文。", author: "ai@s" });
	assert.equal(twice?.line, 3);
	assert.ok(twice?.before?.endsWith("乙。"));
	assert.deepEqual(image, { id: "p3", images: ["a.png"], author: "ai@s" });
	assert.equal(stale?.stale, true);
	assert.equal(stale && "line" in stale, false);
	assert.equal(stale?.author, "user");
	const [approved, lost] = brief.decided_proposals ?? [];
	assert.deepEqual(approved, {
		...{ id: "p4", status: "approved", line: 7, old_text: "古い。", new_text: "新しい。", author: "ai@s" },
	});
	assert.equal(lost?.status, "rejected");
	assert.equal(lost && "line" in lost, false);
	const none = { ...status, humanEdits: [], openComments: [], pendingProposals: [], decidedProposals: [] };
	assert.equal(Object.keys(briefStatus(none, now, () => 1)).length, 5);
});

test("人の書き換えを消す本文を見つけ、残っていれば何も返さない", () => {
	const base = "# 題\n\n古い文。\n\n対象は10例である。平均は5.2歳だった。\n\n最後の段落。\n";
	/** A string is the whole content of a push */
	const lost = (changes: Array<[string, string] | string>, next: string, from = base) => {
		let content = from;
		const steps = changes.map((change, i) => {
			const edits: Edit[] = [];
			if (typeof change === "string") content = change;
			else {
				const at = content.indexOf(change[0]);
				edits.push(makeEdit(content, at, at + change[0].length, change[1]));
				content = applyEdits(content, edits);
			}
			return { version: i + 2, content, edits };
		});
		const users = new Set(steps.filter((s) => s.edits.length > 0).map((s) => s.version));
		return lostEdits(from, steps, users, next).map((e) => [e.version, e.oldText, e.newText]);
	};
	const rewritten: [string, string] = ["古い文。", "人が直した文。"];
	// The file does not have the edit, whatever else is new in it
	assert.deepEqual(lost([rewritten], base), [[2, "古い", "人が直した"]]);
	assert.equal(lost([rewritten], `${base}\n加えた。\n`).length, 1);
	assert.equal(lost([rewritten], "# 別\n\n全く異なる内容。\n").length, 1);
	// The file has the edit
	const merged = base.replace(...rewritten);
	assert.deepEqual(lost([rewritten], `${merged}\n加えた。\n`), []);
	assert.deepEqual(lost([rewritten], merged.replace("5.2歳", "6歳")), []);
	// Moved, or in a sentence that was reworded around it
	const moved = `${merged.replace("人が直した文。\n\n", "")}\n人が直した文。\n`;
	assert.deepEqual(lost([rewritten], moved), []);
	const reworded = base.replace("対象は10例である。", "12例を対象とした。");
	assert.deepEqual(lost([["10", "12"]], reworded), []);
	assert.equal(lost([["10", "12"]], reworded.replace("12", "10")).length, 1);
	// Only one of two edits was merged
	const both: Array<[string, string]> = [["10", "12"], ["5.2", "6.3"]];
	assert.deepEqual(lost(both, base.replace("10", "12")), [[3, "5.2", "6.3"]]);
	// Deleted text is back
	const deleted: [string, string] = ["平均は5.2歳だった。", ""];
	assert.deepEqual(lost([deleted], base), [[2, "平均は5.2歳だった。", ""]]);
	assert.deepEqual(lost([deleted], `${base.replace(...deleted)}\n加えた。\n`), []);
	assert.equal(lost([["最後の", "最後"]], base.replace("段落。", "段落である。")).length, 1);
	// The two markers are one place
	assert.deepEqual(lost([["古い文", "**古い文**"]], base), [[2, "古い文", "**古い文**"]]);
	// The user changed it back
	assert.deepEqual(lost([rewritten, ["人が直した文。", "古い文。"]], `${base}\n加えた。\n`), []);
	const html = "<ul>\n  <li>一</li>\n  <li>二</li>\n</ul>\n";
	assert.deepEqual(lost([["一", "一番目"]], "<ul><li>一番目</li><li>二</li></ul>", html), []);
	assert.equal(lost([["  <li>二</li>\n", ""]], html, html).length, 1);
	// Deleted at the start or the end, or between lines that are almost the same
	for (const text of ["# 題\n\n", "\n最後の段落。\n", "最後の段落。\n"])
		assert.equal(lost([[text, ""]], base).length, 1, text);
	const list = "- [ ] Check the API docs\n- [ ] Check the CLI docs\n- [ ] Check the UI docs\n";
	assert.equal(lost([["- [ ] Check the CLI docs\n", ""]], list, list).length, 1);
	// Deleted text is back with changes in it, or in the lines around it
	const updated = base.replace("10例", "11例");
	assert.equal(lost([["対象は10例である。平均は5.2歳だった。\n\n", ""]], updated).length, 1);
	const table = "| 東京 | 10 |\n| 大阪 | 12 |\n| 福岡 | 8 |\n";
	const figures = table.replace("10", "11").replace("8", "9");
	assert.equal(lost([["| 大阪 | 12 |\n", ""]], figures, table).length, 1);
	const others = figures.replace("| 大阪 | 12 |\n", "");
	assert.deepEqual(lost([["| 大阪 | 12 |\n", ""]], others, table), []);
	// Added text was moved, renumbered, or aligned
	const added: [string, string] = ["最後の", "## 1. 限界\n\n症例が少ない。\n\n最後の"];
	const last = `${base}\n## 1. 方法\n\n方法。\n\n## 2. 限界\n\n症例が少ない。\n`;
	assert.deepEqual(lost([added], last), []);
	const cells: [string, string] = ["最後の", "|名|数|\n|---|---|\n|甲|1|\n\n最後の"];
	const aligned = "| 名 | 数  |\n| -- | --- |\n| 甲 | 1   |\n\n最後の";
	assert.deepEqual(lost([cells], base.replace("最後の", aligned)), []);
	assert.deepEqual(lost([["\n\n最後", "\n\n\n最後"]], `${base}\n加えた。\n`), []);
	// The same digits are there for another reason
	const year = base.replace("対象は10例である。", "2012年以降の10例を対象とする。");
	assert.equal(lost([["10", "12"]], year).length, 1);
	// An edit is followed through pushes that move it, or that change every line
	const after = "# 題\n\n対象は10例である。平均は5.2歳だった。\n\n最後の段落。\n\n人が直した文。\n";
	assert.equal(lost([rewritten, after], base).length, 1);
	assert.deepEqual(lost([rewritten, after], `${after}\n加えた。\n`), []);
	const rows = (indent: string, text: string): string =>
		`<ul>\n${Array.from({ length: 1200 }, (_, i) => `${indent}<li>${i} ${i === 5 ? text : "項目"}</li>\n`).join("")}</ul>\n`;
	const pushed = rows("  ", "西館");
	assert.equal(lost([["東館", "西館"], pushed], rows("  ", "東館"), rows("", "東館")).length, 1);
	assert.deepEqual(lost([["東館", "西館"], pushed], `${pushed}<p>追記</p>\n`, rows("", "東館")), []);
	// A long passage was added next to it
	const passage = "この節では方法を詳しく説明する。".repeat(100);
	const long = merged.replace("# 題\n", `# 題\n\n${passage}\n`).replace("5.2歳", "6歳");
	assert.deepEqual(lost([rewritten], long), []);
	assert.equal(lost([rewritten, long], base).length, 1);
	// The text next to a deletion has changed since
	const gone: [string, string] = ["古い文。\n\n", ""];
	const pushes = "# 別の題\n\n症例は10例とした。平均は5.2歳だった。\n\n最後の段落。\n";
	const back = pushes.replace("症例は", "古い文。\n\n症例は");
	assert.equal(lost([gone, pushes], back).length, 1);
	assert.deepEqual(lost([gone, pushes], `${pushes}\n加えた。\n`), []);
	// Text that a push added inside the edit does not belong to the user
	const section: [string, string] = ["最後の段落。", "人の一つ目の段落。\n\n人の二つ目の段落。"];
	const mixed = base.replace("最後の段落。", "人の一つ目の段落。\n\nAIの説明。\n\n人の二つ目の段落。");
	assert.deepEqual(lost([section, mixed], mixed.replace("AIの説明。", "書き直した。")), []);
	assert.equal(lost([section, mixed], mixed.replace("人の一つ目の段落。\n\n", "")).length, 1);
	// The rest is still followed after a push that was allowed to change a part
	const fixed = base.replace("最後の段落。", "人の一つ目の段落。\n\n人の２番目の段落。");
	assert.equal(lost([section, fixed], base).length, 1);
	const item: [string, string] = ["1. 一\n", "1. 一\n2. 人が加えた項目\n"];
	const numbered = "1. 新しい項目\n2. 一\n3. 人が加えた項目\n";
	assert.deepEqual(lost([item], numbered, "1. 一\n"), []);
	assert.equal(lost([item, numbered], "1. 新しい項目\n2. 一\n", "1. 一\n").length, 1);
	// The section below the edit was moved away
	const parts = ["## 受付\n\n受付は9時に始める。名札は配る。\n", "## 会費\n\n会費は千円。\n", "## 懇親会\n\n懇親会は18時。\n"];
	const order = (...indexes: number[]): string => indexes.map((i) => parts[i]).join("\n");
	const plan = order(0, 1, 2);
	const inserted: [string, string] = ["## 会費", "駅から歩く。\n\n## 会費"];
	assert.deepEqual(lost([inserted], order(0, 2, 1).replace("## 懇", "駅から歩く。\n\n## 懇"), plan), []);
	// The edits are followed when their section is moved, not mistaken for the same text elsewhere
	const hour: [string, string] = ["9時", "18時"];
	const later = order(1, 2, 0).replace("9時", "18時");
	assert.deepEqual(lost([hour, later], later.replace("懇親会は18時", "懇親会は19時"), plan), []);
	assert.equal(lost([hour, later], order(1, 2, 0), plan).length, 1);
	const cut: [string, string] = ["名札は配る。", ""];
	assert.equal(lost([cut], order(1, 2, 0), plan).length, 1);
	assert.deepEqual(lost([cut], order(1, 2, 0).replace("名札は配る。", ""), plan), []);
	assert.equal(lost([cut, order(1, 2, 0).replace("名札は配る。", "")], order(1, 2, 0), plan).length, 1);
	// An edit that a push was allowed to undo does not come up again
	assert.deepEqual(lost([rewritten, `${base}\n加えた。\n`], `${base}\n別の文。\n`), []);
});

test("続けて行った書き換えを1回分にまとめても、結果は同じになる", () => {
	const source = "一つ目の文。二つ目の文。三つ目の文。";
	const step = (content: string, before: string, after: string) => {
		const at = content.indexOf(before);
		const edits = [makeEdit(content, at, at + before.length, after)];
		return { edits, content: applyEdits(content, edits) };
	};
	const a = step(source, "二つ目", "次");
	const b = step(a.content, "次の文", "次の長い文");
	const merged = mergeEdits(source, a.edits, a.content, b.edits);
	assert.equal(merged.length, 1);
	assert.equal(applyEdits(source, merged), b.content);
	const back = step(a.content, "次", "二つ目");
	assert.deepEqual(mergeEdits(source, a.edits, a.content, back.edits), []);

	let seed = 7;
	const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
	const change = (content: string) => {
		const cuts = Array.from({ length: 2 + 2 * random(3) }, () => random(content.length + 1));
		cuts.sort((x, y) => x - y);
		const edits = [];
		for (let i = 0; i < cuts.length; i += 2) {
			const [from = 0, to = 0] = [cuts[i], cuts[i + 1]];
			// Two edits never touch the same position
			if (i > 0 && from <= (cuts[i - 1] ?? 0)) continue;
			edits.push(makeEdit(content, from, to, "xyz".slice(0, random(4))));
		}
		return { edits, content: applyEdits(content, edits) };
	};
	for (let i = 0; i < 3000; i++) {
		const start = Array.from({ length: 5 + random(20) }, () => "abc"[random(3)]).join("");
		const first = change(start);
		const second = change(first.content);
		const all = mergeEdits(start, first.edits, first.content, second.edits);
		assert.equal(applyEdits(start, all), second.content);
		const third = change(second.content);
		const more = mergeEdits(start, all, second.content, third.edits);
		assert.equal(applyEdits(start, more), third.content);
	}
});
