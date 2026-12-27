import rehypeRaw from "rehype-raw";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).freeze();
const processor = parser()
	.use(remarkRehype, { allowDangerousHtml: true })
	.use(rehypeRaw)
	.use(rehypeStringify);

/**
 * Converts to HTML for finding referenced files and visible text. Formulas stay as TeX source.
 * Never display the result in the UI
 */
export function markdownToHtml(source: string): string {
	return String(processor.processSync(blankFrontmatter(source)));
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
/** Replaces the front matter with the same number of blank lines so that positions do not shift */
const blankFrontmatter = (source: string): string =>
	source.replace(FRONTMATTER, (all) => "\n".repeat(all.length));

type Node = {
	type: string;
	value?: string;
	label?: string | null;
	referenceType?: string;
	children?: Node[];
	position?: { start: { offset?: number }; end: { offset?: number } };
};

/**
 * Returns the text that the editor displays, without whitespace. The editor hides markers and image
 * descriptions but shows everything else as written, including character references. Must match
 * plain in the server's ui/src/markdown/syntax.ts.
 */
export function markdownText(source: string): string {
	const blanked = blankFrontmatter(source);
	const visit = (node: Node, isQuoted: boolean): string => {
		const end = node.position?.end.offset ?? 0;
		const raw = blanked.slice(node.position?.start.offset ?? 0, end);
		const children = (): string =>
			(node.children ?? []).map((n) => visit(n, isQuoted || node.type === "blockquote")).join("");
		switch (node.type) {
			case "text": {
				const text = isQuoted ? raw.replace(/\n[ \t]*(?:>[ \t]?)+/g, "\n") : raw;
				return text.replace(/\\([!-/:-@[-`{-~])/g, "$1");
			}
			case "html":
				return raw.replace(/<!--[\s\S]*?-->|<[^>]*>/g, "");
			case "inlineCode":
			case "code":
			case "math":
				return node.value ?? "";
			case "inlineMath": {
				// The editor does not read amounts such as "$5 and $6" as formulas
				const isMath = raw.startsWith("$$") || (/^\$\S(?:.*\S)?\$$/s.test(raw) && !/\d/.test(blanked[end] ?? ""));
				return isMath ? (node.value ?? "") : raw;
			}
			case "delete":
				// The editor requires two tildes
				return raw.startsWith("~~") ? children() : `~${children()}~`;
			case "footnoteReference":
				return raw.slice(2, -1);
			case "footnoteDefinition":
				return `${node.label ?? ""}:${children()}`;
			case "linkReference":
				return node.referenceType === "shortcut" ? `[${children()}]` : children();
			case "image":
			case "imageReference":
			case "definition":
				return "";
			default:
				return children();
		}
	};
	return visit(parser.parse(blanked) as Node, false).replace(/\s+/g, "");
}

export function markdownTitle(source: string): string | undefined {
	const title = FRONTMATTER.exec(source)?.[1]?.match(/^title:\s*(.+)$/m)?.[1];
	const heading = blankFrontmatter(source)
		.replace(/^(```|~~~)[\s\S]*?^\1/gm, "")
		.match(/^#\s+(.+?)\s*#*$/m)?.[1];
	return (title?.replace(/^(['"])(.*)\1$/, "$2") ?? heading)?.trim() || undefined;
}
