// hikidashi serve が配る画面を作る。Worker は作らない
import { join } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

const root = join(import.meta.dirname, "..");

export default defineConfig({
	root,
	plugins: [react(), tailwindcss()],
	build: {
		outDir: join(root, "dist/local"),
		emptyOutDir: true,
		license: { fileName: "licenses.md" },
	},
});
