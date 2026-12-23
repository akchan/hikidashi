/**
 * 使っているライブラリの一覧を作り、ライセンスを調べる。
 *   node scripts/sbom.ts          sbom.cdx.json と DEPENDENCIES.md を書き直す
 *   node scripts/sbom.ts --check  書き直しが要るときと、ライセンスに問題があるときに失敗する
 */
import { execFileSync } from "node:child_process";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SBOM = "sbom.cdx.json";
const LIST = "DEPENDENCIES.md";

/** 著作権表示を残せば、組み込んで配れるライセンス */
const PERMISSIVE = new Set([
	"0BSD",
	"Apache-2.0",
	"BlueOak-1.0.0",
	"BSD-2-Clause",
	"BSD-3-Clause",
	"CC0-1.0",
	"ISC",
	"MIT",
	"Unlicense",
	"Zlib",
]);
/** 開発用に限って認めるもの。成果物に入らないことを確認してから加える */
const DEV_ONLY = [
	{
		name: /^lightningcss(-|$)/,
		license: "MPL-2.0",
		reason: "ビルド時に CSS を変換する道具。変更せずに使い、成果物には入らない",
	},
	{
		name: /^@img\/sharp-/,
		license: "LGPL-3.0-or-later",
		reason: "手元の開発サーバーが使う画像処理のライブラリ。成果物には入らない",
	},
];
/** 開発用の依存だが、作った CSS が成果物に入るもの */
const EMITTED = new Set(["tailwindcss", "daisyui"]);

/** 直接使っているライブラリの用途。加えたり外したりしたら、ここも直す */
const PURPOSES: Record<string, string> = {
	"@cloudflare/vite-plugin": "開発サーバーとビルドで Worker を動かす",
	"@cloudflare/vitest-plugin": "Worker と同じ環境でのテスト",
	"@codemirror/commands": "Markdown のエディタ：キー操作、取り消し",
	"@codemirror/lang-markdown": "Markdown のエディタ：Markdown の構文解析",
	"@codemirror/language": "Markdown のエディタ：構文木、コードの色分け",
	"@codemirror/language-data": "コードの色分け：言語の一覧と、言語ごとの読み込み",
	"@codemirror/state": "Markdown のエディタ：本文と変更の管理",
	"@codemirror/view": "Markdown のエディタ：表示",
	"@hono/node-server": "手元で動かすサーバー（serve）：HTTP",
	"@hono/zod-validator": "API の入力の検証",
	"@lezer/common": "構文木の型",
	"@lezer/highlight": "コードの色分け：構文と色の対応",
	"@lezer/markdown": "Markdown の構文解析：表や数式の拡張",
	"@modelcontextprotocol/client": "MCP のテスト",
	"@modelcontextprotocol/server": "MCP サーバー",
	"@tailwindcss/vite": "CSS の生成",
	"@tanstack/react-query": "サーバーから取得したデータの管理",
	"@types/node": "型",
	"@types/react": "型",
	"@types/react-dom": "型",
	"@types/ws": "型",
	"@vitejs/plugin-react": "React のビルド",
	cf: "Cloudflare の CLI",
	daisyui: "画面の部品の CSS",
	diff: "版どうしの差分（行の単位）",
	hono: "Worker のルーティング",
	jose: "Access の JWT の検証",
	katex: "数式の表示",
	parse5: "HTML の構文解析",
	"playwright-core": "ブラウザでの通しテスト",
	react: "画面",
	"react-dom": "画面",
	"rehype-raw": "Markdown から HTML への変換",
	"rehype-stringify": "Markdown から HTML への変換",
	"remark-gfm": "Markdown の表、脚注など",
	"remark-math": "Markdown の数式",
	"remark-parse": "Markdown の構文解析",
	"remark-rehype": "Markdown から HTML への変換",
	tailwindcss: "CSS の生成",
	typescript: "型検査",
	unified: "Markdown の変換の土台",
	vite: "ビルド",
	"vite-plus": "ビルド、整形、静的検査",
	vitest: "テスト",
	ws: "手元で動かすサーバー（serve）：更新を知らせる WebSocket",
	zod: "データの形の検証",
};

