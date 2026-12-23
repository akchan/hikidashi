// HTML の解析。元の文字列を組み立て直さず、必要な範囲だけを差し替える。
import { parse, parseFragment, type DefaultTreeAdapterTypes as T } from "parse5";
import { findBlobRefs } from "./blob-ref.ts";
import { applySplices, type Splice } from "./locate.ts";

export type TextRef = {
	/** 文字を直接持つ要素に付ける番号（data-hk） */
	hk: number;
	/** その要素の中で何番目の文字ノードか */
	index: number;
	start: number;
	end: number;
	text: string;
};

const SKIP_TEXT = new Set(["script", "style", "title", "textarea", "noscript", "template", "option"]);
const URL_ATTRIBUTES: Record<string, string[]> = {
	img: ["src"],
	source: ["src"],
	video: ["src", "poster"],
	audio: ["src"],
	input: ["src"],
	image: ["href", "xlink:href"],
};
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/g;

export const keyOf = (hk: number, index: number): string => `${hk}:${index}`;

const isElement = (node: T.ChildNode): node is T.Element => "tagName" in node;
const isText = (node: T.ChildNode): node is T.TextNode => node.nodeName === "#text";

/** 文書のフォルダからの相対パスにする。外部の URL などは undefined */
export function toLocalPath(value: string, base = ""): string | undefined {
	const trimmed = value.trim();
	if (trimmed === "" || /^([a-z][a-z\d+.-]*:|\/|#|\?)/i.test(trimmed)) return undefined;
	let path = trimmed.replace(/[?#].*$/s, "");
	try {
		path = decodeURIComponent(path);
	} catch {
		// % を含むファイル名はそのまま使う
	}
	const parts: string[] = base === "" ? [] : base.split("/");
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
		else parts.push(part);
	}
	return parts.join("/") || undefined;
}

const dirname = (path: string): string => path.split("/").slice(0, -1).join("/");

export function cssRefs(css: string, base = ""): string[] {
	return [...css.matchAll(CSS_URL)].flatMap((m) => toLocalPath(m[1] ?? m[2] ?? m[3] ?? "", base) ?? []);
}

export function inlineCssUrls(
	css: string,
	toUrl: (path: string) => string | undefined,
	base = "",
): string {
	return css.replace(CSS_URL, (whole, a?: string, b?: string, c?: string) => {
		const path = toLocalPath(a ?? b ?? c ?? "", base);
		const url = path === undefined ? undefined : toUrl(path);
		return url === undefined ? whole : `url("${url}")`;
	});
}

function* elements(node: T.ParentNode): Generator<T.Element> {
	for (const child of node.childNodes) {
		if (!isElement(child)) continue;
		yield child;
		yield* elements(child);
	}
	if ("content" in node) yield* elements(node.content);
}

const attribute = (element: T.Element, name: string): string | undefined =>
	element.attrs.find((a) => (a.prefix ? `${a.prefix}:${a.name}` : a.name) === name)?.value;

const isStylesheet = (element: T.Element): boolean =>
	element.tagName === "link" &&
	(attribute(element, "rel") ?? "").toLowerCase().split(/\s+/).includes("stylesheet");

const srcsetUrls = (value: string): string[] =>
	/(^|,)\s*(data|hikidashi-blob):/i.test(value)
		? []
		: value.split(",").flatMap((part) => part.trim().split(/\s+/)[0] || []);

/** 本文が参照している手元のファイル（文書のフォルダからの相対パス） */
export function localRefs(source: string): string[] {
	const refs = new Set<string>();
	const add = (value: string | undefined): void => {
		const path = value === undefined ? undefined : toLocalPath(value);
		if (path !== undefined) refs.add(path);
	};
	for (const element of elements(parse(source))) {
		for (const name of URL_ATTRIBUTES[element.tagName] ?? []) add(attribute(element, name));
		for (const url of srcsetUrls(attribute(element, "srcset") ?? "")) add(url);
		if (isStylesheet(element)) add(attribute(element, "href"));
		if (element.tagName === "script") add(attribute(element, "src"));
		const css = element.tagName === "style" ? textOf(element) : (attribute(element, "style") ?? "");
		for (const path of cssRefs(css)) refs.add(path);
	}
	return [...refs];
}

const textOf = (node: T.ParentNode): string =>
	node.childNodes.map((c) => (isText(c) ? c.value : isElement(c) ? textOf(c) : "")).join("");

export function htmlTitle(source: string): string | undefined {
	let heading: string | undefined;
	for (const element of elements(parse(source))) {
		const text = textOf(element).replace(/\s+/g, " ").trim();
		if (text === "") continue;
		// SVG の title は図の説明なので使わない
		if (element.tagName === "title" && element.namespaceURI.endsWith("xhtml")) return text;
		if (element.tagName === "h1") heading ??= text;
	}
	return heading;
}

const escapeAttribute = (value: string): string =>
	value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
export const escapeText = (text: string): string =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll("\u00a0", "&nbsp;");

/** 画面に重ねて見せる変更（まだ承認していない提案） */
export type Mark = {
	id: string;
	start: number;
	end: number;
	after: string;
	/** 範囲の中で変わった箇所。どれか1つでも囲めなければ、範囲の全体を示す */
	parts?: Splice[];
};
/** 元の本文での画像の位置 */
export type ImageRef = { ref: string; start: number; end: number };

export type RenderOptions = {
	/** 画像などを data URL で返す */
	assetUrl: (ref: string) => string | undefined;
	/** CSS とスクリプトの中身を返す */
	assetText: (ref: string) => string | undefined;
	/** head の先頭に入れる文字列 */
	head?: string;
	marks?: Mark[];
};
export type Rendered = {
	html: string;
	/** 書き換えられる文字の、元の本文での位置 */
	refs: Map<string, TextRef>;
	images: ImageRef[];
	/** 文字を直接持つ要素の、元の本文での範囲（data-hk の番号順） */
	blocks: Array<{ start: number; end: number; innerEnd: number; tag: string }>;
	/** 本文の中に表示できた変更の ID */
	marked: Set<string>;
};

type Assets = Pick<RenderOptions, "assetUrl" | "assetText">;

/** 手元のファイルへの参照を、中身に置き換える */
function assetSplices(source: string, element: T.Element, options: Assets): Splice[] {
	const splices: Splice[] = [];
	const location = element.sourceCodeLocation;
	if (!location) return splices;
	const localUrl = (value: string): string | undefined => {
		const path = toLocalPath(value);
		return path === undefined ? undefined : options.assetUrl(path);
	};
	const replaceAttribute = (name: string, value: string): void => {
		const at = location.attrs?.[name];
		if (at) {
			const text = `${name}="${escapeAttribute(value)}"`;
			splices.push({ start: at.startOffset, end: at.endOffset, text });
		}
	};

	for (const name of URL_ATTRIBUTES[element.tagName] ?? []) {
		const url = localUrl(attribute(element, name) ?? "");
		if (url !== undefined) replaceAttribute(name, url);
	}
	const srcset = attribute(element, "srcset");
	if (srcset !== undefined && srcsetUrls(srcset).some((u) => localUrl(u) !== undefined)) {
		const parts = srcset.split(",").map((part) => {
			const [url = "", ...size] = part.trim().split(/\s+/);
			return [localUrl(url) ?? url, ...size].join(" ");
		});
		replaceAttribute("srcset", parts.join(", "));
	}
	const style = attribute(element, "style");
	if (style !== undefined && cssRefs(style).length > 0) {
		replaceAttribute("style", inlineCssUrls(style, options.assetUrl));
	}
	if (element.tagName === "style") {
		for (const child of element.childNodes) {
			const at = isText(child) ? child.sourceCodeLocation : undefined;
			if (!at) continue;
			const css = source.slice(at.startOffset, at.endOffset);
			if (cssRefs(css).length > 0) {
				const text = inlineCssUrls(css, options.assetUrl);
				splices.push({ start: at.startOffset, end: at.endOffset, text });
			}
		}
	}
	if (isStylesheet(element)) {
		const path = toLocalPath(attribute(element, "href") ?? "");
		const css = path === undefined ? undefined : options.assetText(path);
		if (path !== undefined && css !== undefined) {
			const media = attribute(element, "media");
			const inlined = inlineCssUrls(css, options.assetUrl, dirname(path)).replace(
				/<\/style/gi,
				"<\\/style",
			);
			splices.push({
				start: location.startOffset,
				end: location.endOffset,
				text: `<style${media ? ` media="${escapeAttribute(media)}"` : ""}>${inlined}</style>`,
			});
		}
	}
	if (element.tagName === "script" && location.startTag) {
		const path = toLocalPath(attribute(element, "src") ?? "");
		const code = path === undefined ? undefined : options.assetText(path);
		const at = location.attrs?.["src"];
		if (code !== undefined && at) {
			const end = location.startTag.endOffset;
			splices.push(
				{ start: at.startOffset, end: at.endOffset, text: "" },
				{ start: end, end, text: code.replace(/<\/script/gi, "<\\/script") },
			);
		}
	}
	return splices;
}

function inlineFragment(source: string, options: Assets): string {
	const fragment = parseFragment(source, { sourceCodeLocationInfo: true });
	const splices = findBlobRefs(source, options.assetUrl);
	for (const element of elements(fragment)) splices.push(...assetSplices(source, element, options));
	return applySplices(source, splices);
}

const VOID = new Set(["br", "img", "hr", "wbr", "input", "source"]);
/** 中に del と ins を置けない要素 */
const NO_MARK = new Set(
	"html head title script style textarea noscript template table thead tbody tfoot tr colgroup ul ol dl select option video audio picture iframe".split(
		" ",
	),
);
/** 単独では囲めない要素 */
const PART = new Set("html head body thead tbody tfoot tr td th caption col colgroup li dt dd".split(" "));

/** タグの開始と終了がそろっていて、del か ins で囲めるか */
function isWrappable(html: string): boolean {
	const open: string[] = [];
	const rest = html.replace(/<(\/?)([a-z][\w-]*)(?:"[^"]*"|'[^']*'|[^"'<>])*>/gi, (_, close: string, name: string) => {
		const tag = name.toLowerCase();
		if (PART.has(tag) || tag === "script" || tag === "style") open.push("!");
		else if (close) {
			if (open.pop() !== tag) open.push("!", "!");
		} else if (!VOID.has(tag)) open.push(tag);
		return "";
	});
	return open.length === 0 && !/<[a-z/!]/i.test(rest);
}

/** 書かれていない html や body はパーサーが補うので、その中身を直接の子とみなす */
const locatedChildren = (node: T.ParentNode): T.Element[] =>
	node.childNodes
		.filter(isElement)
		.flatMap((child) => (child.sourceCodeLocation ? [child] : locatedChildren(child)));

/** 変更の範囲を囲む要素が、表示できる場所にあるか */
function canMark(document: T.Document, source: string, mark: Splice): boolean {
	if (!isWrappable(source.slice(mark.start, mark.end)) || !isWrappable(mark.text)) return false;
	let parent: T.Element | undefined;
	let node: T.ParentNode = document;
	for (;;) {
		let next: T.Element | undefined;
		for (const child of locatedChildren(node)) {
			const at = child.sourceCodeLocation;
			if (!at) continue;
			const innerStart = child.sourceCodeLocation?.startTag?.endOffset ?? at.startOffset;
			const innerEnd = child.sourceCodeLocation?.endTag?.startOffset ?? at.endOffset;
			if (mark.start >= innerStart && mark.end <= innerEnd) next = child;
			// タグの途中や、要素の一部だけにかかる範囲は囲めない
			else if (mark.start < at.endOffset && mark.end > at.startOffset) {
				if (mark.start > at.startOffset || mark.end < at.endOffset) return false;
			}
		}
		if (!next) break;
		parent = next;
		node = next;
	}
	if (parent === undefined) return true;
	return !NO_MARK.has(parent.tagName) && parent.namespaceURI.endsWith("xhtml");
}

/** 範囲から、提案で囲む部分を除いた残り */
function uncovered(from: number, to: number, covered: Splice[]): Array<[number, number]> {
	const rest: Array<[number, number]> = [];
	let last = from;
	for (const { start, end } of covered) {
		if (end < last || start > to) continue;
		if (start > last) rest.push([last, start]);
		last = Math.max(last, end);
	}
	if (last < to) rest.push([last, to]);
	return rest;
}

/** 隔離した枠で表示する HTML を作る。refs などは元の本文での位置。 */
export function renderHtml(source: string, options: RenderOptions): Rendered {
	const document = parse(source, { sourceCodeLocationInfo: true });
	const splices: Splice[] = findBlobRefs(source, options.assetUrl);
	const refs: Rendered["refs"] = new Map();
	const images: ImageRef[] = [];
	const blocks: Rendered["blocks"] = [];
	const marked = new Set<string>();

	/** 提案として示す範囲。ここで文字ノードが分かれる */
	const covered: Splice[] = [];
	let markedEnd = -1;
	for (const mark of [...(options.marks ?? [])].sort((a, b) => a.start - b.start)) {
		if (mark.start < markedEnd) continue;
		const whole = { start: mark.start, end: mark.end, text: mark.after };
		const shown = [mark.parts ?? [], [whole]].find(
			(parts) => parts.length > 0 && parts.every((part) => canMark(document, source, part)),
		);
		if (!shown) continue;
		markedEnd = mark.end;
		marked.add(mark.id);
		const id = escapeAttribute(mark.id);
		covered.push(...shown);
		for (const { start, end, text } of shown) {
			const added = text && `<ins data-hk-p="${id}">${inlineFragment(text, options)}</ins>`;
			if (start === end) splices.push({ start, end, text: added });
			else {
				splices.push(
					{ start, end: start, text: `<del data-hk-p="${id}">` },
					{ start: end, end, text: `</del>${added}` },
				);
			}
		}
	}

	for (const element of elements(document)) {
		const location = element.sourceCodeLocation;
		const open = location?.startTag ?? location;
		if (!location || !open) continue;
		splices.push(...assetSplices(source, element, options));
		const nameEnd = open.startOffset + 1 + element.tagName.length;

		if (element.tagName === "img") {
			const src = attribute(element, "src") ?? "";
			const ref = src.startsWith("hikidashi-blob:") ? src : toLocalPath(src);
			if (ref !== undefined && options.assetUrl(ref) !== undefined) {
				splices.push({ start: nameEnd, end: nameEnd, text: ` data-hk-img="${images.length}"` });
				images.push({ ref, start: location.startOffset, end: location.endOffset });
			}
		}
		if (SKIP_TEXT.has(element.tagName)) continue;
		const texts = element.childNodes.filter(isText);
		if (!location.startTag || !texts.some((t) => t.value.trim() !== "")) continue;
		const hk = blocks.length;
		blocks.push({
			start: location.startOffset,
			end: location.endOffset,
			innerEnd: location.endTag?.startOffset ?? location.endOffset,
			tag: element.tagName,
		});
		splices.push({ start: nameEnd, end: nameEnd, text: ` data-hk="${hk}"` });
		let index = -1;
		for (const text of texts) {
			const at = text.sourceCodeLocation;
			// パーサーが文字を移動・結合した場合は、範囲と中身が合わないので対象から外す
			if (!at || decode(source.slice(at.startOffset, at.endOffset)) !== text.value) {
				index++;
				continue;
			}
			for (const [start, end] of uncovered(at.startOffset, at.endOffset, covered)) {
				index++;
				const value = decode(source.slice(start, end)) ?? "";
				if (value.trim() !== "") refs.set(keyOf(hk, index), { hk, index, start, end, text: value });
			}
		}
	}

	if (options.head) {
		const root = [...elements(document)];
		const startTag = (tag: string) =>
			root.find((e) => e.tagName === tag)?.sourceCodeLocation?.startTag;
		const doctype = document.childNodes.find(
			(n) => n.nodeName === "#documentType",
		)?.sourceCodeLocation;
		const at = (startTag("head") ?? startTag("html") ?? doctype)?.endOffset ?? 0;
		splices.push({ start: at, end: at, text: options.head });
	}
	return { html: applySplices(source, splices), refs, images, blocks, marked };
}

/** 見える文章を、要素ごとに1行にして返す。版どうしの比較に使う */
export function visibleLines(source: string): string[] {
	const lines: string[] = [];
	const inline = new Set("a b strong em i code span small sub sup mark u s kbd tspan label time abbr".split(" "));
	const visit = (node: T.ParentNode, line: { text: string }): void => {
		for (const child of node.childNodes) {
			if (isText(child)) line.text += child.value;
			else if (isElement(child) && !SKIP_TEXT.has(child.tagName)) {
				if (inline.has(child.tagName)) visit(child, line);
				else {
					flush(line);
					visit(child, line);
					flush(line);
				}
			}
		}
	};
	const flush = (line: { text: string }): void => {
		const text = line.text.replace(/\s+/g, " ").trim();
		if (text !== "") lines.push(text);
		line.text = "";
	};
	const line = { text: "" };
	visit(parse(source), line);
	flush(line);
	return lines;
}

function decode(source: string): string | undefined {
	const [node, ...rest] = parseFragment(source).childNodes;
	return node && rest.length === 0 && isText(node) ? node.value : undefined;
}

/** 画面で入れた改行は U+2028 で届くので、br にする */
const typedText = (text: string): string => escapeText(text).replaceAll("\u2028", "<br>");

/** 文字の範囲だけを書き換える。前後の一致部分は元の表記のまま残す。 */
export function replaceText(source: string, edits: Array<{ ref: TextRef; text: string }>): string {
	return applySplices(
		source,
		edits.map(({ ref, text }) => {
			const raw = source.slice(ref.start, ref.end);
			if (raw !== ref.text) return { start: ref.start, end: ref.end, text: typedText(text) };
			let head = 0;
			while (head < raw.length && head < text.length && raw[head] === text[head]) head++;
			let tail = 0;
			const room = Math.min(raw.length, text.length) - head;
			while (tail < room && raw.at(-1 - tail) === text.at(-1 - tail)) tail++;
			return {
				start: ref.start + head,
				end: ref.end - tail,
				text: typedText(text.slice(head, text.length - tail)),
			};
		}),
	);
}
