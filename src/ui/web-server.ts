import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import type { SwarmManager } from "../core/manager.ts";
import type { SwarmEvent } from "../types.ts";

export interface WebDashboardOptions {
	port?: number;
	remoteControl?: boolean;
	remoteControlToken?: string;
}

/**
 * Local HTTP + SSE Web Dashboard for Pi AGY Swarm:
 * - Graph Tab: Interactive SVG Stage DAG + Worker Topology
 * - Raw Tab: Live Message Board + ability to post messages from browser
 * - Blackboard & Artifacts Tab
 * - Custom `view.html` Tab (serves `.pi-swarm/<id>/view.html` or `<rootCwd>/view.html`, matching agy's custom overview pane)
 * - Optional Remote Control API (`/api/control` with bearer token)
 */
export class SwarmWebServer {
	private manager: SwarmManager;
	private server: http.Server | null = null;
	private sseClients = new Set<http.ServerResponse>();
	private unsub: (() => void) | null = null;
	private _port = 0;
	private remoteControl: boolean;
	readonly controlToken: string;

	constructor(manager: SwarmManager, options?: WebDashboardOptions) {
		this.manager = manager;
		this._port = options?.port ?? 0;
		this.remoteControl = Boolean(options?.remoteControl);
		this.controlToken = options?.remoteControlToken || crypto.randomBytes(16).toString("hex");
	}

	get port(): number {
		return this._port;
	}

	get url(): string {
		const host = this.remoteControl ? "0.0.0.0" : "127.0.0.1";
		return `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${this._port}`;
	}

