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
	/** What kind of formatting can be applied. none inside code, inline inside a table cell */
	scope: "none" | "inline" | "all";
	inline: Set<Inline>;
	/** Heading level. 0 for body text, undefined if the levels are mixed */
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
/** open and close are the lengths of the opening and closing markers */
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

/** Markers at the start of a line, in the order quote, heading, list, and checkbox */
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
		// If the selection only touches the start of a line, leave that line out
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

/** Splits a range in the source of a table into cells, without the delimiter row */
function cellsOf({ doc }: EditorState, range: Range): Range[] {
	const cells: Range[] = [];
	for (let at = range.from; at <= range.to; at = doc.lineAt(at).to + 1) {
		const line = doc.lineAt(at);
		// A table can be inside a quote
		const lead = /^\s*(?:>\s?)*/.exec(line.text)?.[0].length ?? 0;
		const text = line.text.slice(lead);
		if (/^[\s|:-]*-[\s|:-]*$/.test(text)) continue;
		let from = line.from + lead;
		for (const cell of text.split(/(?<!\\)\|/)) {
			const to = from + cell.length;
			const inside = { from: Math.max(from, range.from), to: Math.min(to, range.to) };
			if (inside.from < inside.to) cells.push(inside);
			from = to + 1;
		}
	}
	return cells;
}

/**
 * Ranges to apply inline formatting to. Splits the selection by line and leaves out markers at the
 * start of a line and whitespace at either end
 */
function segmentsOf(state: EditorState, syntax: Syntax, range: Range): Range[] {
	const trim = (from: number, to: number): Range[] => {
		const text = state.sliceDoc(from, to);
		if (text.trim() === "") return [];
		return [{ from: from + text.search(/\S/), to: to - (text.length - text.trimEnd().length) }];
	};
	if (tableAt(syntax, range)) return cellsOf(state, range).flatMap((c) => trim(c.from, c.to));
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

/**
 * Extends the range to include all of any partially overlapping formatting, because interleaved
 * markers are not read as formatting
 */
function widen(segment: Range, nodes: Node[], kind: Node["kind"]): Range {
	let { from, to } = segment;
	for (let isStable = false; !isStable;) {
		isStable = true;
		for (const n of nodes) {
			if (n.to < from || n.from > to) continue;
			const touches = n.to === from || n.from === to;
			// Other formatting cannot be applied inside code, formulas, or images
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

/**
 * Adds or removes inline formatting. Returns undefined if the result would not be read as
 * formatting
 */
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
		// Already covered by the same formatting as the previous line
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
	// As in "**（注）**です", markers are not read as formatting when there is punctuation just inside
	// them and a letter just outside.
	// In that case, move the punctuation outside the markers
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
		// With "***", there is no way to choose whether bold or italic is on the outside
		const isMark = (start: number, stop: number): boolean =>
			start < stop && /^(\*+|~~|`+ ?| ?`+|\$)$/.test(line.slice(start, stop));
		const isRead = read.some((n) => n.kind === kind && isMark(n.from, a) && isMark(b, n.to));
		// Check that a new marker next to existing formatting has not stopped it from being read as
		// formatting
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

/**
 * Turns the selection into a link and selects the URL so that it can be typed. Inside an existing
 * link, selects its URL
 */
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

/** Adds a blank line so that the text that follows is not read as part of the list or quote */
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
		// For a heading marked by an underline, delete the underline row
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
	/**
	 * For each level from the outermost: the old indent, the new indent, where the text starts, and
	 * the item number
	 */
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
		// Indent nested items to where the parent item's text starts
		level.inner = level.indent + (kind === "number" ? mark.length : 2);
		const insert = quote + (isOn && levels.length === 1 ? "" : " ".repeat(level.indent)) + mark;
		changes.push({ from: row.from, to: row.from + length, insert });
	}
	if (!isOn)
		changes.push(...separate(state, last, (t) => /^\s/.test(t) || prefixOf(t).list !== undefined));
	return done(state, range, changes);
}

/** Turns the selected lines into a code block */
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

/**
 * Inserts right after the paragraph that contains the selection. at is the start of the inserted
 * text
 */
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
	// Do not treat a blank line inside a code block as a break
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

export type TableStep = "addRow" | "removeRow" | "addColumn" | "removeColumn";
/**
 * Splits a line of a table at its bars. lead is the indentation or the marks of a quote. Only the
 * first line can also have the marker of a list item
 */
function splitRow(line: string, index: number): { lead: string; cells: string[] } {
	const marks = index === 0 ? /^(?:[\s>]|(?:[-*+]|\d+[.)])\s)*/ : /^[\s>]*/;
	const lead = marks.exec(line)?.[0] ?? "";
	const cells = line.slice(lead.length).split(/(?<!(?<!\\)(?:\\\\)*\\)\|/);
	if (cells[0]?.trim() === "") cells.shift();
	if (cells.length > 1 && cells.at(-1)?.trim() === "") cells.pop();
	return { lead, cells };
}
/**
 * Adds a row below or a column to the right of a cell, or removes the row or column of the cell. The
 * second line is the delimiter, and row counts the others from the header. Returns the lines as
 * they are if the row or column has to stay
 */
export function changeTable(
	lines: string[],
	step: TableStep,
	row: number,
	column: number,
): string[] {
	const rows = lines.map(splitRow);
	const columns = rows[0]?.cells.length ?? 0;
	const line = row === 0 ? 1 : row + 1;
	if (step === "removeRow") return row === 0 ? lines : lines.toSpliced(line, 1);
	if (step === "addRow") {
		const added = `${rows[line]?.lead ?? ""}|${"  |".repeat(columns)}`;
		return lines.toSpliced(line + 1, 0, added);
	}
	if (step === "removeColumn" && columns < 2) return lines;
	return rows.map(({ lead, cells }, i) => {
		const isShort = cells.length <= column;
		if (step === "removeColumn") {
			if (isShort) return lines[i] ?? "";
			return `${lead}|${cells.toSpliced(column, 1).join("|")}|`;
		}
		const empty = i === 1 ? "---" : "  ";
		const filled = [...cells, ...Array.from({ length: column + 1 - cells.length }, () => empty)];
		return `${lead}|${filled.toSpliced(column + 1, 0, empty).join("|")}|`;
	});
}