type Component = {
	"bom-ref": string;
	name: string;
	version: string;
	licenses?: Array<{ expression?: string; license?: { id?: string; name?: string } }>;
	properties?: Array<{ name: string; value: string }>;
};
type Bom = {
	serialNumber?: string;
	metadata: { timestamp?: string; tools?: Array<{ version?: string }>; component: Component };
	components: Component[];
	dependencies: Array<{ ref: string }>;
};
type Package = {
	name: string;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
};

function readBom(): Bom {
	// npm install -w などの指定が、環境変数で伝わらないようにする
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)),
	);
	const args = ["sbom", "--package-lock-only", "--sbom-format", "cyclonedx"];
	const text = execFileSync("npm", args, { cwd: ROOT, env, encoding: "utf8", maxBuffer: 1e8 });
	const bom = JSON.parse(text) as Bom;
	// 依存が同じなら、いつどこで作っても同じ内容にする
	delete bom.serialNumber;
	delete bom.metadata.timestamp;
	for (const tool of bom.metadata.tools ?? []) delete tool.version;
	bom.metadata.component.name = "hikidashi";
	const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
	bom.components.sort((a, b) => order(a["bom-ref"], b["bom-ref"]));
	bom.dependencies.sort((a, b) => order(a.ref, b.ref));
	return bom;
}

const nameOf = (c: Component): string => c["bom-ref"].replace(/@[^@]*$/, "");
const isOwn = (name: string): boolean => name.startsWith("@hikidashi/");
const licenseOf = (c: Component): string =>
	(c.licenses ?? [])
		.map((l) => l.expression ?? l.license?.id ?? l.license?.name ?? "")
		.join(" AND ");
const isShipped = (c: Component): boolean =>
	EMITTED.has(nameOf(c)) ||
	!c.properties?.some((p) => p.name === "cdx:npm:package:development" && p.value === "true");

/** OR はどれか1つ、AND はすべてが allowed に含まれればよい */
const satisfies = (license: string, allowed: (id: string) => boolean): boolean =>
	license
		.replace(/[()]/g, "")
		.split(/\s+OR\s+/)
		.some((part) => part.split(/\s+AND\s+/).every((id) => allowed(id.trim())));

function problemsOf(components: Component[]): string[] {
	return components.flatMap((c) => {
		const [name, license] = [nameOf(c), licenseOf(c)];
		if (satisfies(license, (id) => PERMISSIVE.has(id))) return [];
		const exceptions = isShipped(c) ? [] : DEV_ONLY.filter((e) => e.name.test(name));
		const isAllowed = satisfies(
			license,
			(id) => PERMISSIVE.has(id) || exceptions.some((e) => e.license === id),
		);
		if (isAllowed) return [];
		const place = isShipped(c) ? "成果物に入る" : "開発用";
		return [`${c["bom-ref"]}（${place}）のライセンスを確認してください：${license || "記載なし"}`];
	});
}

