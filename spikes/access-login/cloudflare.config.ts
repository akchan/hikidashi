import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "hikidashi-verify",
		compatibilityDate: "2026-12-17",
		entrypoint,
		env: {
			TEAM_DOMAIN: bindings.text(process.env["ACCESS_TEAM_DOMAIN"] ?? ""),
			POLICY_AUD: bindings.text(process.env["ACCESS_AUD"] ?? ""),
		},
	},
});
