import { isolateHistory } from "@codemirror/commands";
import {
	Text,
	type ChangeSpec,
	type EditorState,
	type Line,
	type TransactionSpec,
} from "@codemirror/state";
import { analyze, parse, type Range, type Syntax } from "./syntax.ts";

export type Inline = "strong" | "em" | "strike" | "code" | "math";
export type Block = "bullet" | "number" | "task" | "quote";
export type Formats = {
	/** 書式を付けられる範囲。コードの中では none、表のセルの中では inline */
	scope: "none" | "inline" | "all";
	inline: Set<Inline>;
	/** 見出しの段階。本文なら 0、混ざっていれば undefined */
	heading: number | undefined;
	block: Block | undefined;
};

const MARKS: Record<Inline, string> = {
	strong: "**",
	em: "*",
	strike: "~~",
	code: "`",
	math: "$",
};
const CLASSES: Record<string, Inline> = {
	"md-strong": "strong",
	"md-em": "em",
	"md-strike": "strike",
	"md-code-inline": "code",
};
/** open と close は、前後の記号の長さ */
type Node = Range & { kind: Inline | "link" | "image"; open: number; close: number };

function nodesOf({ spans }: Syntax): Node[] {
	const hides = new Map<string, Range[]>();
	for (const s of spans) {
		if (s.kind !== "hide") continue;
		const key = `${s.owner.from}:${s.owner.to}`;
		hides.set(key, [...(hides.get(key) ?? []), s]);
	}
	return spans.flatMap((s): Node[] => {
		const { from, to } = s;
		if (s.kind === "image") return [{ from, to, kind: "image", open: 0, close: 0 }];
		if (s.kind === "math" && !s.block) {
			const size = (to - from - s.tex.length) / 2 >= 2 ? 2 : 1;
			return [{ from, to, kind: "math", open: size, close: size }];
		}
		if (s.kind !== "style") return [];
		const kind = CLASSES[s.class] ?? (s.class === "md-link" ? "link" : undefined);
		if (!kind) return [];
		const marks = hides.get(`${from}:${to}`) ?? [];
		const first = marks.find((m) => m.from === from);
		const last = marks.findLast((m) => m.to === to);
		return [
			{
				from,
				to,
				kind,
				open: first ? first.to - first.from : 0,
				close: last ? last.to - last.from : 0,
			},
		];
	});
}