function listOf(components: Component[], direct: Map<string, Direct>): string {
	const unique = (values: string[]): string[] => [...new Set(values)].sort();
	const table = (names: string[]): string[] => [
		"| ライブラリ | 版 | ライセンス | 用途 | 使う場所 |",
		"|---|---|---|---|---|",
		...names.map((name) => {
			const { actual = name, places } = direct.get(name) ?? {};
			const found = components.filter((c) => nameOf(c) === actual);
			const label = actual === name ? name : `${name}（実体は${actual}）`;
			const versions = unique(found.map((c) => c.version)).join("、");
			const licenses = unique(found.map(licenseOf)).join("、");
			return `| ${label} | ${versions} | ${licenses} | ${PURPOSES[name] ?? "（未記入）"} | ${unique([...(places ?? [])]).join("、")} |`;
		}),
	];
	const names = [...direct.keys()].sort();
	const byLicense = (list: Component[]): string[] => {
		const groups = Map.groupBy(list, licenseOf);
		return [...groups]
			.sort(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : 1))
			.map(([license, found]) => {
				const members = unique(found.map(nameOf));
				const text = members.length > 12 ? `${members.length}個` : members.join("、");
				return `| ${license} | ${text} |`;
			});
	};
	const dev = components.filter((c) => !isShipped(c));
	return [
		"# 使っているライブラリ",
		"",
		"`npm run sbom`で作った一覧なので、直接は書き換えない。用途は`scripts/sbom.ts`に書く。間接的な依存も含むすべての一覧は、CycloneDX形式の`sbom.cdx.json`にある。",
		"",
		"## 成果物に入るもの",
		"",
		...table(names.filter((n) => direct.get(n)?.isRuntime)),
		"",
		`間接的な依存を含めると${components.length - dev.length}個。ライセンスの内訳は次のとおり。`,
		"",
		"| ライセンス | ライブラリ |",
		"|---|---|",
		...byLicense(components.filter(isShipped)),
		"",
		"## 開発だけに使うもの",
		"",
		...table(names.filter((n) => !direct.get(n)?.isRuntime)),
		"",
		`間接的な依存を含めると${dev.length}個（ほかのOS用のものも数える）。`,
		"",
		"次のライセンスには、改変や配布のときに守る条件があるので、開発用に限って認めている。",
		"",
		"| ライブラリ | ライセンス | 認める理由 |",
		"|---|---|---|",
		...DEV_ONLY.map((e) => {
			const found = dev.filter((c) => e.name.test(nameOf(c)) && licenseOf(c).includes(e.license));
			const [first = ""] = unique(found.map(nameOf));
			const rest = found.length > 1 ? `など${found.length}個` : "";
			return `| ${first}${rest} | ${e.license} | ${e.reason} |`;
		}),
		"",
	].join("\n");
}

const packages = ["package.json", ...globSync("packages/*/package.json", { cwd: ROOT })];
type Direct = { places: Set<string>; isRuntime: boolean; actual: string };
const direct = new Map<string, Direct>();
for (const file of packages) {
	const info = JSON.parse(readFileSync(join(ROOT, file), "utf8")) as Package;
	for (const [name, range] of Object.entries({ ...info.dependencies, ...info.devDependencies })) {
		if (isOwn(name)) continue;
		// 「npm:別の名前@版」と書くと、別のパッケージに差し替わる
		const actual = /^npm:(@?[^@]+)@/.exec(range)?.[1] ?? name;
		const found = direct.get(name) ?? { places: new Set(), isRuntime: false, actual };
		found.places.add(isOwn(info.name) ? info.name.replace("@hikidashi/", "") : "全体");
		if (info.dependencies?.[name] || EMITTED.has(name)) found.isRuntime = true;
		direct.set(name, found);
	}
}
const bom = readBom();
const components = bom.components.filter((c) => !isOwn(nameOf(c)));
const problems = problemsOf(components);
for (const name of direct.keys())
	if (!PURPOSES[name])
		problems.push(`${name} の用途を scripts/sbom.ts の PURPOSES に書いてください`);
for (const name of Object.keys(PURPOSES))
	if (!direct.has(name)) problems.push(`${name} は使っていないので、PURPOSES から消してください`);

const outputs = [
	[SBOM, `${JSON.stringify(bom, null, "\t")}\n`],
	[LIST, listOf(components, direct)],
] as const;
const isCheck = process.argv.includes("--check");
for (const [name, text] of outputs) {
	const path = join(ROOT, name);
	if (!isCheck) writeFileSync(path, text);
	else if (globSync(path).length === 0 || readFileSync(path, "utf8") !== text)
		problems.push(`${name} が今の依存と違います。npm run sbom で作り直してください`);
}
for (const problem of problems) console.error(problem);
// npm install のあとの自動実行では、知らせるだけにする
if (isCheck && problems.length > 0) process.exitCode = 1;
if (problems.length === 0) console.log(`ライブラリ ${components.length}個、ライセンスの問題なし`);
