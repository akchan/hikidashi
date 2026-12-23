import { join } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

// 普段の文書に触れずに試すとき、データとキャッシュを置くフォルダを分ける
const isolated = process.env["HIKIDASHI_DEV_DIR"];

export default defineConfig({
	plugins: [
		react(),
		tailwindcss(),
		cloudflare(isolated ? { persistState: { path: join(isolated, "state") } } : {}),
	],
	// 成果物に入ったライブラリの著作権表示とライセンスの本文を、画面から読めるファイルにまとめる
	build: { license: { fileName: "licenses.md" } },
	...(isolated ? { cacheDir: join(isolated, "cache") } : {}),
	fmt: { useTabs: true },
	lint: {
		ignorePatterns: [".cloudflare/**", "dist/**"],
		options: { typeAware: true, typeCheck: true },
		// node:test の test は、待たなくても実行される
		overrides: [
			{
				files: ["e2e/**", "local/**/*.test.ts"],
				rules: { "typescript/no-floating-promises": "off" },
			},
		],
	},
});
