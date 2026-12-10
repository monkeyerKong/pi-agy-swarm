import * as crypto from "node:crypto";
import * as http from "node:http";

export type BridgeRouteHandler = (
	body: Record<string, unknown>,
	req: http.IncomingMessage,
) => Promise<{ status?: number; data: unknown }>;

/**
 * Localhost-only authenticated HTTP IPC server shared between:
 * 1) Worker RPC subprocesses (via extensions/worker-bridge.ts)
 * 2) Python run_workflow scripts (via src/workflow/runtime.py)
 * Also works across SSH remote workers when reverse-forwarded with `ssh -R`.
 */
export class BridgeServer {
	private server: http.Server | null = null;
	private routes = new Map<string, BridgeRouteHandler>();
	readonly token: string;
	private _port = 0;

	constructor() {
		this.token = crypto.randomBytes(24).toString("hex");
	}

	get port(): number {
		return this._port;
	}

	get url(): string {
		return `http://127.0.0.1:${this._port}`;
	}

	register(pathname: string, handler: BridgeRouteHandler): void {
		this.routes.set(pathname, handler);
	}

	async start(): Promise<number> {
		if (this.server) return this._port;

		this.server = http.createServer(async (req, res) => {
			const auth = req.headers.authorization;
			if (auth !== `Bearer ${this.token}`) {
				res.writeHead(401, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
				return;
			}

			const urlObj = new URL(req.url || "/", "http://127.0.0.1");
			const handler = this.routes.get(urlObj.pathname);
			if (!handler) {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: false, error: `Unknown bridge endpoint: ${urlObj.pathname}` }));
				return;
			}

			try {
				const chunks: Buffer[] = [];
				for await (const chunk of req) {
					chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
				}
				const raw = Buffer.concat(chunks).toString("utf8").trim();
				const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
				const result = await handler(body, req);
				res.writeHead(result.status ?? 200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true, data: result.data }));
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: false, error: msg }));
			}
		});

		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(0, "127.0.0.1", () => {
				const addr = this.server!.address();
				if (addr && typeof addr === "object") {
					this._port = addr.port;
				}
				resolve();
			});
		});

		return this._port;
	}

	async stop(): Promise<void> {
		if (!this.server) return;
		const srv = this.server;
		this.server = null;
		await new Promise<void>((resolve) => {
			srv.close(() => resolve());
		});
	}
}
