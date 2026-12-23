import workersLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [cloudflare()],
	fmt: { useTabs: true },
	lint: {
		extends: [workersLint],
		env: workersLint.env,
		ignorePatterns: workersLint.ignorePatterns,
		options: { typeAware: true, typeCheck: true },
		overrides: [
			{
				// `import * as entrypoint` lets defineConfig infer the Worker's types.
				// cf only reads the entrypoint's path and doesn't load the module.
				files: ["cloudflare.config.ts"],
				rules: { "import/no-namespace": "off" },
			},
			{
				// 使い捨ての検証用CLI。端末に出力し、外部のJSONを型アサーションで受ける。
				// 本番のCLIでは境界で検証し、この緩和は持ち込まない。
				files: ["scripts/**"],
				rules: {
					"no-console": "off",
					"typescript/no-unsafe-type-assertion": "off",
					"quality/no-chained-type-assertions": "off",
					"quality/no-unknown-returns": "off",
					"quality/no-unsafe-dictionary-type": "off",
				},
			},
			{
				// Workers Logs captures console output from the Worker.
				files: ["src/**"],
				rules: {
					"no-console": ["error", { allow: ["log", "warn", "error"] }],
				},
			},
		],
	},
});
