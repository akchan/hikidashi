import "./zod-config.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { LOCALE } from "./i18n.ts";
import "./style.css";

document.documentElement.lang = LOCALE;
const queryClient = new QueryClient({
	defaultOptions: {
		// A local server works without a network, so do not pause requests while the browser is offline
		queries: { staleTime: 30_000, retry: 1, networkMode: "always" },
		mutations: { networkMode: "always" },
	},
});
const root = document.getElementById("root");
if (root) {
	createRoot(root).render(
		<StrictMode>
			<QueryClientProvider client={queryClient}>
				<App />
			</QueryClientProvider>
		</StrictMode>,
	);
}
