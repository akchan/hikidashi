#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { actorSchema } from "@hikidashi/core";
import { documentId } from "@hikidashi/core/mcp";
import { Api } from "./api.ts";
import { serveMcp } from "./mcp.ts";
import { isLocal, login, normalizeUrl } from "./oauth.ts";
import { exportHistory, pull } from "./pull.ts";
import { ConflictError, push } from "./push.ts";
import { DEFAULT_PORT, parseRetention, runServe } from "./serve.ts";
import { describeStatus } from "./status.ts";
import { readStore, updateStore, withLock, type Config, type Seen } from "./store.ts";
import { describeEvent, watch } from "./watch.ts";

const USAGE = `使い方：
  hikidashi login <URL>      ログインする
  hikidashi push <file>      文書と、参照している画像・CSS を送り、URL を出す
  hikidashi pull <文書>      本文と画像をファイルに取り出す
  hikidashi list             文書の一覧と、未処理の件数を出す
  hikidashi status <文書>    未処理のコメント・提案と、自分が書き換えた箇所を出す
  hikidashi watch [文書]     新しいコメントや判断を1行ずつ出し続ける
  hikidashi export <文書>    版・コメント・提案をすべて JSON に書き出す
  hikidashi mcp              標準入出力の MCP サーバーとして動く
  hikidashi serve            Cloudflare を使わず、手元でサーバーを動かす

<文書> には、ID、URL、push したファイルのパスのどれかを指定する。

オプション：
  --actor <名前>     誰の操作か（例：claude-code）。環境変数 HIKIDASHI_ACTOR でも指定できる
  --base <版>        push：取り込み済みのサーバーの版を指定する
  --out <パス>       pull、export：書き出す場所を指定する
  --force            pull：手元だけの変更があっても上書きする
  --all              watch：AI の操作も出す
  --once             watch：1件出したら終わる
  --root <フォルダ>  mcp：送ってよいファイルのあるフォルダ。複数指定できる。省略すると今のフォルダ
  --json             結果を JSON で出す
  --port <番号>      serve：待ち受けるポート。省略すると${DEFAULT_PORT}
  --retention <日数> serve：最後の更新から何日で文書を消すか。off なら消さない。
                     次からは省略しても同じ設定になる（最初は60日）
  --reset-auth       serve：ブラウザのログインと CLI のトークンをすべて無効にして、作り直す

環境変数 HIKIDASHI_URL で、送り先の URL を一時的に変えられる。`;

const DAY = 24 * 60 * 60 * 1000;
const out = (line: string): void => void process.stdout.write(`${line}\n`);
const note = (line: string): void => void process.stderr.write(`${line}\n`);

class UsageError extends Error {}

function actorName(value: string | undefined): string {
	const name = value ?? process.env["HIKIDASHI_ACTOR"];
	if (!name) throw new UsageError("--actor か環境変数 HIKIDASHI_ACTOR で、誰の操作かを指定してください");
	const actor = `${name}@${hostname()}`;
	if (!actorSchema.safeParse(actor).success) {
		throw new UsageError("名前に使えるのは、半角の英数字と . _ - だけです");
	}
	return actor;
}

async function serverUrl(): Promise<string> {
	const url = process.env["HIKIDASHI_URL"] ?? (await readStore<Config>("config")).url;
	if (!url) throw new UsageError("送り先がありません。hikidashi login <URL> を実行してください");
	return normalizeUrl(url);
}

/** ID、URL、push したファイルのパスから、文書の ID を求める */
async function resolveDocument(url: string, value: string): Promise<string> {
	if (/^https?:/.test(value)) return documentId(value);
	const path = await realpath(resolve(value)).catch(() => resolve(value));
	return (await readStore<Seen>("seen"))[url]?.[path]?.id ?? value;
}

