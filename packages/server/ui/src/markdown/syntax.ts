import { commonmarkLanguage, markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { EditorState, Text } from "@codemirror/state";
import { tags as t } from "@lezer/highlight";
import type { SyntaxNode, Tree } from "@lezer/common";
import { GFM, type MarkdownConfig } from "@lezer/markdown";

const DOLLAR = 36;
/**
 * $…$ and $$…$$. Checks for whitespace just inside the markers and a digit right after them, so
 * that amounts such as "$5 and $6" are not read as formulas
 */
const math: MarkdownConfig = {
	defineNodes: ["InlineMath", { name: "BlockMath", block: true }],
	parseInline: [
		{
			name: "InlineMath",
			parse(cx, next, pos) {
				if (next !== DOLLAR) return -1;
				const size = cx.char(pos + 1) === DOLLAR ? 2 : 1;
				const rest = cx.slice(pos + size, cx.end);
				const found =
					size === 2
						? /^[^$]+?(?=\$\$)/.exec(rest)
						: /^(?!\s)(?:\\.|[^$\\])*?[^\s\\$](?=\$(?!\d))/.exec(rest);
				if (!found) return -1;
				return cx.addElement(cx.elt("InlineMath", pos, pos + found[0].length + size * 2));
			},
		},
	],
	parseBlock: [
		{
			name: "BlockMath",
			before: "FencedCode",
			parse(cx, line) {
				if (!/^\$\$\s*$/.test(line.text.slice(line.pos))) return false;
				const from = cx.lineStart + line.pos;
				let to = cx.lineStart + line.text.length;
				while (cx.nextLine()) {
					to = cx.lineStart + line.text.length;
					if (/^\s*\$\$\s*$/.test(line.text)) {
						cx.nextLine();
						break;
					}
				}
				cx.addElement(cx.elt("BlockMath", from, to));
				return true;
			},
		},
	],
};

export const language = markdown({
	base: commonmarkLanguage,
	extensions: [GFM, math],
	completeHTMLTags: false,
	// Load support for a language only when code in that language appears
	codeLanguages: languages,
});
/** Code colors. Light or dark follows color-scheme */
export const codeColors = syntaxHighlighting(
	HighlightStyle.define([
		{ tag: [t.keyword, t.modifier, t.operatorKeyword], color: "light-dark(#a3268f, #e29ad6)" },
		{ tag: [t.string, t.regexp, t.special(t.string)], color: "light-dark(#28702f, #9ccf94)" },
		{ tag: [t.number, t.bool, t.null, t.atom], color: "light-dark(#a04a00, #eeb07c)" },
		{
			tag: [t.typeName, t.className, t.namespace, t.tagName],
			color: "light-dark(#00697a, #7fcbd8)",
		},
		{
			tag: [t.function(t.variableName), t.function(t.propertyName), t.attributeName],
			color: "light-dark(#2350b5, #9dbbf7)",
		},
		{ tag: t.comment, color: "var(--faint)", fontStyle: "italic" },
		{ tag: t.meta, color: "var(--faint)" },
		{ tag: t.inserted, color: "light-dark(#28702f, #9ccf94)" },
		{ tag: t.deleted, color: "light-dark(#b3261e, #f2a29b)" },
	]),
);
export const parse = (text: string): Tree => language.language.parser.parse(text);

export type Range = { from: number; to: number };
export type Cell = Range & {
	header: boolean;
	/** The range between the delimiters on both sides, which includes the spaces around the text */
	bars: Range;
};
export type Table = Range & {
	rows: Cell[][];
	align: Array<"left" | "center" | "right" | undefined>;
};
/**
 * Appearance derived from the marker ranges. Markers are shown only while the caret touches owner
 */
export type Span =
	| ({ kind: "style"; class: string; url?: string } & Range)
	| ({ kind: "hide"; owner: Range } & Range)
	| ({ kind: "bullet"; owner: Range } & Range)
	| ({ kind: "task"; checked: boolean; owner: Range } & Range)
	| ({ kind: "rule"; owner: Range } & Range)
	| ({ kind: "math"; tex: string; block: boolean; owner: Range } & Range)
	| ({ kind: "image"; ref: string; alt: string; owner: Range } & Range)
	| ({ kind: "table"; table: Table } & Range);
export type Line = { from: number; class: string; depth: number };
export type Syntax = {
	spans: Span[];
	lines: Line[];
	/**
	 * The visible text without whitespace or markers. Used to find the quotes that comments refer to
	 */
	plain: string;
	/** Position in the source of each character in plain */
	positions: Uint32Array;
};

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/;
const STYLES: Record<string, string> = {
	Emphasis: "md-em",
	StrongEmphasis: "md-strong",
	Strikethrough: "md-strike",
	InlineCode: "md-code-inline",
};

export const syntaxOf = (state: EditorState): Syntax => analyze(state.doc, syntaxTree(state));

export function analyze(doc: Text, tree: Tree): Syntax {
	const spans: Span[] = [];
	const lines = new Map<number, { classes: string[]; depth: number }>();
	const skipped: Range[] = [];
	const text = (range: Range): string => doc.sliceString(range.from, range.to);
	const addLines = (range: Range, name: string, depth = 0): void => {
		for (let at = range.from; at <= range.to;) {
			const line = doc.lineAt(at);
			const found = lines.get(line.from) ?? { classes: [], depth: 0 };
			found.classes.push(name);
			found.depth = Math.max(found.depth, depth);
			lines.set(line.from, found);
			at = line.to + 1;
		}
	};
	const skip = (from: number, to: number): void => {
		if (from < to) skipped.push({ from, to });
	};
	const hide = (from: number, to: number, owner: Range): void => {
		if (from >= to) return;
		spans.push({ kind: "hide", from, to, owner });
		skip(from, to);
	};
	const rangeOf = ({ from, to }: SyntaxNode): Range => ({ from, to });
	const withSpace = (to: number): number => (doc.sliceString(to, to + 1) === " " ? to + 1 : to);

	const front = FRONTMATTER.exec(doc.sliceString(0, Math.min(doc.length, 20_000)))?.[0].length ?? 0;
	if (front > 0) {
		addLines({ from: 0, to: front }, "md-front");
		skip(0, front);
	}

	for (let n = 1; n <= doc.lines; n++) {
		const line = doc.line(n);
		if (line.text.trim() === "") addLines({ from: line.from, to: line.from }, "md-blank");
	}

	let listDepth = 0;
	tree.iterate({
		enter(ref) {
			if (ref.from < front) return ref.to > front || ref.name === "Document";
			const node = ref.node;
			const range = rangeOf(node);
			const { name } = ref;
			const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(name)?.[1];
			if (heading) addLines(range, `md-h md-h${heading}`);
			const style = STYLES[name];
			if (style) spans.push({ kind: "style", class: style, ...range });
			switch (name) {
				case "HeaderMark": {
					const line = doc.lineAt(range.from);
					const isEnd =
						range.from > line.from && text({ from: range.from - 1, to: range.from }) === " ";
					hide(isEnd ? range.from - 1 : range.from, withSpace(range.to), line);
					break;
				}
				case "EmphasisMark":
				case "StrikethroughMark":
					hide(range.from, range.to, rangeOf(node.parent ?? node));
					break;
				case "CodeMark":
				case "CodeInfo": {
					const parent = node.parent ?? node;
					hide(range.from, range.to, rangeOf(parent));
					break;
				}
				case "Escape":
					hide(range.from, range.from + 1, range);
					break;
				case "Link":
					link(node);
					break;
				case "Autolink":
				case "URL":
					if (name === "URL" && node.parent?.name === "Autolink") break;
					if (name === "URL" && /^(Link|Image|LinkReference)$/.test(node.parent?.name ?? "")) break;
					spans.push({
						kind: "style",
						class: "md-link",
						url: text(range).replace(/^<|>$/g, ""),
						...range,
					});
					break;
				case "Image": {
					const url = node.getChild("URL");
					const [, close] = node.getChildren("LinkMark");
					const alt = close ? text({ from: range.from + 2, to: close.from }) : "";
					spans.push({ kind: "image", ref: url ? text(url) : "", alt, owner: range, ...range });
					skip(range.from, range.to);
					return false;
				}
				case "ListItem": {
					listDepth++;
					const first = doc.lineAt(range.from);
					addLines({ from: first.from, to: first.from }, "md-item", listDepth);
					if (range.to > first.to)
						addLines({ from: first.to + 1, to: range.to }, "md-more", listDepth);
					break;
				}
				case "ListMark": {
					const line = doc.lineAt(range.from);
					const owner = { from: line.from, to: range.to };
					const indent = /^\s*/.exec(line.text)?.[0].length ?? 0;
					if (indent > 0 && line.from + indent === range.from) hide(line.from, range.from, owner);
					const end = withSpace(range.to);
					if (node.parent?.parent?.name === "BulletList") {
						// No bullet is needed if there is a checkbox
						if (node.nextSibling?.name === "Task") hide(range.from, end, owner);
						else spans.push({ kind: "bullet", from: range.from, to: end, owner });
					} else spans.push({ kind: "style", class: "md-number", ...range });
					skip(range.from, end);
					break;
				}
				case "TaskMarker":
					spans.push({ kind: "task", checked: /x/i.test(text(range)), owner: range, ...range });
					skip(range.from, range.to);
					break;
				case "Blockquote":
					addLines(range, "md-quote");
					break;
				case "QuoteMark":
					hide(range.from, withSpace(range.to), doc.lineAt(range.from));
					break;
				case "HorizontalRule":
					spans.push({ kind: "rule", owner: range, ...range });
					skip(range.from, range.to);
					break;
				case "FencedCode":
				case "CodeBlock":
					addLines(range, "md-code");
					break;
				// Do not read inside code, because it follows the syntax of its own language
				case "CodeText":
					return false;
				case "HTMLBlock":
				case "CommentBlock":
				case "ProcessingInstructionBlock":
					addLines(range, "md-html");
					for (const tag of text(range).matchAll(/<!--[\s\S]*?-->|<[^>]*>/g))
						skip(range.from + tag.index, range.from + tag.index + tag[0].length);
					break;
				case "HTMLTag":
				case "Comment":
					spans.push({ kind: "style", class: "md-tag", ...range });
					skip(range.from, range.to);
					break;
				case "LinkReference":
					// Keep footnote text as it is, and dim link definitions
					if (!text(range).startsWith("[^")) {
						spans.push({ kind: "style", class: "md-tag", ...range });
						skip(range.from, range.to);
					}
					return false;
				case "InlineMath":
				case "BlockMath": {
					const size = text(range).startsWith("$$") ? 2 : 1;
					const inner = { from: range.from + size, to: range.to - size };
					const block = name === "BlockMath";
					spans.push({ kind: "math", tex: text(inner).trim(), block, owner: range, ...range });
					skip(range.from, inner.from);
					skip(inner.to, range.to);
					return false;
				}
				case "Table": {
					const table = readTable(doc, node);
					spans.push({
						kind: "table",
						table,
						from: doc.lineAt(range.from).from,
						to: doc.lineAt(range.to).to,
					});
					break;
				}
				case "TableDelimiter":
					skip(range.from, range.to);
					break;
			}
			return true;
		},
		leave(ref) {
			if (ref.name === "ListItem" && ref.from >= front) listDepth--;
		},
	});

	function link(node: SyntaxNode): void {
		const range = rangeOf(node);
		const [open, close] = node.getChildren("LinkMark");
		const url = node.getChild("URL");
		const label = node.getChild("LinkLabel");
		const isNote = text(range).startsWith("[^");
		if (!open || !close || (!url && !label && !isNote)) return;
		spans.push({
			kind: "style",
			class: isNote ? "md-note" : "md-link",
			...(url ? { url: text(url) } : {}),
			...range,
		});
		hide(open.from, open.to + (isNote ? 1 : 0), range);
		hide(close.from, range.to, range);
	}

	skipped.sort((a, b) => a.from - b.from);
	const source = doc.toString();
	const positions = new Uint32Array(source.length);
	const plain: string[] = [];
	let next = 0;
	for (let i = 0; i < source.length; i++) {
		while (next < skipped.length && (skipped[next]?.to ?? 0) <= i) next++;
		const hidden = skipped[next];
		if (hidden && hidden.from <= i) {
			i = hidden.to - 1;
			continue;
		}
		const char = source[i] ?? "";
		if (/\s/.test(char)) continue;
		positions[plain.length] = i;
		plain.push(char);
	}
	return {
		spans,
		lines: [...lines].map(([from, l]) => ({ from, class: l.classes.join(" "), depth: l.depth })),
		plain: plain.join(""),
		positions: positions.slice(0, plain.length),
	};
}

function readTable(doc: Text, node: SyntaxNode): Table {
	const rows: Cell[][] = [];
	let align: Table["align"] = [];
	for (let row = node.firstChild; row; row = row.nextSibling) {
		if (row.name === "TableDelimiter") {
			align = doc
				.sliceString(row.from, row.to)
				.replace(/^\s*\||\|\s*$/g, "")
				.split("|")
				.map((cell) => {
					const [left, right] = [/^\s*:/.test(cell), /:\s*$/.test(cell)];
					return left && right ? "center" : right ? "right" : left ? "left" : undefined;
				});
			continue;
		}
		// A table inside a quote also contains the quote marks
		if (row.name !== "TableHeader" && row.name !== "TableRow") continue;
		// Empty cells do not appear in the syntax tree, so work them out from the delimiter positions
		const bars = row.getChildren("TableDelimiter").map((d) => d.from);
		const cells: Cell[] = [];
		let from = row.from;
		for (const [i, end] of [...bars, row.to].entries()) {
			const raw = doc.sliceString(from, end);
			const isEdge = raw.trim() === "" && (i === 0 || i === bars.length);
			if (!isEdge) {
				const lead = raw.length - raw.trimStart().length;
				const start = raw.trim() === "" ? from + Math.min(1, raw.length) : from + lead;
				cells.push({
					from: start,
					to: start + raw.trim().length,
					bars: { from, to: end },
					header: row.name === "TableHeader",
				});
			}
			from = end + 1;
		}
		rows.push(cells);
	}
	return { from: node.from, to: node.to, rows, align };
}
