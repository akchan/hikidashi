import { describe, expect, it } from "vite-plus/test";
import { hunksOf, rowsOf, type Row } from "../ui/src/diff.ts";

const SIGNS = { same: " ", removed: "-", added: "+", note: "" };
/** Writes the rows as diff -u does, with the marked words in 〔〕 */
const show = (rows: Row[]): string[] =>
	rows.map(
		({ kind, parts }) =>
			SIGNS[kind] + parts.map((p) => (p.isMarked ? `〔${p.text}〕` : p.text)).join(""),
	);
const lines = (count: number): string[] => Array.from({ length: count }, (_, i) => `行${i + 1}`);

describe("差分の表示", () => {
	it("変更の前後 3 行と見出しを、diff -u と同じ形にする", () => {
		const before = lines(20);
		const after = before.with(9, "書き換えた行10").toSpliced(19, 0, "加えた行");
		const [first, second, ...rest] = hunksOf(`${before.join("\n")}\n`, `${after.join("\n")}\n`);
		expect(rest).toEqual([]);
		expect(first?.header).toBe("@@ -7,7 +7,7 @@");
		expect(show(first?.rows ?? [])).toEqual([
			" 行7",
			" 行8",
			" 行9",
			"-行10",
			"+〔書き換えた〕行10",
			" 行11",
			" 行12",
			" 行13",
		]);
		expect(second?.header).toBe("@@ -17,4 +17,5 @@");
		expect(second?.rows.map((r) => [r.before, r.after])).toEqual([
			[17, 17],
			[18, 18],
			[19, 19],
			[undefined, 20],
			[20, 21],
		]);
	});

	it("空の文書との差分と、末尾の改行だけの差分を出す", () => {
		expect(hunksOf("", "a\nb\n").map((h) => [h.header, show(h.rows)])).toEqual([
			["@@ -0,0 +1,2 @@", ["+a", "+b"]],
		]);
		expect(hunksOf("a\n", "").map((h) => h.header)).toEqual(["@@ -1 +0,0 @@"]);
		expect(hunksOf("a", "a\n").flatMap((h) => show(h.rows))).toEqual([
			"-a",
			"\\ No newline at end of file",
			"+a",
		]);
		expect(hunksOf("a\n", "a\n")).toEqual([]);
	});

	it("提案の一部の文でも、変わらない行を残し、変わった語だけに印を付ける", () => {
		expect(show(rowsOf("100円", "900円"))).toEqual(["-〔100〕円", "+〔900〕円"]);
		expect(show(rowsOf("題\n古い文です。\n終わり", "題\n新しい文です。\n終わり"))).toEqual([
			" 題",
			"-〔古〕い文です。",
			"+〔新し〕い文です。",
			" 終わり",
		]);
		expect(show(rowsOf("", "加えた文"))).toEqual(["+加えた文"]);
		expect(show(rowsOf("消す文\n", ""))).toEqual(["-消す文", "-"]);
		expect(show(rowsOf("文", "文\n\n次の段落"))).toEqual([" 文", "+", "+次の段落"]);
		expect(rowsOf("同じ", "同じ")).toEqual([]);
	});

	it("空白や記号だけの変更にも、必ず印を付ける", () => {
		expect(show(rowsOf("--- ", "---"))).toEqual(["----〔 〕", "+---"]);
		expect(show(rowsOf("a\n  \nb", "a\n\nb"))).toEqual([" a", "-〔  〕", "+", " b"]);
	});

	it("変わった行が多すぎるときも、すぐに全部の行を出す", () => {
		const make = (sign: string) => Array.from({ length: 20_000 }, (_, i) => `${sign}${i}`);
		const text = (list: string[]) => ["先頭", ...list, "", "末尾"].join("\n");
		const started = performance.now();
		const [hunk, ...rest] = hunksOf(text(make("a")), text(make("b")));
		expect(performance.now() - started).toBeLessThan(3000);
		expect(rest).toEqual([]);
		expect(hunk?.header).toBe("@@ -1,20003 +1,20003 @@");
		expect(show(hunk?.rows ?? [])).toEqual([
			" 先頭",
			...make("-a"),
			...make("+b"),
			" ",
			" 末尾",
			"\\ No newline at end of file",
		]);
	});

	it("行の全体が変わったときは、行の色だけにする", () => {
		expect(show(rowsOf("- apple.", "- orange."))).toEqual(["-- apple.", "+- orange."]);
		// Only the line that shares words with the old one gets marks
		expect(show(rowsOf("the old text", "the new text\nanother line"))).toEqual([
			"-the 〔old〕 text",
			"+the 〔new〕 text",
			"+another line",
		]);
	});
});
