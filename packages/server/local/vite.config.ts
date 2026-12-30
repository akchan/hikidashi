// Builds the UI served by hikidashi serve. Does not build the Worker
import { join } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

const root = join(import.meta.dirname, "..");

export default defineConfig({
	root,
	plugins: [react(), tailwindcss()],
	define: { __IS_SERVE__: "true" },
	build: {
		outDir: join(root, "dist/local"),
		emptyOutDir: true,
		license: { fileName: "licenses.md" },
	},
});
