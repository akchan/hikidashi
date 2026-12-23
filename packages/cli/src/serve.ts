// 手元で動かすサーバー（hikidashi serve）の起動と、つなぐときのトークン
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { dataDir, readStore, updateStore, withLock, type Local } from "./store.ts";

export const DEFAULT_PORT = 4177;

/** 手元のほかのサーバーに渡さないように、最後に serve が待ち受けたアドレスのときだけ返す */
export async function localToken(url: string): Promise<string | undefined> {
	const { token, port } = await readStore<Local>("local");
	const { origin } = new URL(url);
	const served = `http://127.0.0.1:${port}`;
	if (origin === `http://localhost:${port}`) {
		throw new Error(
			`localhost は別のサーバーにつながることがあります。hikidashi login ${served} を実行してください`,
		);
	}
	return origin === served ? token : undefined;
}

/** 「off」か1以上の整数。null は消さないことを表す。正しくなければ undefined */
export function parseRetention(value: string): number | null | undefined {
	if (value === "off") return null;
	return /^[1-9]\d{0,4}$/.test(value) ? Number(value) : undefined;
}

export async function runServe(
	options: { port: number; retentionDays: number | null | undefined; resetAuth: boolean },
	out: (line: string) => void,
): Promise<boolean> {
	// 画面のライブラリなどを、ほかのコマンドでは読み込まない
	const { serve } = await import("@hikidashi/server/local");
	const saved = (await readStore<Local>("local")).token;
	const token = options.resetAuth || !saved ? randomBytes(32).toString("base64url") : saved;
	const server = await serve({
		folder: dataDir(),
		port: options.port,
		token,
		retentionDays: options.retentionDays,
		resetSessions: options.resetAuth,
		confirmDeletion: async (count) => {
			const question = `自動削除を${options.retentionDays}日にすると、${count}件の文書がすぐに消え、元に戻せません。`;
			if (!process.stdin.isTTY) {
				out(`${question}端末から実行して、確認に答えてください。`);
				return false;
			}
			const prompt = createInterface({ input: process.stdin, output: process.stdout });
			const answer = await prompt.question(`${question}続けますか？（y/N）`);
			prompt.close();
			return /^y(es)?$/i.test(answer.trim());
		},
	});
	if (!server) {
		out("設定を変えずに終了しました");
		return false;
	}
	await withLock("local", () => updateStore<Local>("local", () => ({ token, port: server.port })));

	const showLogin = (): void => out(`ログイン用の URL（10分以内に1回だけ使えます）：\n  ${server.loginUrl()}`);
	out(`起動しました：${server.url}`);
	out(`データ：${dataDir()}`);
	out(
		server.retentionDays === null
			? "自動削除：しない"
			: `自動削除：最後の更新から${server.retentionDays}日`,
	);
	showLogin();
	out(`CLI の送り先をここにするには、別の端末で hikidashi login ${server.url} を実行してください`);
	if (process.stdin.isTTY) {
		out("Enter キーで新しいログイン用の URL を出し、Ctrl+C で終了します");
		process.stdin.on("data", showLogin);
		// 確認の質問に答えたあとは、入力が止まっている
		process.stdin.resume();
	}
	await new Promise<void>((done) => {
		process.once("SIGINT", done);
		process.once("SIGTERM", done);
	});
	process.stdin.pause();
	await server.close();
	return true;
}
