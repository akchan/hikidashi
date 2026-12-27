// Bundles the CLI and everything it imports into plain JavaScript for the npm package. Node.js does
// not run TypeScript files inside node_modules
import { join } from "node:path";
import { defineConfig } from "vite-plus";

export default defineConfig({
	root: import.meta.dirname,
	ssr: { noExternal: true, external: ["bufferutil", "utf-8-validate"] },
	build: {
		ssr: join(import.meta.dirname, "src/main.ts"),
		outDir: join(import.meta.dirname, "../../dist/npm/dist"),
		emptyOutDir: true,
		target: "node24",
		minify: false,
		license: { fileName: "licenses.md" },
		// setup.ts and serve.ts look up files relative to their own folder, so keep every chunk at the
		// top level
		rollupOptions: { output: { entryFileNames: "[name].js", chunkFileNames: "[name]-[hash].js" } },
	},
});
