// The UI's CSP forbids eval, so keep zod from trying it. Load this before creating any schema
import { config } from "zod";

config({ jitless: true });
