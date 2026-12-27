import { exports } from "cloudflare:workers";
import { createApp } from "./app.ts";
import { authenticate } from "./auth.ts";

export const app = createApp<Env>((env) => {
	// This is a single-user tool, so there is only one place to store data
	const workspace = exports.Workspace.getByName("default");
	return {
		workspace,
		authenticate: (request) =>
			authenticate(request, {
				teamDomain: env.ACCESS_TEAM_DOMAIN,
				audience: env.ACCESS_AUD,
				allowedEmail: env.ALLOWED_EMAIL,
				localDev: env.LOCAL_DEV === "1",
			}),
		assets: (request) => env.ASSETS.fetch(request),
		connect: (request) => workspace.fetch(request),
		isDev: env.LOCAL_DEV === "1",
		noCdn: env.NO_CDN === "1",
	};
});
