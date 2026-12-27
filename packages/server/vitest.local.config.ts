import { join } from "node:path";
import { defineConfig } from "vite-plus";

// Runs the document tests on local Node.js and node:sqlite as well
export default defineConfig({
	resolve: {
		alias: [
			{ find: "./target.ts", replacement: join(import.meta.dirname, "test/target.local.ts") },
		],
	},
	test: { include: ["test/review.test.ts", "test/documents.test.ts"], environment: "node" },
});
