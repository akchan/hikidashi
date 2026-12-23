import { join } from "node:path";
import { defineConfig } from "vite-plus";

// 文書の処理のテストを、手元の Node.js と node:sqlite でも動かす
export default defineConfig({
	resolve: {
		alias: [
			{ find: "./target.ts", replacement: join(import.meta.dirname, "test/target.local.ts") },
		],
	},
	test: { include: ["test/review.test.ts", "test/documents.test.ts"], environment: "node" },
});