	async start(): Promise<string> {
		if (this.server) return this.url;

		this.server = http.createServer((req, res) => {
			void this.handleRequest(req, res);
		});

		const bindHost = this.remoteControl ? "0.0.0.0" : "127.0.0.1";
		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(this._port, bindHost, () => {
				const addr = this.server!.address();
				if (addr && typeof addr === "object") {
					this._port = addr.port;
				}
				resolve();
			});
		});

		this.unsub = this.manager.onEvent((ev) => this.broadcastSse(ev));
		return this.url;
	}

	async stop(): Promise<void> {
		this.unsub?.();
		this.unsub = null;
		for (const client of this.sseClients) {
			try {
				client.end();
			} catch {
				// ignore
			}
		}
		this.sseClients.clear();
		if (!this.server) return;
		const srv = this.server;
		this.server = null;
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}

	private broadcastSse(ev: SwarmEvent): void {
		const data = `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
		for (const res of this.sseClients) {
			try {
				res.write(data);
			} catch {
				this.sseClients.delete(res);
			}
		}
	}

	private async resolveCustomViewHtml(): Promise<string | null> {
		const snap = this.manager.getSnapshot();
		const candidates = [
			snap.viewHtmlPath,
			path.join(snap.swarmDir, "view.html"),
			path.join(snap.rootCwd, "view.html"),
		].filter((p): p is string => Boolean(p));

		for (const p of candidates) {
			try {
				return await fs.readFile(p, "utf8");
			} catch {
				// try next
			}
		}
		return null;
	}

	private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
		const raw = Buffer.concat(chunks).toString("utf8").trim();
		return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const urlObj = new URL(req.url || "/", `http://127.0.0.1:${this._port}`);
		const pathname = urlObj.pathname;

		try {
			if (pathname === "/" || pathname === "/index.html") {
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				res.end(DASHBOARD_HTML);
				return;
			}

			if (pathname === "/view.html") {
				const custom = await this.resolveCustomViewHtml();
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				res.end(custom ?? DEFAULT_VIEW_HTML_PLACEHOLDER);
				return;
			}

			if (pathname === "/api/events") {
				res.writeHead(200, {
					"Content-Type": "text/event-stream",
					"Cache-Control": "no-cache",
					Connection: "keep-alive",
				});
				res.write(`event: snapshot\ndata: ${JSON.stringify(this.manager.getSnapshot())}\n\n`);
				this.sseClients.add(res);
				req.on("close", () => {
					this.sseClients.delete(res);
				});
				return;
			}

			if (pathname === "/api/state") {
				const customView = (await this.resolveCustomViewHtml()) !== null;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ...this.manager.getSnapshot(), hasCustomViewHtml: customView }));
				return;
			}

			if (pathname === "/api/board" && req.method === "GET") {
				const channel = urlObj.searchParams.get("channel") || undefined;
				const limit = Number(urlObj.searchParams.get("limit") || "100");
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ messages: this.manager.board.list({ channel, limit }) }));
				return;
			}

			if (pathname === "/api/board" && req.method === "POST") {
				const body = await this.readJsonBody(req);
				const content = String(body.content || "").trim();
				if (!content) {
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: "content is required" }));
					return;
				}
				const msg = await this.manager.board.post({
					from: String(body.from || "user"),
					role: "user",
					channel: String(body.channel || "general"),
					content,
				});
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true, message: msg }));
				return;
			}

			if (pathname === "/api/blackboard") {
				const content = await this.manager.blackboard.read();
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						path: this.manager.blackboard.filePath,
						owner: this.manager.blackboard.currentOwner,
						version: this.manager.blackboard.currentVersion,
						content,
					}),
				);
				return;
			}

			if (pathname.startsWith("/api/artifacts/")) {
				const name = path.basename(decodeURIComponent(pathname.slice("/api/artifacts/".length)));
				const filePath = path.join(this.manager.artifactsDir, name.endsWith(".md") ? name : `${name}.md`);
				const content = await fs.readFile(filePath, "utf8");
				res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
				res.end(content);
				return;
			}

			// Authenticated Remote Control API (mirrors agy Remote Control)
			if (pathname === "/api/control" && req.method === "POST") {
				const auth = req.headers.authorization;
				if (this.remoteControl && auth !== `Bearer ${this.controlToken}`) {
					res.writeHead(401, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: "Invalid Remote Control bearer token" }));
					return;
				}
				const body = await this.readJsonBody(req);
				const action = String(body.action || "");
				if (action === "kill") {
					const msg = await this.manager.killWorker(String(body.name || ""));
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ ok: true, message: msg }));
					return;
				}
				if (action === "model") {
					const msg = await this.manager.switchModel({
						name: typeof body.name === "string" ? body.name : undefined,
						model: String(body.model || ""),
						reason: typeof body.reason === "string" ? body.reason : "remote control",
					});
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ ok: true, message: msg }));
					return;
				}
				if (action === "title") {
					this.manager.setTitle(String(body.title || ""));
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ ok: true }));
					return;
				}
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: `Unsupported control action: ${action}` }));
				return;
			}

			res.writeHead(404, { "Content-Type": "text/plain" });
			res.end("Not Found");
		} catch (err) {
			res.writeHead(500, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
		}
	}
}

