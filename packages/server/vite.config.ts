import { join } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

// Folder for separate data and caches, for trying things out without touching your regular
// documents
const isolated = process.env["HIKIDASHI_DEV_DIR"];

export default defineConfig({
	plugins: [
		react(),
		tailwindcss(),
		cloudflare(isolated ? { persistState: { path: join(isolated, "state") } } : {}),
	],
	define: { __IS_SERVE__: "false" },
	// Collect the copyright notices and license texts of the bundled libraries into a file the UI can
	// read
	build: { license: { fileName: "licenses.md" } },
	...(isolated ? { cacheDir: join(isolated, "cache") } : {}),
	fmt: { useTabs: true },
	lint: {
		ignorePatterns: [".cloudflare/**", "dist/**"],
		options: { typeAware: true, typeCheck: true },
		// Tests registered with node:test run even if the returned promise is not awaited
		overrides: [
			{
				files: ["e2e/**", "local/**/*.test.ts"],
				rules: { "typescript/no-floating-promises": "off" },
			},
		],
	},
});
