import { Hono } from "hono";
import { closeDatabase } from "../infra/db";
import { removePortFile, writePortFile } from "../infra/port-file";
import type { Context } from "../usecases/context";
import { runMcpServer } from "./mcp/stdio";
import { sseRoutes } from "./sse/routers";
import { sseServer } from "./sse/stream";
import {
	localRequestGuard,
	localRequestGuardOptionsFromEnv,
} from "./system/middleware/local-request-guard";
import { registerHealthRoute } from "./system/routers/health";
import { startup } from "./system/routers/startup";
import { trpcServer } from "./trpc/adapter";
import { type AppRouter, appRouter } from "./trpc/routers";

export type { AppRouter } from "./trpc/routers";

export type ServerMode = "main" | "mcp";

type StartServerParams = { mode: "main"; ctx: Context } | { mode: "mcp" };

export async function startServer(params: StartServerParams) {
	if (params.mode === "mcp") {
		await runMcpServer();
		return;
	}

	const { ctx } = params;

	// System startup (recovery, seeds)
	await startup(ctx);

	// HTTP server
	const PORT = Number(process.env.PORT ?? 3000);
	// Default to loopback: AutoKanban has no auth and trusts the OS user boundary.
	// Binding 0.0.0.0 exposes the full API to any device on the LAN.
	// AUTO_KANBAN_HOST escape hatch is for WSL/container users who intentionally
	// forward from an outer host and accept the trust implications themselves.
	const HOST = process.env.AUTO_KANBAN_HOST ?? "127.0.0.1";
	const app = new Hono();

	// No CORS: the UI reaches /trpc and /sse through the Vite proxy (same
	// origin), and non-browser clients (MCP subprocess) don't need it.
	// Reject cross-origin / DNS-rebinding requests before any route runs.
	app.use("*", localRequestGuard(localRequestGuardOptionsFromEnv(PORT)));

	// tRPC protocol
	app.use(
		"/trpc/*",
		trpcServer<AppRouter>({
			router: appRouter,
			createContext: () => ({ ...ctx, now: new Date() }),
		}),
	);

	// System routes
	registerHealthRoute(app);

	// SSE protocol
	app.use("/sse/*", sseServer({ routes: sseRoutes, ctx }));

	// Port file + shutdown
	writePortFile(PORT);

	async function shutdown() {
		removePortFile();
		await closeDatabase();
		process.exit(0);
	}

	process.on("exit", removePortFile);
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);

	ctx.logger.info(`Server running on http://${HOST}:${PORT}`);

	return {
		hostname: HOST,
		port: PORT,
		fetch: app.fetch,
		idleTimeout: 120,
	};
}
