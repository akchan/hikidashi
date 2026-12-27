import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
	worker: {
		name: "hikidashi",
		compatibilityDate: "2026-12-17",
		entrypoint,
		assets: { notFoundHandling: "single-page-application", runWorkerFirst: true },
		exports: { Workspace: exports.durableObject({ storage: "sqlite" }) },
		env: {
			ASSETS: bindings.assets(),
			// If left empty, the Worker rejects every request
			ACCESS_TEAM_DOMAIN: bindings.text(process.env["HIKIDASHI_ACCESS_TEAM_DOMAIN"] ?? ""),
			ACCESS_AUD: bindings.text(process.env["HIKIDASHI_ACCESS_AUD"] ?? ""),
			// Optional: restrict user JWTs to a single owner email address
			ALLOWED_EMAIL: bindings.text(process.env["HIKIDASHI_ALLOWED_EMAIL"] ?? ""),
			// Optional: disallow external CDN scripts/styles/fonts inside sandboxed HTML documents
			NO_CDN: bindings.text(process.env["HIKIDASHI_NO_CDN"] ?? ""),
			// Allow access from localhost without logging in, but only under cf dev
			LOCAL_DEV: bindings.text(mode === "development" ? "1" : ""),
		},
	},
}));
