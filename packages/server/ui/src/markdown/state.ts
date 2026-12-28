import { commonEnds, locateQuote, type Anchor } from "@hikidashi/core";
import {
	ChangeSet,
	StateEffect,
	StateField,
	type EditorState,
	type Range as Placed,
	Facet,
} from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { MOD_KEY, t } from "../i18n.ts";
import { ME } from "../people.ts";
import type { Local } from "./difference.ts";
import { syntaxOf, type Range, type Span, type Syntax } from "./syntax.ts";
import {
	markOf,
	Checkbox,
	Deletion,
	Insertion,
	markAttributes,
	markClass,
	Picture,
	Simple,
	TableWidget,
	type ImageSource,
	type Mark,
	type TableEvents,
} from "./widgets.ts";

// ---- Unsaved edits ----

export const setLocal = StateEffect.define<Local>();
export const localField = StateField.define<Local>({
	create: (state) => ({ base: state.doc.toString(), changes: ChangeSet.empty(state.doc.length) }),
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(setLocal)) return effect.value;
		return tr.docChanged ? { base: value.base, changes: value.changes.compose(tr.changes) } : value;
	},
});

// ---- Appearance of markers, and marks ----

const syntaxField = StateField.define<Syntax>({
	create: syntaxOf,
	update: (value, tr) =>
		tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state)
			? syntaxOf(tr.state)
			: value,
});
export const syntaxAt = (state: EditorState): Syntax => state.field(syntaxField);

export const setMarks = StateEffect.define<Mark[]>();
export const marksField = StateField.define<Mark[]>({
	create: () => [],
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(setMarks)) return effect.value;
		if (!tr.docChanged) return value;
		return value.map((m) => ({
			...m,
			from: tr.changes.mapPos(m.from, m.from === m.to ? -1 : 1),
			to: Math.max(
				tr.changes.mapPos(m.from, m.from === m.to ? -1 : 1),
				tr.changes.mapPos(m.to, -1),
			),
		}));
	},
});

export const setFocus = StateEffect.define<boolean>();
const focusField = StateField.define<boolean>({
	create: () => false,
	update: (value, tr) => tr.effects.reduce((v, e) => (e.is(setFocus) ? e.value : v), value),
});

/**
 * Position of a table shown as Markdown source. It turns back into a table when the caret leaves
 */
export const setSource = StateEffect.define<number>();
const sourceField = StateField.define<number | undefined>({
	create: () => undefined,
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(setSource)) return effect.value;
		if (value === undefined) return value;
		const at = tr.changes.mapPos(value);
		const { head } = tr.state.selection.main;
		const isInside = syntaxAt(tr.state).spans.some(
			(s) => s.kind === "table" && s.from <= at && at <= s.to && s.from <= head && head <= s.to,
		);
		return isInside ? at : undefined;
	},
});

/** Whether suggestion mode is on. Deleted text stays visible */
export const suggestMode = Facet.define<boolean, boolean>({ combine: (v) => v.includes(true) });
/** Whether what the user types is highlighted */
export const showEdits = Facet.define<boolean, boolean>({ combine: (v) => v.includes(true) });

const reveal = Decoration.mark({ class: "md-symbol" });
const hidden = Decoration.replace({});
/** Whether the formula is displayed on its own line, apart from the surrounding text */
const isStanding = (span: Exclude<Span, { kind: "table" }>, { doc }: EditorState): boolean =>
	span.kind === "math" && span.block && span.from === doc.lineAt(span.from).from;

