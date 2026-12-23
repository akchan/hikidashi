import { app } from "./cloudflare.ts";

export { Workspace } from "./workspace.ts";

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
