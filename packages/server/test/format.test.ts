import { ChangeSet, EditorState, type TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vite-plus/test";
import {
	changeTable,
	emptyTable,
	formatsOf,
	insertAfter,
	setBlock,
	setCodeBlock,
	setHeading,
	setLink,
	toggleInline,
} from "../ui/src/markdown/format.ts";
import { markdownText } from "@hikidashi/core/markdown";
import { difference, hunks } from "../ui/src/markdown/difference.ts";
import { analyze, parse, type Range, type Syntax } from "../ui/src/markdown/syntax.ts";

type Make = (state: EditorState, syntax: Syntax, range: Range) => TransactionSpec | undefined;
/**
 * Applies formatting to the range marked with 〔〕 and returns the resulting content and the selected
 * text
 */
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
		// Markdown does not read a run of markers between letters as the start of formatting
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
	it("表のソースで複数のセルを選ぶと、セルごとに付けて外せる", () => {
		const table = (row: string) => `| a | b |\n|---|---|\n${row}`;
		const [bold = ""] = run(table("〔| 一 | 二\\|三 |〕"), inline("strong")) ?? [];
		expect(bold).toBe(table("| **一** | **二\\|三** |"));
		const row = bold.lastIndexOf("\n") + 1;
		expect(run(`${bold.slice(0, row)}〔${bold.slice(row)}〕`, inline("strong"))?.[0]).toBe(
			table("| 一 | 二\\|三 |"),
		);
		expect(run(`〔${table("| 一 | 二 |")}〕`, inline("strong"))?.[0]).toBe(
			"| **a** | **b** |\n|---|---|\n| **一** | **二** |",
		);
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

describe("表の行と列", () => {
	const table = ["| a | b |", "|:--|---|", "| 1 | x \\| y |", "2 | z"];
	it("行を加え、削除する", () => {
		expect(changeTable(table, "addRow", 0, 0)).toEqual(table.toSpliced(2, 0, "|  |  |"));
		expect(changeTable(table, "addRow", 2, 1)).toEqual([...table, "|  |  |"]);
		expect(changeTable(table, "removeRow", 1, 0)).toEqual(table.toSpliced(2, 1));
		expect(changeTable(table, "removeRow", 0, 0)).toEqual(table);
	});
	it("列を加え、削除する", () => {
		expect(changeTable(table, "addColumn", 1, 0)).toEqual([
			"| a |  | b |",
			"|:--|---|---|",
			"| 1 |  | x \\| y |",
			"|2 |  | z|",
		]);
		expect(changeTable(table, "removeColumn", 0, 0)).toEqual([
			"| b |",
			"|---|",
			"| x \\| y |",
			"| z|",
		]);
		expect(changeTable(["| a |", "|---|"], "removeColumn", 0, 0)).toEqual(["| a |", "|---|"]);
	});
	it("引用とリストの中の表でも、行頭の記号を残す", () => {
		expect(changeTable(["> | a |", "> |---|", "> | 1 |"], "addColumn", 0, 0)).toEqual([
			"> | a |  |",
			"> |---|---|",
			"> | 1 |  |",
		]);
		expect(changeTable(["- | a | b |", "  |---|---|"], "removeColumn", 0, 1)).toEqual([
			"- | a |",
			"  |---|",
		]);
		expect(changeTable(["- | a | b |", "  |---|---|"], "addRow", 0, 1)[2]).toBe("  |  |  |");
	});
});

describe("引用を探す文章", () => {
	// add_comment accepts a quote only if the editor can find it, so both must see the same text
	it.each([
		"# 見出し\n\n本文の**太字**と*斜体*と`code`と~~取消~~。\n",
		"見出し\n====\n\n- 項目A\n  - 項目B\n1. 手順\n- [x] 済み\n",
		"> 引用の一行目\n> 二行目\n\n---\n\n終わり\n",
		"| 甲 | 乙 |\n|---|:-:|\n| **1** | a\\|b |\n|  | 3 |\n",
		"![図の説明](a.png) と [リンク](https://example.com) と https://example.com/x\n",
		"金額は$5と$6。\n\n式は$x^2$と\n\n$$\ny = 1\n$$\n\nA &amp; B と \\*星\\*\n",
		"```js\nconst a = 1; // *x*\n```\n\n    字下げ\n",
		"---\ntitle: 題\n---\n\n<b>生の</b>HTML<!-- 隠す -->と10~20。\n",
		"注の付いた文[^1]。\n\n[^1]: 注の 中身。\n\n[参照][r]\n\n[r]: https://example.com\n",
	])("%j", (source) => {
		const { doc } = EditorState.create({ doc: source });
		expect(markdownText(source)).toBe(analyze(doc, parse(source)).plain);
	});
});

describe("新しい版との差分", () => {
	/** Adds text after a word while the version with after arrives */
	const merge = (before: string, after: string, word: string): string => {
		const at = before.indexOf(word) + word.length;
		const typed = ChangeSet.of({ from: at, insert: "★" }, before.length, "\n");
		const local = typed.map(difference(before, after), true);
		return local.apply(EditorState.create({ doc: after }).doc).toString();
	};

	it("書き換え中の段落に、前への段落の追加と変更が同時に届いても、同じ段落に残る", () => {
		const before = "# 題\n\n本文の一つ目。\n\n本文の二つ目。\n";
		const after = "# 題\n\n加えた段落。\n\n本文(改)の一つ目。\n\nもう一つ。\n\n本文の二つ目。\n";
		expect(merge(before, after, "一つ目。")).toBe(after.replace("一つ目。", "一つ目。★"));
	});

	it("表の列が増えても、書き換え中のセルに残る", () => {
		const before = "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n";
		const after = "| a | b | c |\n|---|---|---|\n| 1 | 2 |  |\n| 3 | 4 |  |\n";
		expect(merge(before, after, "| 3")).toBe(after.replace("| 3", "| 3★"));
	});

	it("長い文書の全部の段落が変わり、段落が増えても、書いている段落に残る", () => {
		const text = (word: string, more: number): string =>
			Array.from({ length: 150 }, (_, i) => `段落${i}番の本文${word}。続きの文${i}。`)
				.toSpliced(3, 0, ...Array.from({ length: more }, () => "追加の段落"))
				.join("\n\n");
		const after = text("である", 1);
		expect(merge(text("です", 0), after, "続きの文50。")).toBe(
			after.replace("続きの文50。", "続きの文50。★"),
		);
	});

	it("差分を当てると、必ず新しい版になる", () => {
		let seed = 1;
		const pick = (n: number): number => {
			seed = (seed * 48271) % 2147483647;
			return seed % n;
		};
		const line = (): string =>
			["", "", "本文です。", "別の行", "| a | b |", "本文です"][pick(6)] ?? "";
		const text = (): string => Array.from({ length: pick(9) }, line).join("\n");
		for (let i = 0; i < 2000; i++) {
			const [before, after] = [text(), text()];
			const doc = EditorState.create({ doc: before }).doc;
			expect(difference(before, after).apply(doc).toString()).toBe(after);
		}
	});

	it("提案では、列の追加を1つの変更にまとめる", () => {
		const base = "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\n後。\n";
		const next = "| a |  | b |\n|---|---|---|\n| 1 |  | 2 |\n| 3 |  | 4 |\n\n後です。\n";
		const changes = difference(base, next);
		expect(hunks({ base, changes }, next, true)).toHaveLength(2);
		expect(hunks({ base, changes }, next).length).toBeGreaterThan(2);
	});
});