async function main(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			actor: { type: "string" },
			base: { type: "string" },
			out: { type: "string" },
			force: { type: "boolean", default: false },
			all: { type: "boolean", default: false },
			once: { type: "boolean", default: false },
			root: { type: "string", multiple: true },
			json: { type: "boolean", default: false },
			port: { type: "string" },
			retention: { type: "string" },
			"reset-auth": { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	const [command, target, ...rest] = positionals;
	if (values.help || command === undefined) {
		out(USAGE);
		return;
	}
	if (rest.length > 0) throw new UsageError("引数が多すぎます");

	if (command === "login") {
		if (!target) throw new UsageError("URL を指定してください");
		const url = normalizeUrl(target);
		if (isLocal(url)) {
			await withLock("config", () => updateStore<Config>("config", (c) => ({ ...c, url })));
		} else {
			await login(url, note);
		}
		const me = await new Api(url, `login@${hostname()}`).me();
		if (!me.oauth && !isLocal(url)) {
			note("警告：Access の JWT に oauth がありません。CLI とブラウザを区別できない状態です");
		}
		out(`ログインしました：${url}`);
		return;
	}
	if (command === "serve") {
		if (target) throw new UsageError("引数が多すぎます");
		const port = Number(values.port ?? DEFAULT_PORT);
		if (!(Number.isInteger(port) && port > 0 && port < 65536)) {
			throw new UsageError("--port には1から65535の番号を指定してください");
		}
		const retentionDays = values.retention === undefined ? undefined : parseRetention(values.retention);
		if (values.retention !== undefined && retentionDays === undefined) {
			throw new UsageError("--retention には1以上の日数か off を指定してください");
		}
		if (!(await runServe({ port, retentionDays, resetAuth: values["reset-auth"] }, out))) process.exitCode = 1;
		return;
	}
	if (command === "push") {
		if (!target) throw new UsageError("ファイルを指定してください");
		const base = values.base === undefined ? undefined : Number(values.base);
		if (base !== undefined && !(Number.isInteger(base) && base > 0)) {
			throw new UsageError("--base には版の番号を指定してください");
		}
		const api = new Api(await serverUrl(), actorName(values.actor));
		const result = await push(api, target, { base }, (w) => note(`警告：${w}`));
		if (values.json) out(JSON.stringify(result));
		else {
			if (result.unchanged) note(`変更はありません（版${result.version}）`);
			out(result.url);
		}
		return;
	}
	if (command === "list") {
		const api = new Api(await serverUrl(), actorName(values.actor));
		const documents = await api.documents();
		if (values.json) {
			out(JSON.stringify(documents));
			return;
		}
		for (const d of documents) {
			const isExpiring = d.expiresAt !== null && Math.ceil((d.expiresAt - Date.now()) / DAY) <= 7;
			const expiry = isExpiring ? `\t${new Date(d.expiresAt ?? 0).toLocaleDateString("ja-JP")}に自動削除` : "";
			const counts = `提案${d.pendingProposals}\tコメント${d.openComments}`;
			out(`${d.id}\t版${d.latestVersion}\t${counts}\t${d.title}\t${d.sourceHost}:${d.sourcePath}${expiry}`);
		}
		return;
	}
	if (command === "mcp") {
		if (target) throw new UsageError("引数が多すぎます");
		const actor = values.actor ?? process.env["HIKIDASHI_ACTOR"];
		if (actor) actorName(actor);
		await serveMcp(await serverUrl(), actor, values.root ?? ["."], note);
		return;
	}
	if (command === "watch") {
		const api = new Api(await serverUrl(), actorName(values.actor));
		await watch(
			api,
			{
				documentId: target && (await resolveDocument(api.url, target)),
				all: values.all,
				once: values.once,
			},
			(event) => out(values.json ? JSON.stringify(event) : describeEvent(event)),
			note,
		);
		return;
	}
	if (command === "status" || command === "pull" || command === "export") {
		if (!target) throw new UsageError("文書を指定してください");
		const api = new Api(await serverUrl(), actorName(values.actor));
		const id = await resolveDocument(api.url, target);
		if (command === "status") {
			const status = await api.status(id);
			out(values.json ? JSON.stringify(status) : describeStatus(status, api.url));
		} else if (command === "pull") {
			const pulled = await pull(api, id, { out: values.out, force: values.force });
			if (values.json) out(JSON.stringify(pulled));
			else {
				if (pulled.unchanged) note(`変更はありません（版${pulled.version}）`);
				out(pulled.path);
			}
		} else out(await exportHistory(api, id, values.out ?? `${id}.json`));
		return;
	}
	throw new UsageError(`${command} というコマンドはありません`);
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	const cause = error instanceof Error && error.cause instanceof Error ? `（${error.cause.message}）` : "";
	note(`${message}${cause}`);
	const isUsage =
		error instanceof UsageError ||
		(error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"));
	if (isUsage) note(`\n${USAGE}`);
	process.exitCode = isUsage ? 2 : error instanceof ConflictError ? 3 : 1;
}
