// 文書の処理のテストで使う、サーバーへの入り口。
// 手元の Node.js でも同じテストを動かすときは、vitest.local.config.ts が target.local.ts に差し替える
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { app } from "../src/cloudflare.ts";

const local = { ...env, LOCAL_DEV: "1" } as Env;
const stub = () => exports.Workspace.getByName("default");

export const request = async (path: string, init: RequestInit = {}): Promise<Response> =>
	app.request(`http://localhost${path}`, init, local);

export const sql = (query: string, ...bindings: Array<string | number>): Promise<void> =>
	runInDurableObject(stub(), (_, state) => {
		state.storage.sql.exec(query, ...bindings);
	});

/** 期限切れの文書を消す処理を動かし、次に動く時刻を返す */
export async function expire(): Promise<number | null> {
	await runDurableObjectAlarm(stub());
	return runInDurableObject(stub(), (_, state) => state.storage.getAlarm());
}