export function decorations(images: () => ImageSource, events: TableEvents) {
	const build = (state: EditorState): DecorationSet => {
		const syntax = syntaxAt(state);
		const hasFocus = state.field(focusField);
		const source = state.field(sourceField);
		const { ranges } = state.selection;
		const isTouched = ({ from, to }: Range): boolean =>
			hasFocus && !state.readOnly && ranges.some((r) => r.from <= to && r.to >= from);
		const local = state.field(localField);
		const marks: Mark[] = [...state.field(marksField)];
		const gone: Array<{ at: number; text: string }> = [];
		local.changes.iterChanges((fromA, toA, fromB, toB) => {
			const [before, after] = [local.base.slice(fromA, toA), state.sliceDoc(fromB, toB)];
			// Text that was undone back to the original is not shown as an edit
			const { head, tail } = commonEnds(before, after);
			const [from, to] = [fromB + head, toB - tail];
			const text = before.slice(head, before.length - tail);
			if (state.facet(suggestMode) && text !== "") gone.push({ at: from, text });
			if (from < to && state.facet(showEdits))
				marks.push({ id: "draft", color: ME, kind: "draft", active: false, from, to });
		});
		const out: Array<Placed<Decoration>> = [];
		const tables: Range[] = [];
		const blocks: Range[] = [];
		for (const span of syntax.spans) {
			if (span.kind !== "table") continue;
			if (source !== undefined && span.from <= source && source <= span.to) continue;
			tables.push(span);
			const widget = new TableWidget(
				state.doc,
				span.table,
				syntax,
				marks,
				images(),
				events,
				state.readOnly,
			);
			out.push(Decoration.replace({ widget, block: true }).range(span.from, span.to));
		}
		const inTable = (r: Range): boolean => tables.some((t) => t.from <= r.from && r.to <= t.to);

		for (const line of syntax.lines) {
			if (inTable({ from: line.from, to: line.from })) continue;
			const attributes: Record<string, string> =
				line.depth > 0 ? { style: `--depth: ${line.depth}` } : {};
			out.push(Decoration.line({ class: line.class, attributes }).range(line.from));
		}
		for (const span of syntax.spans) {
			if (span.kind === "table" || inTable(span)) continue;
			out.push(...place(span, state, isTouched, marks));
			if (span.kind === "math" && isStanding(span, state) && !isTouched(span.owner))
				blocks.push(span);
		}
		for (const { at, text } of gone) {
			if (inTable({ from: at, to: at })) continue;
			out.push(Decoration.widget({ widget: new Deletion(text), side: -1 }).range(at));
		}
		for (const mark of marks) {
			if (inTable(mark)) continue;
			if (mark.from < mark.to) {
				const spec = { class: markClass(mark), attributes: markAttributes(mark) };
				out.push(Decoration.mark(spec).range(mark.from, mark.to));
			}
			if (mark.removed) {
				const widget = new Deletion(mark.removed, mark);
				out.push(Decoration.widget({ widget, side: -1 }).range(mark.from));
			}
			if (mark.kind === "proposal" && mark.after) {
				const math = blocks.find((b) => b.from === mark.to || b.to === mark.to);
				const isWhole = mark.from < mark.to && /^\s*\$\$/.test(mark.after);
				const widget = new Insertion(
					mark,
					images(),
					math ? (isWhole ? "center" : "block") : "inline",
				);
				const side = math?.from === mark.to ? -1 : 1;
				out.push(Decoration.widget({ widget, side, block: math !== undefined }).range(mark.to));
			}
		}
		return Decoration.set(out, true);
	};
	const place = (
		span: Exclude<Span, { kind: "table" }>,
		state: EditorState,
		isTouched: (range: Range) => boolean,
		marks: Mark[],
	): Array<Placed<Decoration>> => {
		const { from, to } = span;
		const replace = (widget: Simple | Checkbox | Picture, block = false) =>
			Decoration.replace({ widget, block }).range(from, to);
		if (span.kind === "style") {
			const attributes: Record<string, string> = span.url
				? {
						"data-url": span.url,
						title: t(
							`${MOD_KEY} を押しながらクリックすると開きます`,
							`Hold ${MOD_KEY} and click to open`,
						),
					}
				: {};
			return [Decoration.mark({ class: span.class, attributes }).range(from, to)];
		}
		if (span.kind === "image") {
			const mark = markOf(marks, span) ?? marks.find((m) => m.from === from && m.to === to);
			const widget = new Picture(images()(span.ref), span, mark);
			if (!isTouched(span.owner)) return [replace(widget)];
			return [reveal.range(from, to), Decoration.widget({ widget, side: 1 }).range(to)];
		}
		if (isTouched(span.owner)) return from < to ? [reveal.range(from, to)] : [];
		if (span.kind === "hide") return [hidden.range(from, to)];
		if (span.kind === "task") return [replace(new Checkbox(span.checked, state.readOnly))];
		const mark = span.kind === "math" ? markOf(marks, span) : undefined;
		return [replace(new Simple(span, mark), isStanding(span, state))];
	};
	const field = StateField.define<DecorationSet>({
		create: build,
		update(value, tr) {
			const isSame =
				!tr.docChanged &&
				!tr.selection &&
				tr.effects.length === 0 &&
				tr.startState.field(syntaxField) === tr.state.field(syntaxField);
			return isSame ? value : build(tr.state);
		},
		provide: (f) => [
			EditorView.decorations.from(f),
			EditorView.atomicRanges.of((view) =>
				view.state.field(f).update({ filter: (_from, _to, d) => d.spec.widget !== undefined }),
			),
		],
	});
	return [syntaxField, localField, marksField, focusField, sourceField, field];
}

