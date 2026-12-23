import { EditorState, type TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vite-plus/test";
import {
	emptyTable,
	formatsOf,
	insertAfter,
	setBlock,
	setCodeBlock,
	setHeading,
	setLink,
	toggleInline,
} from "../ui/src/markdown/format.ts";
import { analyze, parse, type Range, type Syntax } from "../ui/src/markdown/syntax.ts";

type Make = (state: EditorState, syntax: Syntax, range: Range) => TransactionSpec | undefined;
/** 〔〕で選んだ範囲に書式を付け、結果の本文と、選ばれている文字を返す */
function open(marked: string) {
	const from = marked.indexOf("〔");
	const to = marked.indexOf("〕") - 1;
	const doc = marked.replace(/[〔〕]/g, "");
	const state = EditorState.create({ doc });
	return { state, syntax: analyze(state.doc, parse(doc)), range: { from, to } };
}
function run(marked: string, make: Make): [string, string] | undefined {
	const { state, syntax, range } = open(marked);
	const spec = make(state, syntax, range);
	if (!spec) return undefined;
	const next = state.update(spec).state;
	const { from, to } = next.selection.main;
	return [next.doc.toString(), next.sliceDoc(from, to)];
}
const inline =
	(kind: Parameters<typeof toggleInline>[3]): Make =>
	(...at) =>
		toggleInline(...at, kind);
const block =
	(kind: Parameters<typeof setBlock>[3]): Make =>
	(...at) =>
		setBlock(...at, kind);
const heading =
	(level: number): Make =>
	(...at) =>
		setHeading(...at, level);

describe("文字の装飾", () => {
	it("付けて外すと元に戻る", () => {
		for (const [kind, mark] of [
			["strong", "**"],
			["em", "*"],
			["strike", "~~"],
			["code", "`"],
			["math", "$"],
		] as const) {
			const on = run("前の〔文章〕です。", inline(kind));
			expect(on).toEqual([`前の${mark}文章${mark}です。`, "文章"]);
			expect(run(`前の${mark}〔文章〕${mark}です。`, inline(kind))).toEqual([
				"前の文章です。",
				"文章",
			]);
		}
	});
	it("端の空白、行頭の記号、空行を除き、行ごとに付ける", () => {
		expect(run("a〔 word 〕b", inline("strong"))?.[0]).toBe("a **word** b");
		expect(run("〔- 一\n- 二\n\n## 三〕", inline("strong"))?.[0]).toBe(
			"- **一**\n- **二**\n\n## **三**",
		);
	});
	it("約物が内側にあって装飾と読まれないときは、約物を外に出す", () => {
		expect(run("これは〔「重要」〕です", inline("strong"))?.[0]).toBe("これは「**重要**」です");
		expect(run("これは〔重要。〕次の文", inline("strong"))?.[0]).toBe("これは**重要**。次の文");
		expect(run("これは〔。〕次の文", inline("strong"))).toBeUndefined();
	});
	it("途中まで重なる装飾は、互い違いにならない", () => {
		expect(run("一**二〔三**四〕五", inline("strong"))?.[0]).toBe("一**二三四**五");
		expect(run("一 **二〔三** 四〕 五", inline("strike"))?.[0]).toBe("一 ~~**二三** 四~~ 五");
		expect(run("一 `二〔三` 四〕 五", inline("strong"))?.[0]).toBe("一 **`二三` 四** 五");
		// 文字に挟まれた記号の並びは、Markdown では装飾の始まりと読まれない
		expect(run("一**〔二〕**三", inline("strike"))).toBeUndefined();
		expect(run("**一**〔二〕三", inline("strong"))?.[0]).toBe("**一二**三");
		expect(run("**〔一〕** 二", inline("em"))?.[0]).toBe("***一*** 二");
	});
	it("コードの中では付けず、表のセルでは文字の装飾だけにする", () => {
		const scope = (text: string) => {
			const { state, syntax, range } = open(text);
			return formatsOf(state, syntax, range).scope;
		};
		expect(scope("```\n〔code〕\n```")).toBe("none");
		expect(scope("---\ntitle: 〔題〕\n---\n本文")).toBe("none");
		expect(scope("| a | b |\n|---|---|\n| 〔一〕 | 二 |")).toBe("inline");
		expect(scope("〔本文〕")).toBe("all");
		expect(run("| a | b |\n|---|---|\n| 〔一〕 | 二 |", inline("strong"))?.[0]).toContain(
			"| **一** |",
		);
	});
	it("リンクにして、URL を選んだ状態にする", () => {
		expect(run("詳細は〔資料〕を見る", setLink)).toEqual([
			"詳細は[資料](https://)を見る",
			"https://",
		]);
		expect(run("[〔資料〕](https://a.example/)", setLink)?.[1]).toBe("https://a.example/");
	});
});

describe("行の書式", () => {
	it("見出しの段階を変え、同じ段階なら本文に戻す", () => {
		expect(run("〔題〕", heading(2))).toEqual(["## 題", "題"]);
		expect(run("# 〔題〕 #", heading(3))?.[0]).toBe("### 題");
		expect(run("## 〔題〕", heading(2))?.[0]).toBe("題");
		expect(run("〔題〕\n===\n\n本文", heading(2))?.[0]).toBe("## 題\n\n本文");
		expect(run("- 〔題〕", heading(1))?.[0]).toBe("# 題");
	});
	it("リストにし、種類を変え、元に戻す", () => {
		expect(run("〔一\n二〕\n本文", block("bullet"))?.[0]).toBe("- 一\n- 二\n\n本文");
		expect(run("〔- 一\n  - 二\n  - 三\n- 四〕", block("number"))?.[0]).toBe(
			"1. 一\n   1. 二\n   2. 三\n2. 四",
		);
		expect(run("〔1. 一\n   1. 二\n2. 三〕", block("task"))?.[0]).toBe(
			"- [ ] 一\n  - [ ] 二\n- [ ] 三",
		);
		expect(run("1. 一\n〔二〕", block("number"))?.[0]).toBe("1. 一\n2. 二");
		expect(run("〔- 一\n- 二〕", block("bullet"))?.[0]).toBe("一\n二");
		expect(run("〔- [x] 一〕", block("task"))?.[0]).toBe("一");
	});
	it("引用とコードブロックにする", () => {
		expect(run("〔一\n\n二〕\n三", block("quote"))?.[0]).toBe("> 一\n>\n> 二\n\n三");
		expect(run("〔> 一\n>\n> 二〕", block("quote"))?.[0]).toBe("一\n\n二");
		expect(run("〔a ``` b〕", setCodeBlock)?.[0]).toBe("````\na ``` b\n````");
	});
	it("表は段落のすぐ後に、表として読まれる形で加える", () => {
		const insert = (marked: string) => {
			const { state, syntax, range } = open(marked);
			const { spec, at } = insertAfter(state, syntax, range, emptyTable(3, 2));
			const text = state.update(spec).state.doc.toString();
			const table = analyze(state.update(spec).state.doc, parse(text)).spans.find(
				(s) => s.kind === "table",
			);
			expect(table?.from).toBe(at);
			expect(table?.kind === "table" && table.table.rows.map((r) => r.length)).toEqual([3, 3, 3]);
			return text;
		};
		expect(insert("〔一〕\n続き\n\n二")).toMatch(
			/^一\n続き\n\n\|.*\n\|---\|---\|---\|\n.*\n.*\n\n二$/,
		);
		expect(insert("〔一〕")).toMatch(/^一\n\n\|/);
		expect(insert("一\n〔```\na\n\nb〕\n```\n\n二")).toMatch(/b\n```\n\n\|/);
	});
});