const DEFAULT_VIEW_HTML_PLACEHOLDER = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
body{font-family:ui-sans-serif,system-ui,sans-serif;background:#0d1117;color:#c9d1d9;padding:24px;line-height:1.6}
code{background:#161b22;padding:2px 6px;border-radius:4px;color:#79c0ff}
</style></head>
<body>
<h2>No custom <code>view.html</code> yet</h2>
<p>Write a custom dashboard to <code>.pi-swarm/&lt;swarmId&gt;/view.html</code> (or workspace <code>view.html</code>). It can fetch <code>/api/state</code>, <code>/api/board</code>, <code>/api/blackboard</code>, and subscribe to <code>/api/events</code> SSE.</p>
</body></html>`;

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Pi AGY Swarm Dashboard</title>
<style>
  :root { --bg:#0d1117; --panel:#161b22; --border:#30363d; --fg:#e6edf3; --muted:#8b949e; --accent:#58a6ff; --ok:#3fb950; --warn:#d29922; --err:#f85149; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--fg); height:100vh; display:flex; flex-direction:column; }
  header { padding:12px 18px; border-bottom:1px solid var(--border); background:var(--panel); display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
  .title { font-weight:700; font-size:16px; color:var(--accent); }
  .meta { font-size:12px; color:var(--muted); display:flex; gap:12px; flex-wrap:wrap; }
  .tabs { display:flex; gap:6px; padding:8px 18px; border-bottom:1px solid var(--border); background:#0f141b; }
  .tab { background:transparent; color:var(--muted); border:1px solid transparent; padding:6px 12px; border-radius:6px; cursor:pointer; font-size:13px; }
  .tab.active { background:var(--panel); color:var(--accent); border-color:var(--border); font-weight:600; }
  main { flex:1; overflow:auto; padding:16px 18px; }
  .hidden { display:none !important; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(270px,1fr)); gap:12px; margin-top:12px; }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:12px; }
  .badge { display:inline-block; padding:2px 7px; border-radius:999px; font-size:11px; font-weight:600; }
  .b-working, .b-running { background:#3d2f00; color:var(--warn); }
  .b-waiting, .b-completed { background:#0f331c; color:var(--ok); }
  .b-stopped, .b-pending { background:#21262d; color:var(--muted); }
  .b-killed, .b-failed { background:#3d1212; color:var(--err); }
  svg { width:100%; min-height:240px; background:#0b0f14; border:1px solid var(--border); border-radius:8px; }
  .msg { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:10px 12px; margin-bottom:10px; }
  .msg-head { font-size:12px; color:var(--muted); margin-bottom:6px; display:flex; justify-content:space-between; }
  pre { margin:0; white-space:pre-wrap; word-break:break-word; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12.5px; line-height:1.5; }
  .composer { display:flex; gap:8px; margin-bottom:14px; }
  input, textarea { background:var(--panel); color:var(--fg); border:1px solid var(--border); border-radius:6px; padding:8px 10px; font-size:13px; }
  .composer input { flex:1; }
  button.primary { background:var(--accent); color:#0d1117; border:none; border-radius:6px; padding:8px 14px; font-weight:600; cursor:pointer; }
  button.danger { background:transparent; color:var(--err); border:1px solid var(--err); border-radius:5px; padding:3px 8px; font-size:11px; cursor:pointer; }
  iframe { width:100%; height:calc(100vh - 140px); border:1px solid var(--border); border-radius:8px; background:#0d1117; }
</style>
</head>
<body>
<header>
  <div>
    <span class="title" id="swarmTitle">🐝 Pi AGY Swarm</span>
    <span id="swarmMeta" class="meta"></span>
  </div>
  <div class="meta" id="liveBadge">● Connected</div>
</header>
<div class="tabs">
  <button class="tab active" data-tab="graph">Graph (DAG & Topology)</button>
  <button class="tab" data-tab="raw">Raw Board</button>
  <button class="tab" data-tab="blackboard">Blackboard & Artifacts</button>
  <button class="tab" data-tab="view">Custom view.html</button>
</div>
<main>
  <section id="tab-graph">
    <h3 style="margin-top:0">Stage DAG</h3>
    <svg id="dagSvg" viewBox="0 0 960 280"></svg>
    <h3>Workers</h3>
    <div id="workersGrid" class="grid"></div>
  </section>
  <section id="tab-raw" class="hidden">
    <form class="composer" id="postForm">
      <input id="postInput" placeholder="Post to shared board (use @worker or @all to wake members)..." />
      <button class="primary" type="submit">Post</button>
    </form>
    <div id="boardList"></div>
  </section>
  <section id="tab-blackboard" class="hidden">
    <div class="card" style="margin-bottom:14px">
      <div style="font-size:12px;color:var(--muted);margin-bottom:8px" id="bbMeta"></div>
      <pre id="bbContent"></pre>
    </div>
    <div id="artifactsList" class="grid"></div>
  </section>
  <section id="tab-view" class="hidden">
    <iframe id="viewFrame" src="/view.html"></iframe>
  </section>
</main>
<script>
let currentState = null;

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const name = btn.dataset.tab;
    document.querySelectorAll('main > section').forEach(sec => sec.classList.add('hidden'));
    document.getElementById('tab-' + name).classList.remove('hidden');
    if (name === 'view') document.getElementById('viewFrame').src = '/view.html?t=' + Date.now();
  });
});

document.getElementById('postForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('postInput');
  const content = input.value.trim();
  if (!content) return;
  input.value = '';
  await fetch('/api/board', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ content }) });
  await refreshBoard();
});

async function killWorker(name) {
  await fetch('/api/control', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ action:'kill', name }) });
  await refreshAll();
}

function renderDag(dag) {
  const svg = document.getElementById('dagSvg');
  if (!dag || !dag.stages) {
    svg.innerHTML = '<text x="24" y="42" fill="#8b949e" font-size="14">No active Stage DAG. Start one with /swarm dag or swarm_run_dag.</text>';
    return;
  }
  const stages = Object.values(dag.stages);
  // Compute topological depth
  const depth = {};
  function getDepth(id, seen = new Set()) {
    if (depth[id] !== undefined) return depth[id];
    if (seen.has(id)) return 0;
    seen.add(id);
    const st = dag.stages[id];
    if (!st || !st.dependsOn || st.dependsOn.length === 0) return (depth[id] = 0);
    return (depth[id] = 1 + Math.max(...st.dependsOn.map(d => getDepth(d, seen))));
  }
  stages.forEach(s => getDepth(s.id));
  const cols = {};
  stages.forEach(s => { const c = depth[s.id]; (cols[c] = cols[c] || []).push(s); });
  const pos = {};
  const maxCol = Math.max(0, ...Object.keys(cols).map(Number));
  const maxRows = Math.max(1, ...Object.values(cols).map(a => a.length));
  const W = Math.max(920, (maxCol + 1) * 210 + 40);
  const H = Math.max(240, maxRows * 95 + 60);
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);

  Object.entries(cols).forEach(([cStr, list]) => {
    const c = Number(cStr);
    list.forEach((st, r) => {
      pos[st.id] = { x: 30 + c * 210, y: 30 + r * 92 };
    });
  });

  let html = '<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#58a6ff"/></marker><marker id="arrLoop" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#d29922"/></marker></defs>';
  for (const e of (dag.edges || [])) {
    const a = pos[e.from], b = pos[e.to];
    if (!a || !b) continue;
    if (e.kind === 'loop_to') {
      const midY = Math.max(a.y, b.y) + 78;
      html += '<path d="M ' + (a.x + 85) + ' ' + (a.y + 56) + ' Q ' + ((a.x + b.x)/2 + 85) + ' ' + midY + ' ' + (b.x + 85) + ' ' + (b.y + 56) + '" fill="none" stroke="#d29922" stroke-width="1.8" stroke-dasharray="5,4" marker-end="url(#arrLoop)"/>';
    } else {
      html += '<line x1="' + (a.x + 170) + '" y1="' + (a.y + 28) + '" x2="' + b.x + '" y2="' + (b.y + 28) + '" stroke="#58a6ff" stroke-width="1.8" marker-end="url(#arr)"/>';
    }
  }
  const colorMap = { running:'#d29922', completed:'#3fb950', failed:'#f85149', pending:'#30363d', skipped:'#30363d' };
  for (const st of stages) {
    const p = pos[st.id];
    const stroke = colorMap[st.status] || '#30363d';
    const verdict = st.verdict ? ' [' + st.verdict + ']' : '';
    html += '<g transform="translate(' + p.x + ',' + p.y + ')">';
    html += '<rect width="170" height="56" rx="8" fill="#161b22" stroke="' + stroke + '" stroke-width="2"/>';
    html += '<text x="10" y="21" fill="#e6edf3" font-size="12" font-weight="600">' + st.id + ' (r' + st.iteration + ')</text>';
    html += '<text x="10" y="38" fill="#8b949e" font-size="11">' + st.role + ' · ' + st.status + verdict + '</text>';
    html += '</g>';
  }
  svg.innerHTML = html;
}

function renderState(s) {
  currentState = s;
  document.getElementById('swarmTitle').textContent = '🐝 ' + s.title + ' (' + s.swarmId + ')';
  document.getElementById('swarmMeta').textContent =
    'Type: ' + (s.taskType || '-') + ' · Tier: ' + (s.tier || 'small') +
    ' · Spawns: ' + s.totalSpawned + '/' + s.targetSpawns +
    ' · Blackboard owner: @' + s.blackboardOwner;

  renderDag(s.dag);

  const grid = document.getElementById('workersGrid');
  const workers = Object.values(s.workers || {});
  if (workers.length === 0) {
    grid.innerHTML = '<div class="card" style="color:var(--muted)">No workers spawned yet.</div>';
  } else {
    grid.innerHTML = workers.map(w => {
      const verdict = w.lastVerdict ? '<div style="margin-top:6px;color:var(--accent);font-size:12px">Verdict: \\boxed{' + w.lastVerdict + '}</div>' : '';
      const err = w.lastError ? '<div style="margin-top:6px;color:var(--err);font-size:12px">' + w.lastError + '</div>' : '';
      const killBtn = w.state !== 'killed' ? '<button class="danger" onclick="killWorker(\\'' + w.name + '\\')">Kill</button>' : '';
      return '<div class="card">' +
        '<div style="display:flex;justify-content:space-between;align-items:center">' +
          '<strong>@' + w.name + ' <span style="color:var(--muted);font-weight:400">(' + w.role + ')</span></strong>' +
          '<span class="badge b-' + w.state + '">' + w.state + '</span>' +
        '</div>' +
        '<div style="font-size:12px;color:var(--muted);margin-top:6px">owner: @' + w.owner + ' · model: ' + w.model + '</div>' +
        '<div style="font-size:12px;color:var(--muted)">ws: ' + w.workspaceMode + (w.branchName ? ' (' + w.branchName + ')' : '') + (w.remoteId ? ' · ssh:' + w.remoteId : '') + '</div>' +
        '<div style="font-size:12px;color:var(--muted)">turns: ' + (w.usage?.turns || 0) + ' · cost: $' + (w.usage?.cost || 0).toFixed(4) + '</div>' +
        verdict + err +
        '<div style="margin-top:8px;display:flex;justify-content:flex-end">' + killBtn + '</div>' +
      '</div>';
    }).join('');
  }

  const artEl = document.getElementById('artifactsList');
  const arts = s.dag?.artifacts || {};
  artEl.innerHTML = Object.entries(arts).map(([k, v]) =>
    '<div class="card"><strong>Artifact: ' + k + '</strong><pre style="margin-top:8px;max-height:220px;overflow:auto">' +
    String(v).replace(/</g, '&lt;').slice(0, 2000) + '</pre></div>'
  ).join('');
}

async function refreshBoard() {
  const resp = await fetch('/api/board?limit=120');
  const data = await resp.json();
  const list = document.getElementById('boardList');
  list.innerHTML = (data.messages || []).slice().reverse().map(m =>
    '<div class="msg"><div class="msg-head"><span><strong>#' + m.seq + ' @' + m.from + '</strong> (' + m.role + ') #' + m.channel + '</span><span>' + new Date(m.timestamp).toLocaleTimeString() + '</span></div><pre>' +
    String(m.content).replace(/</g, '&lt;') + '</pre></div>'
  ).join('') || '<div class="card" style="color:var(--muted)">Board is empty.</div>';
}

async function refreshBlackboard() {
  const resp = await fetch('/api/blackboard');
  const data = await resp.json();
  document.getElementById('bbMeta').textContent = data.path + ' · exclusive writer: @' + data.owner + ' · v' + data.version;
  document.getElementById('bbContent').textContent = data.content || '(empty)';
}

async function refreshAll() {
  const s = await (await fetch('/api/state')).json();
  renderState(s);
  await Promise.all([refreshBoard(), refreshBlackboard()]);
}

const es = new EventSource('/api/events');
es.addEventListener('snapshot', e => renderState(JSON.parse(e.data)));
['state_change','worker_added','worker_state','dag_update'].forEach(t => es.addEventListener(t, () => refreshAll()));
es.addEventListener('board_post', () => refreshBoard());
es.addEventListener('blackboard_updated', () => refreshBlackboard());
refreshAll();
</script>
</body>
</html>`;
