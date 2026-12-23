import rehypeRaw from "rehype-raw";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

const processor = unified()
	.use(remarkParse)
	.use(remarkGfm)
	.use(remarkMath)
	.use(remarkRehype, {
		allowDangerousHtml: true,
		footnoteLabel: "脚注",
		footnoteBackLabel: "本文に戻る",
	})
	.use(rehypeRaw)
	.use(rehypeStringify);

/** 参照しているファイルや、見える文章を調べるための HTML にする。数式は TeX の文字のまま残る。画面には表示しないこと */
export function markdownToHtml(source: string): string {
	return String(processor.processSync(blankFrontmatter(source)));
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
/** 位置がずれないように、同じ長さの空行にする */
const blankFrontmatter = (source: string): string =>
	source.replace(FRONTMATTER, (all) => "\n".repeat(all.length));

export function markdownTitle(source: string): string | undefined {
	const title = FRONTMATTER.exec(source)?.[1]?.match(/^title:\s*(.+)$/m)?.[1];
	const heading = blankFrontmatter(source)
		.replace(/^(```|~~~)[\s\S]*?^\1/gm, "")
		.match(/^#\s+(.+?)\s*#*$/m)?.[1];
	return (title?.replace(/^(['"])(.*)\1$/, "$2") ?? heading)?.trim() || undefined;
}