/** 行の先頭の記号。引用、見出し、リスト、チェックボックスの順に並ぶ */
function prefixOf(text: string) {
	const [all = "", indent = "", quote = "", heading = "", marker = "", task = ""] =
		/^(\s*)((?:>\s?)*)(?:(#{1,6})(?:\s+|$)|([-+*]|\d+[.)])\s+(\[[ xX]\](?:\s+|$))?)?/.exec(text) ??
		[];
	const list: Block | undefined =
		marker === "" ? undefined : task ? "task" : /\d/.test(marker) ? "number" : "bullet";
	return { length: all.length, indent, quote, heading: heading.length, list };
}

type Row = Line & { blocked: boolean; underline: boolean; heading: number };
function rowsOf(state: EditorState, syntax: Syntax, range: Range): Row[] {
	const classes = new Map(syntax.lines.map((l) => [l.from, l.class]));
	const blocks = syntax.spans.filter((s) => s.kind === "table" || (s.kind === "math" && s.block));
	const rows: Row[] = [];
	for (let at = range.from; at <= range.to;) {
		const line = state.doc.lineAt(at);
		at = line.to + 1;
		// 行の先頭だけにかかる選択では、その行を含めない
		if (line.from === range.to && range.from < range.to) break;
		const name = classes.get(line.from) ?? "";
		const level = Number(/md-h(\d)/.exec(name)?.[1] ?? 0);
		const { heading } = prefixOf(line.text);
		rows.push(
			Object.assign(Object.create(line) as Line, {
				blocked:
					/md-(code|html|front)/.test(name) ||
					blocks.some((b) => b.from <= line.to && b.to >= line.from),
				underline: level > 0 && heading === 0 && /^\s*(=+|-+)\s*$/.test(line.text),
				heading: level,
			}),
		);
	}
	return rows;
}
const writable = (rows: Row[]): Row[] =>
	rows.filter((r) => !r.blocked && !r.underline && r.text.trim() !== "");

const tableAt = (syntax: Syntax, range: Range): boolean =>
	syntax.spans.some((s) => s.kind === "table" && s.from <= range.from && range.to <= s.to);

/** 文字の書式を付ける範囲。行ごとに分け、行頭の記号と端の空白を除く */
function segmentsOf(state: EditorState, syntax: Syntax, range: Range): Range[] {
	const trim = (from: number, to: number): Range[] => {
		const text = state.sliceDoc(from, to);
		if (text.trim() === "") return [];
		return [{ from: from + text.search(/\S/), to: to - (text.length - text.trimEnd().length) }];
	};
	if (tableAt(syntax, range)) return trim(range.from, range.to);
	return writable(rowsOf(state, syntax, range)).flatMap((row) => {
		const from = Math.max(range.from, row.from + prefixOf(row.text).length);
		const to = Math.min(range.to, row.to);
		return from < to ? trim(from, to) : [];
	});
}
const covers = (nodes: Node[], kind: Node["kind"], s: Range): Node | undefined =>
	nodes.find((n) => n.kind === kind && n.from <= s.from && s.to <= n.to);

export function formatsOf(state: EditorState, syntax: Syntax, range: Range): Formats {
	const inline = new Set<Inline>();
	const none: Formats = { scope: "none", inline, heading: undefined, block: undefined };
	const segments = segmentsOf(state, syntax, range);
	const nodes = nodesOf(syntax);
	if (segments.every((s) => covers(nodes, "image", s))) return none;
	for (const kind of Object.keys(MARKS) as Inline[])
		if (segments.every((s) => covers(nodes, kind, s))) inline.add(kind);
	if (tableAt(syntax, range)) return { ...none, scope: "inline" };
	const rows = writable(rowsOf(state, syntax, range));
	const only = <T>(values: T[]): T | undefined =>
		new Set(values).size === 1 ? values[0] : undefined;
	const prefixes = rows.map((r) => prefixOf(r.text));
	return {
		scope: "all",
		inline,
		heading: only(rows.map((r) => r.heading)),
		block:
			only(prefixes.map((p) => p.list)) ??
			(prefixes.every((p) => p.quote !== "") ? "quote" : undefined),
	};
}

const done = (state: EditorState, range: Range, changes: ChangeSpec[]): TransactionSpec => {
	const set = state.changes(changes);
	const anchor = set.mapPos(range.from, 1);
	return {
		changes: set,
		selection: { anchor, head: Math.max(anchor, set.mapPos(range.to, -1)) },
		annotations: isolateHistory.of("full"),
		userEvent: "input.format",
	};
};

/** 途中まで重なる装飾は全体を含める。記号が互い違いになると、装飾として読まれないため */
function widen(segment: Range, nodes: Node[], kind: Node["kind"]): Range {
	let { from, to } = segment;
	for (let isStable = false; !isStable;) {
		isStable = true;
		for (const n of nodes) {
			if (n.to < from || n.from > to) continue;
			const touches = n.to === from || n.from === to;
			// コードと数式と画像の中には、ほかの装飾を付けられない
			const isWhole = n.kind === "code" || n.kind === "math" || n.kind === "image";
			const inOpen = n.from < from && from < n.from + n.open;
			const inClose = n.to - n.close < to && to < n.to;
			const crosses = (n.from < from && n.to < to) || (n.from > from && n.to > to);
			const joins = touches
				? n.kind === kind
				: n.kind === kind || isWhole || inOpen || inClose || crosses;
			if (!joins || (n.from >= from && n.to <= to)) continue;
			from = Math.min(from, n.from);
			to = Math.max(to, n.to);
			isStable = false;
		}
	}
	return { from, to };
}
const PUNCTUATION = /[\p{P}\p{S}]/u;

/** 文字の装飾を付けるか外す。装飾として読まれる形にできなければ undefined */
export function toggleInline(
	state: EditorState,
	syntax: Syntax,
	range: Range,
	kind: Inline,
): TransactionSpec | undefined {
	const nodes = nodesOf(syntax);
	const segments = segmentsOf(state, syntax, range);
	if (segments.length === 0) return undefined;
	const covering = segments.map((s) => covers(nodes, kind, s));
	if (covering.every((n) => n !== undefined)) {
		const changes = [...new Set(covering)].flatMap((n) => [
			{ from: n.from, to: n.from + n.open },
			{ from: n.to - n.close, to: n.to },
		]);
		return done(state, range, changes);
	}
	const changes: ChangeSpec[] = [];
	let last = -1;
	for (const segment of segments) {
		const whole = widen(segment, nodes, kind);
		// 前の行と同じ装飾に含めた範囲
		if (whole.from < last) continue;
		const found = wrap(state, whole, nodes, kind);
		if (!found) return undefined;
		changes.push(...found);
		last = whole.to;
	}
	return done(state, range, changes);
}

function wrap(
	state: EditorState,
	range: Range,
	nodes: Node[],
	kind: Inline,
): ChangeSpec[] | undefined {
	const text = state.sliceDoc(range.from, range.to);
	const [lead = "", tail = ""] = [
		/^[\p{P}\p{S}]+/u.exec(text)?.[0],
		/[\p{P}\p{S}]+$/u.exec(text)?.[0],
	];
	const start = state.doc.lineAt(range.from);
	const base = start.from + prefixOf(start.text).length;
	const end = state.doc.lineAt(range.to).to;
	// 「**（注）**です」のように、記号の内側が約物で外側が文字だと、装飾として読まれない。
	// そのときは約物を外に出す
	const tries = PUNCTUATION.test(text)
		? [
				[0, 0],
				[0, tail.length],
				[lead.length, 0],
				[lead.length, tail.length],
			]
		: [[0, 0]];
	for (const [skipStart = 0, skipEnd = 0] of tries) {
		const from = range.from + skipStart;
		const to = range.to - skipEnd;
		if (from >= to) continue;
		const inside = nodes.filter((n) => n.kind === kind && from <= n.from && n.to <= to);
		const isCut = nodes.some(
			(n) =>
				(n.from < from && from < n.to && n.to < to) || (from < n.from && n.from < to && to < n.to),
		);
		if (isCut) continue;
		const removed = inside.flatMap((n) => [
			{ from: n.from, to: n.from + n.open },
			{ from: n.to - n.close, to: n.to },
		]);
		const inner = state.changes(removed).apply(state.doc);
		const content = inner.sliceString(from, to - (state.doc.length - inner.length));
		let mark = MARKS[kind];
		let pad = "";
		if (kind === "code") {
			const runs = [...content.matchAll(/`+/g)].map((m) => m[0].length);
			while (runs.includes(mark.length)) mark += "`";
			if (/^`|`$/.test(content)) pad = " ";
		}
		const changes = [{ from, insert: mark + pad }, ...removed, { from: to, insert: pad + mark }];
		const set = state.changes(changes);
		const line = set.apply(state.doc).sliceString(base, set.mapPos(end, 1));
		const doc = Text.of(line.split("\n"));
		const [a, b] = [set.mapPos(from, 1) - base, set.mapPos(to, -1) - base];
		const read = nodesOf(analyze(doc, parse(line)));
		// 「***」では、太字と斜体のどちらが外側になるかを選べない
		const isMark = (start: number, stop: number): boolean =>
			start < stop && /^(\*+|~~|`+ ?| ?`+|\$)$/.test(line.slice(start, stop));
		const isRead = read.some((n) => n.kind === kind && isMark(n.from, a) && isMark(b, n.to));
		// 隣に記号が増えたことで、元からある装飾が読まれなくなっていないか
		const isLiteral = kind === "code" || kind === "math";
		const others = nodes.filter(
			(n) =>
				n.kind !== kind &&
				n.from >= base &&
				n.to <= end &&
				!(isLiteral && from <= n.from && n.to <= to),
		);
		const isKept = read.filter((n) => n.kind !== kind).length === others.length;
		if (isRead && isKept) return changes;
	}
	return undefined;
}

/** リンクにして、URL を入力できるように選ぶ。リンクの中なら、その URL を選ぶ */
export function setLink(
	state: EditorState,
	syntax: Syntax,
	range: Range,
): TransactionSpec | undefined {
	const nodes = nodesOf(syntax);
	const existing = covers(nodes, "link", range);
	if (existing) {
		const text = state.sliceDoc(existing.from, existing.to);
		const at = text.lastIndexOf("](");
		const from = existing.from + (at < 0 ? 0 : at + 2);
		return { selection: { anchor: from, head: existing.to - (at < 0 ? 0 : 1) } };
	}
	const [segment, ...rest] = segmentsOf(state, syntax, range);
	if (!segment || rest.length > 0) return undefined;
	const { from, to } = widen(segment, nodes, "link");
	if (nodes.some((n) => n.kind === "link" && n.from < to && n.to > from)) return undefined;
	const text = state.sliceDoc(from, to);
	const url = /^https?:\/\/\S+$/.test(text) ? text : "https://";
	const start = to + "[](".length;
	return {
		...done(state, range, [
			{ from, insert: "[" },
			{ from: to, insert: `](${url})` },
		]),
		selection: { anchor: start, head: start + url.length },
	};
}

/** 続く文章が、リストや引用の続きとして読まれないように空行を挟む */
function separate(state: EditorState, last: Line, isSame: (text: string) => boolean): ChangeSpec[] {
	if (last.number === state.doc.lines) return [];
	const { text } = state.doc.line(last.number + 1);
	return text.trim() === "" || isSame(text) ? [] : [{ from: last.to, insert: "\n" }];
}

export function setHeading(
	state: EditorState,
	syntax: Syntax,
	range: Range,
	level: number,
): TransactionSpec | undefined {
	const rows = writable(rowsOf(state, syntax, range));
	if (rows.length === 0) return undefined;
	const next = rows.every((r) => r.heading === level) ? 0 : level;
	const changes: ChangeSpec[] = [];
	for (const row of rows) {
		const { length, indent, quote, heading, list } = prefixOf(row.text);
		if (next === 0 && row.heading === 0) continue;
		const keepsList = next === 0 && list !== undefined;
		if (!keepsList) {
			const insert = (next === 0 ? indent : "") + quote + (next > 0 ? `${"#".repeat(next)} ` : "");
			changes.push({ from: row.from, to: row.from + length, insert });
		}
		const closing = heading > 0 ? /\s+#+\s*$/.exec(row.text.slice(length))?.[0].length : 0;
		if (closing) changes.push({ from: row.to - closing, to: row.to });
		// 下線で示した見出しは、下線の行を消す
		if (row.heading > 0 && heading === 0 && row.number < state.doc.lines) {
			const under = state.doc.line(row.number + 1);
			if (/^\s*(=+|-+)\s*$/.test(under.text)) changes.push({ from: row.to, to: under.to });
		}
	}
	return done(state, range, changes);
}

export function setBlock(
	state: EditorState,
	syntax: Syntax,
	range: Range,
	kind: Block,
): TransactionSpec | undefined {
	const all = rowsOf(state, syntax, range);
	const rows = writable(all);
	const [first, last] = [rows[0], rows.at(-1)];
	if (!first || !last) return undefined;
	const prefixes = rows.map((r) => prefixOf(r.text));
	if (kind === "quote") {
		const isOn = prefixes.every((p) => p.quote !== "");
		const inside = all.filter((r) => r.number >= first.number && r.number <= last.number);
		const changes = inside.flatMap((r): ChangeSpec[] => {
			if (!isOn) return [{ from: r.from, insert: r.text.trim() === "" ? ">" : "> " }];
			const mark = /^\s*>\s?/.exec(r.text)?.[0].length ?? 0;
			return [{ from: r.from, to: r.from + mark }];
		});
		if (!isOn) changes.push(...separate(state, last, (t) => /^\s*>/.test(t)));
		return done(state, range, changes);
	}
	const isOn = prefixes.every((p) => p.list === kind);
	const changes: ChangeSpec[] = [];
	/** 上の階層から順に、元の字下げ、新しい字下げ、中身の位置、番号 */
	const levels: Array<{ old: number; indent: number; inner: number; count: number }> = [];
	const before = first.number > 1 ? state.doc.line(first.number - 1).text : "";
	const previous = /^(\s*)(\d+)[.)]\s/.exec(before);
	if (previous) {
		const old = previous[1]?.length ?? 0;
		levels.push({ old, indent: old, inner: old, count: Number(previous[2]) });
	}
	for (const [i, row] of rows.entries()) {
		const { length, indent, quote } = prefixes[i] ?? prefixOf(row.text);
		const old = indent.length;
		while ((levels.at(-1)?.old ?? -1) > old) levels.pop();
		let level = levels.at(-1);
		if (level?.old !== old) {
			level = { old, indent: level?.inner ?? old, inner: 0, count: 0 };
			levels.push(level);
		}
		level.count++;
		const mark = isOn ? "" : { bullet: "- ", task: "- [ ] ", number: `${level.count}. ` }[kind];
		// 入れ子は、上の項目の文章の位置まで字下げする
		level.inner = level.indent + (kind === "number" ? mark.length : 2);
		const insert = quote + (isOn && levels.length === 1 ? "" : " ".repeat(level.indent)) + mark;
		changes.push({ from: row.from, to: row.from + length, insert });
	}
	if (!isOn)
		changes.push(...separate(state, last, (t) => /^\s/.test(t) || prefixOf(t).list !== undefined));
	return done(state, range, changes);
}

/** 選んだ行をコードブロックにする */
export function setCodeBlock(
	state: EditorState,
	syntax: Syntax,
	range: Range,
): TransactionSpec | undefined {
	const rows = rowsOf(state, syntax, range);
	const [first, last] = [rows[0], rows.at(-1)];
	if (!first || !last || rows.some((r) => r.blocked)) return undefined;
	let fence = "```";
	while (state.sliceDoc(first.from, last.to).includes(fence)) fence += "`";
	return done(state, range, [
		{ from: first.from, insert: `${fence}\n` },
		{ from: last.to, insert: `\n${fence}` },
	]);
}

/** 選んだ範囲のある段落のすぐ後に加える。at は加えたものの先頭の位置 */
export function insertAfter(
	state: EditorState,
	syntax: Syntax,
	range: Range,
	text: string,
): { spec: TransactionSpec; at: number } {
	const { doc } = state;
	let line = doc.lineAt(range.to);
	while (line.number < doc.lines && line.text.trim() !== "") {
		const next = doc.line(line.number + 1);
		if (next.text.trim() === "") break;
		line = next;
	}
	// コードブロックの中の空行では区切らない
	const rows = rowsOf(state, syntax, { from: line.to, to: doc.length });
	if (rows[0]?.blocked) {
		const end = rows.findIndex((r) => !r.blocked);
		line = doc.line(line.number + (end === -1 ? rows.length : end) - 1);
	}
	const lead = line.text.trim() === "" ? "" : "\n\n";
	const isLast = line.number === doc.lines || doc.line(line.number + 1).text.trim() === "";
	const at = line.to + lead.length;
	return {
		spec: {
			changes: { from: line.to, insert: `${lead}${text}${isLast ? "" : "\n"}` },
			selection: { anchor: at },
			annotations: isolateHistory.of("full"),
			userEvent: "input.format",
		},
		at,
	};
}
export function emptyTable(columns: number, rows: number): string {
	const row = `|${"  |".repeat(columns)}`;
	return [row, `|${"---|".repeat(columns)}`, ...Array.from({ length: rows }, () => row)].join("\n");
}
