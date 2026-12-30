/**
 * Builds a static GitHub Pages site from README.md and assets/.
 *   node scripts/pages.ts [outDir]
 *
 * Reads optional environment variables set by GitHub Actions:
 *   PAGES_URL          Public base URL (e.g. https://user.github.io/hikidashi/)
 *   GITHUB_REPOSITORY  owner/repo for linking back to the repository
 *   GITHUB_SERVER_URL  Defaults to https://github.com
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { markdownToHtml } from "@hikidashi/core/markdown";

const ROOT = join(import.meta.dirname, "..");
const outDir = resolve(ROOT, process.argv[2] ?? "_site");

const rawSiteUrl = process.env["PAGES_URL"]?.trim() ?? "";
const siteUrl = rawSiteUrl ? (rawSiteUrl.endsWith("/") ? rawSiteUrl : `${rawSiteUrl}/`) : "";
const repoSlug = process.env["GITHUB_REPOSITORY"]?.trim() ?? "";
const serverUrl = (process.env["GITHUB_SERVER_URL"]?.trim() || "https://github.com").replace(
	/\/+$/,
	"",
);
const repoUrl = repoSlug ? `${serverUrl}/${repoSlug}` : "";

const escapeHtml = (value: string): string =>
	value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

const stripInlineMarkdown = (line: string): string =>
	line
		.replace(/!\[[^\]]*\]\([^)]+\)/g, "")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/[*_~]+/g, "")
		.replace(/\s+/g, " ")
		.trim();

function extractMeta(readme: string): {
	title: string;
	description: string;
	image: string | undefined;
} {
	const lines = readme.split(/\r?\n/);
	const heading = lines.find((l) => /^#\s+/.test(l));
	const title = heading ? stripInlineMarkdown(heading.replace(/^#\s+/, "")) : "hikidashi";

	let description = "";
	for (const line of lines) {
		const trimmed = line.trim();
		if (
			!trimmed ||
			trimmed.startsWith("#") ||
			trimmed.startsWith("![") ||
			trimmed.startsWith("```") ||
			trimmed.startsWith("|")
		)
			continue;
		const plain = stripInlineMarkdown(trimmed);
		if (plain) {
			description = plain.length > 160 ? `${plain.slice(0, 157)}...` : plain;
			break;
		}
	}

	const imageMatch = /!\[[^\]]*\]\(([^)\s]+)\)/.exec(readme);
	const image = imageMatch?.[1];
	return { title, description, image };
}

const readme = readFileSync(join(ROOT, "README.md"), "utf8");
const { title, description, image } = extractMeta(readme);
const bodyHtml = markdownToHtml(readme);

const absoluteImage =
	image && !/^https?:\/\//.test(image)
		? siteUrl
			? new URL(image.replace(/^\.?\//, ""), siteUrl).href
			: undefined
		: image;

const pageTitle = description ? `${title} — ${description}` : title;
const jsonLd = {
	"@context": "https://schema.org",
	"@type": "SoftwareApplication",
	name: title,
	description,
	applicationCategory: "DeveloperApplication",
	operatingSystem: "macOS, Linux, Windows",
	...(siteUrl ? { url: siteUrl } : {}),
	...(repoUrl ? { codeRepository: repoUrl } : {}),
	...(absoluteImage ? { screenshot: absoluteImage } : {}),
};

const metaTags = [
	`<title>${escapeHtml(pageTitle)}</title>`,
	description ? `<meta name="description" content="${escapeHtml(description)}">` : "",
	`<meta name="google-site-verification" content="xHl5Gh-ERHyOW8FWyvysTArJmlQTB62cC3muAp6rTAo">`,
	siteUrl ? `<link rel="canonical" href="${escapeHtml(siteUrl)}">` : "",
	`<meta property="og:type" content="website">`,
	`<meta property="og:title" content="${escapeHtml(title)}">`,
	description ? `<meta property="og:description" content="${escapeHtml(description)}">` : "",
	siteUrl ? `<meta property="og:url" content="${escapeHtml(siteUrl)}">` : "",
	absoluteImage ? `<meta property="og:image" content="${escapeHtml(absoluteImage)}">` : "",
	`<meta name="twitter:card" content="${absoluteImage ? "summary_large_image" : "summary"}">`,
	`<meta name="twitter:title" content="${escapeHtml(title)}">`,
	description ? `<meta name="twitter:description" content="${escapeHtml(description)}">` : "",
	absoluteImage ? `<meta name="twitter:image" content="${escapeHtml(absoluteImage)}">` : "",
	`<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, "\\u003c")}</script>`,
]
	.filter(Boolean)
	.join("\n\t");

const repoLink = repoUrl
	? `<a class="repo-link" href="${escapeHtml(repoUrl)}">View on GitHub</a>`
	: "";

const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	${metaTags}
	<style>
		:root {
			color-scheme: light;
			--bg: rgb(247 246 233);
			--surface: #ffffff;
			--text: #1c1d1b;
			--muted: #5a5d58;
			--border: #dfdfd2;
			--code-bg: #efeee3;
			--accent: #1f5f46;
		}
		* { box-sizing: border-box; }
		body {
			margin: 0;
			background: var(--bg);
			color: var(--text);
			font: 16px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
		}
		header {
			border-bottom: 1px solid var(--border);
			background: rgba(247, 246, 233, 0.9);
			backdrop-filter: blur(8px);
			position: sticky;
			top: 0;
			z-index: 10;
		}
		.bar {
			max-width: 56rem;
			margin: 0 auto;
			padding: 0.75rem 1.5rem;
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 1rem;
		}
		.brand {
			font-weight: 700;
			color: var(--text);
			text-decoration: none;
			letter-spacing: -0.01em;
		}
		.repo-link {
			display: inline-block;
			padding: 0.35rem 0.85rem;
			border-radius: 6px;
			background: var(--text);
			color: #fff;
			text-decoration: none;
			font-size: 0.875rem;
			font-weight: 500;
		}
		.repo-link:hover { opacity: 0.86; }
		main {
			max-width: 56rem;
			margin: 0 auto;
			padding: 2rem 1.5rem 4rem;
		}
		h1 { font-size: 2.25rem; line-height: 1.2; margin: 0 0 1rem; letter-spacing: -0.02em; }
		h2 { font-size: 1.45rem; line-height: 1.3; margin: 2.25rem 0 0.75rem; padding-bottom: 0.3rem; border-bottom: 1px solid var(--border); }
		h3 { font-size: 1.125rem; margin: 1.5rem 0 0.5rem; }
		p { margin: 0.85rem 0; }
		a { color: var(--accent); }
		img {
			display: block;
			max-width: 100%;
			height: auto;
			margin: 1.5rem 0;
			border-radius: 10px;
			border: 1px solid var(--border);
			box-shadow: 0 8px 28px rgba(0, 0, 0, 0.08);
		}
		code {
			font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
			font-size: 0.875em;
			background: var(--code-bg);
			padding: 0.15em 0.38em;
			border-radius: 4px;
		}
		pre {
			background: var(--surface);
			border: 1px solid var(--border);
			border-radius: 8px;
			padding: 1rem 1.15rem;
			overflow-x: auto;
			line-height: 1.5;
		}
		pre code { background: none; padding: 0; font-size: 0.85rem; }
		ul, ol { padding-left: 1.4rem; }
		li { margin: 0.35rem 0; }
		table { width: 100%; border-collapse: collapse; margin: 1.25rem 0; background: var(--surface); }
		th, td { border: 1px solid var(--border); padding: 0.5rem 0.75rem; text-align: left; }
		th { background: var(--code-bg); font-weight: 600; }
		details { margin: 1.25rem 0; padding: 0.75rem 1rem; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }
		summary { cursor: pointer; font-weight: 500; }
	</style>
</head>
<body>
	<header>
		<div class="bar">
			<a class="brand" href="./">${escapeHtml(title)}</a>
			${repoLink}
		</div>
	</header>
	<main>
${bodyHtml}
	</main>
</body>
</html>
`;

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "index.html"), html);
writeFileSync(join(outDir, ".nojekyll"), "");

const assetsDir = join(ROOT, "assets");
if (existsSync(assetsDir)) {
	cpSync(assetsDir, join(outDir, "assets"), { recursive: true });
}

const robots = [
	"User-agent: *",
	"Allow: /",
	...(siteUrl ? [`Sitemap: ${siteUrl}sitemap.xml`] : []),
	"",
].join("\n");
writeFileSync(join(outDir, "robots.txt"), robots);

if (siteUrl) {
	const today = new Date().toISOString().slice(0, 10);
	const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
	<url>
		<loc>${escapeHtml(siteUrl)}</loc>
		<lastmod>${today}</lastmod>
	</url>
</urlset>
`;
	writeFileSync(join(outDir, "sitemap.xml"), sitemap);
}

console.log(`Built GitHub Pages site in ${outDir}`);