/**
 * Proposals that cannot be seen by looking at the content, because they only change hidden markers
 * or the inside of a formula
 */
export function unseenProposals(state: EditorState): string[] {
	const spans = syntaxAt(state).spans.filter((s) => s.kind !== "style" && s.kind !== "table");
	return state
		.field(marksField)
		.filter(
			(m) =>
				m.kind === "proposal" &&
				spans.some((s) => {
					if (m.from === m.to) return s.from < m.from && m.to < s.to;
					// A formula can be struck through only when the whole of it changes
					if (s.kind === "math")
						return m.from < s.to && s.from < m.to && !(m.from <= s.from && s.to <= m.to);
					return s.from <= m.from && m.to <= s.to;
				}),
		)
		.map((m) => m.id);
}

// ---- Comment targets ----

/** Converts a quote from the visible text to a range in the source */
export function locateAnchor(syntax: Syntax, anchor: Anchor): Range | undefined {
	if (anchor.element) return locateElement(syntax, anchor.element);
	const at = locateQuote(syntax.plain, anchor);
	if (!at) return undefined;
	const from = syntax.positions[at.start];
	const last = syntax.positions[at.end - 1];
	return from === undefined || last === undefined ? undefined : { from, to: last + 1 };
}

const imageLabel = (alt: string): string =>
	`Image: ${alt.replace(/\s+/g, " ").trim().slice(0, 80)}`.replace(/: $/, "");
/** The part after the kind of element. Older comments store the kind in Japanese */
const captionOf = (label: string): string => /^[^:：]*(?:: |：)(.*)$/s.exec(label)?.[1] ?? "";

function locateElement(
	{ spans }: Syntax,
	{ path, label }: NonNullable<Anchor["element"]>,
): Range | undefined {
	const [, tag, n] = /([a-z]+):nth-of-type\((\d+)\)$/.exec(path) ?? [];
	if (tag === "table") return spans.filter((s) => s.kind === "table")[Number(n) - 1];
	if (tag !== "img") return undefined;
	const images = spans.filter((s) => s.kind === "image");
	const hasLabel = ({ alt }: { alt: string }): boolean =>
		captionOf(imageLabel(alt)) === captionOf(label);
	const exact = images[Number(n) - 1];
	if (exact && hasLabel(exact)) return exact;
	const same = images.filter(hasLabel);
	return same.length === 1 ? same[0] : undefined;
}

/** The proposals whose target is at least partly in the range */
export function proposalsIn(state: EditorState, { from, to }: Range): string[] {
	const isIn = (m: Mark): boolean =>
		m.from === m.to ? from <= m.from && m.from <= to : m.from < to && m.to > from;
	const marks = state
		.field(marksField)
		.filter((m) => (m.kind === "proposal" || m.kind === "image") && isIn(m));
	return [...new Set(marks.map((m) => m.id))];
}

export function anchorAt(state: EditorState, { from, to }: Range): Anchor | undefined {
	const { positions, plain, spans } = syntaxAt(state);
	const index = (at: number): number => {
		let low = 0;
		let high = positions.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if ((positions[middle] ?? 0) < at) low = middle + 1;
			else high = middle;
		}
		return low;
	};
	const [start, end] = [index(from), index(to)];
	if (start === end) {
		const images = spans.filter((s) => s.kind === "image");
		const n = images.findIndex((s) => s.from >= from && s.to <= to);
		const image = images[n];
		if (!image) return undefined;
		const element = { path: `img:nth-of-type(${n + 1})`, label: imageLabel(image.alt) };
		return { quote: "", prefix: "", suffix: "", element };
	}
	let quote = "";
	for (let i = start; i < end; i++) {
		const [at = 0, previous = 0] = [positions[i], positions[i - 1]];
		if (i > start && /\s/.test(state.sliceDoc(previous + 1, at))) quote += " ";
		quote += plain[i];
	}
	return {
		quote: quote.slice(0, 4000),
		prefix: plain.slice(Math.max(0, start - 32), start),
		suffix: plain.slice(end, end + 32),
	};
}
