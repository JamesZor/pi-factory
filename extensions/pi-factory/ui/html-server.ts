/**
 * pi-factory — Ephemeral `ShowMe` HTML Comparator for Model Council runs (Slice 2, Pillar 2).
 *
 * Security invariants:
 *  - Zero external npm dependencies (`node:http` only); binds to `127.0.0.1` by default.
 *  - Every dynamic string (task, model IDs, proposal bodies, critiques, agreements, traps, clashes)
 *    is sanitised (`sanitizeText` / `sanitizeLine`) AND HTML-escaped (`& < > " '`) so untrusted
 *    model/repo text can never inject script or markup.
 *  - Strict response headers: `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`,
 *    `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
 *  - Only `GET` / `HEAD` on `/` and `/healthz` are served (`405` on other methods, `404` on other paths).
 *  - Auto-close TTL timer calls `.unref()` so Node's event loop / test runner never hangs; `close()`
 *    is idempotent and tears down keep-alive sockets immediately.
 */

import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { sanitizeLine, sanitizeText } from "../sanitize.ts";
import type { CouncilSynthesis } from "../types.ts";

export interface ShowMeProposalView {
	label: string;
	seatId: string;
	seatLabel: string;
	model: string;
	family: string;
	text: string;
	bordaScore: number;
	firstPlaceVotes: number;
	rank: number;
	critiques: Array<{ reviewerLabel: string; reviewerModel: string; critique: string }>;
}

export interface ShowMePayload {
	runId: string;
	task: string;
	unanchored?: boolean;
	challenger?: boolean;
	synthesis: CouncilSynthesis;
	proposals: ShowMeProposalView[];
}

export interface ShowMeServerOptions {
	/** Default `"127.0.0.1"`. */
	host?: string;
	/** Explicit port (`0` picks an ephemeral OS port). */
	port?: number;
	/** Try this port first (e.g. `8765`), falling back to `0` on `EADDRINUSE`. */
	preferredPort?: number;
	/** Auto-close TTL in ms (default 15 minutes). */
	ttlMs?: number;
}

export interface ShowMeServer {
	readonly url: string;
	readonly host: string;
	readonly port: number;
	readonly token: string;
	close(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Reject DNS-rebinding requests whose HTTP `Host` header does not match the bound local authority. */
export function isAllowedShowMeHost(hostHeader: string | undefined, boundHost: string, boundPort: number): boolean {
	if (!hostHeader) return false;
	const h = hostHeader.trim().toLowerCase();
	const bracketHost = boundHost.includes(":") && !boundHost.startsWith("[") ? `[${boundHost.toLowerCase()}]` : boundHost.toLowerCase();
	const allowed = new Set<string>([`${bracketHost}:${boundPort}`]);
	if (LOOPBACK_HOSTS.has(boundHost.toLowerCase()) || LOOPBACK_HOSTS.has(bracketHost)) {
		allowed.add(`127.0.0.1:${boundPort}`);
		allowed.add(`localhost:${boundPort}`);
		allowed.add(`[::1]:${boundPort}`);
	}
	return allowed.has(h);
}

export function escapeHtml(raw: string | undefined): string {
	return sanitizeText(raw ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function escapeInline(raw: string | undefined): string {
	return escapeHtml(sanitizeLine(raw ?? ""));
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
	"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Cache-Control": "no-store",
};

export function renderShowMeHtml(data: ShowMePayload): string {
	const syn = data.synthesis;
	const hasClashes = syn.clashes.length > 0;
	const badgeClass = hasClashes ? "warn" : "ok";
	const badgeText = hasClashes ? `NEEDS YOU · ${syn.clashes.length} clash(es)` : "CONSENSUS VERIFIED";
	const flags = [data.unanchored ? "Unanchored Pass" : "Context-Anchored", data.challenger ? "+ Minimalist Challenger" : ""].filter(Boolean).join(" · ");

	const rankRows = syn.rankings
		.map(
			(r) =>
				`<tr><td>#${r.rank}</td><td><strong>Proposal ${escapeInline(r.label)}</strong></td><td>${escapeInline(r.seatLabel)}</td><td><code>${escapeInline(r.model)}</code> (${escapeInline(r.family)})</td><td><strong>${r.bordaScore}</strong></td><td>${r.firstPlaceVotes}</td></tr>`,
		)
		.join("\n");

	const clashesHtml = syn.clashes.length
		? syn.clashes
				.map(
					(c) =>
						`<div class="card clash"><h3>⚡ ${escapeInline(c.topic)}</h3><ul>${c.positions.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>${c.recommended ? `<p class="lean">Lean: ${escapeHtml(c.recommended)}</p>` : ""}<p class="meta">Reported by: ${escapeInline(c.reportedBy.join(", "))}</p></div>`,
				)
				.join("\n")
		: `<p class="muted">No irreducible architectural clashes reported.</p>`;

	const agreementsHtml = syn.agreements.length
		? `<ul>${syn.agreements.map((a) => `<li>${escapeHtml(a)}</li>`).join("")}</ul>`
		: `<p class="muted">No explicit shared rulings recorded.</p>`;

	const trapsHtml = syn.traps.length
		? `<ul>${syn.traps.map((t) => `<li>${escapeHtml(t.text)} <span class="meta">(${escapeInline(t.reportedBy.join(", "))})</span></li>`).join("")}</ul>`
		: `<p class="muted">No traps flagged.</p>`;

	const proposalsHtml = data.proposals
		.map(
			(p) => `<section class="card proposal">
<header>
  <h3>Proposal ${escapeInline(p.label)} — #${p.rank} (${p.bordaScore} pts, ${p.firstPlaceVotes} first-place)</h3>
  <span class="meta">${escapeInline(p.seatLabel)} · <code>${escapeInline(p.model)}</code> (${escapeInline(p.family)})</span>
</header>
<pre>${escapeHtml(p.text)}</pre>
<div class="critiques">
  <h4>Blind Peer Critiques</h4>
  ${p.critiques.map((c) => `<div class="crit"><strong>${escapeInline(c.reviewerLabel)}</strong> (<code>${escapeInline(c.reviewerModel)}</code>): ${escapeHtml(c.critique)}</div>`).join("\n")}
</div>
</section>`,
		)
		.join("\n");

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>pi-factory Council · ${escapeInline(data.runId)}</title>
<style>
  :root { color-scheme: dark; --bg: #0d1117; --panel: #161b22; --border: #30363d; --fg: #e6edf3; --muted: #8b949e; --accent: #79c0ff; --ok: #3fb950; --warn: #d29922; }
  body { margin: 0; padding: 24px; background: var(--bg); color: var(--fg); font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  header.top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 14px; margin-bottom: 20px; }
  .badge { padding: 4px 10px; border-radius: 999px; font-weight: 600; font-size: 12px; }
  .badge.ok { background: rgba(63,185,80,.16); color: var(--ok); border: 1px solid var(--ok); }
  .badge.warn { background: rgba(210,153,34,.16); color: var(--warn); border: 1px solid var(--warn); }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 16px; margin-bottom: 16px; }
  .card.clash { border-color: var(--warn); }
  h1, h2, h3, h4 { margin: 0 0 10px; }
  h1 { font-size: 18px; }
  h2 { font-size: 15px; color: var(--accent); margin-top: 20px; }
  pre { white-space: pre-wrap; word-break: break-word; background: #090c10; border: 1px solid var(--border); border-radius: 6px; padding: 12px; font: 12.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--accent); }
  .meta, .muted { color: var(--muted); font-size: 12.5px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
  .crit { padding: 8px 0; border-top: 1px solid var(--border); font-size: 13px; }
  .lean { color: var(--accent); font-size: 13px; }
</style>
</head>
<body>
<header class="top">
  <div>
    <h1>Π pi-factory · Model Council Comparator</h1>
    <div class="meta">Run <code>${escapeInline(data.runId)}</code> · ${escapeInline(flags)}</div>
  </div>
  <span class="badge ${badgeClass}">${escapeInline(badgeText)}</span>
</header>
<div class="card">
  <h3>Question (Verbatim)</h3>
  <pre>${escapeHtml(data.task)}</pre>
</div>
<div class="card">
  <h3>Blind Anonymized Borda Ranking</h3>
  <table>
    <thead><tr><th>Rank</th><th>Label</th><th>Seat</th><th>Model</th><th>Borda</th><th>1st-Place</th></tr></thead>
    <tbody>${rankRows}</tbody>
  </table>
</div>
<h2>Open Architectural Clashes (Preserved for Human Ruling)</h2>
${clashesHtml}
<div class="grid">
  <div class="card"><h3>Consensus &amp; Shared Rulings</h3>${agreementsHtml}</div>
  <div class="card"><h3>Traps Caught</h3>${trapsHtml}</div>
</div>
<h2>De-Anonymized Proposals &amp; Blind Critiques</h2>
<div class="grid">${proposalsHtml}</div>
</body>
</html>
`;
}

function listenOnce(server: http.Server, host: string, port: number): Promise<number> {
	return new Promise((resolve, reject) => {
		const onErr = (err: NodeJS.ErrnoException) => {
			server.off("listening", onListen);
			reject(err);
		};
		const onListen = () => {
			server.off("error", onErr);
			const addr = server.address() as AddressInfo | null;
			resolve(addr ? addr.port : port);
		};
		server.once("error", onErr);
		server.once("listening", onListen);
		server.listen(port, host);
	});
}

export async function startShowMeServer(payload: ShowMePayload, opts: ShowMeServerOptions = {}): Promise<ShowMeServer> {
	const host = opts.host ?? "127.0.0.1";
	const ttlMs = opts.ttlMs ?? 15 * 60_000;
	const token = randomBytes(16).toString("hex");
	const htmlBuf = Buffer.from(renderShowMeHtml(payload), "utf8");
	const healthBuf = Buffer.from(JSON.stringify({ ok: true, runId: sanitizeLine(payload.runId) }), "utf8");
	let boundPort = 0;

	const server = http.createServer((req, res) => {
		for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
		if (!isAllowedShowMeHost(req.headers.host, host, boundPort)) {
			res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Forbidden: invalid Host header\n");
			return;
		}
		const method = req.method ?? "GET";
		if (method !== "GET" && method !== "HEAD") {
			res.setHeader("Allow", "GET, HEAD");
			res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Method Not Allowed\n");
			return;
		}
		const pathname = (req.url ?? "/").split("?")[0];
		if (pathname === `/${token}` || pathname === `/${token}/`) {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": String(htmlBuf.byteLength) });
			res.end(method === "HEAD" ? undefined : htmlBuf);
			return;
		}
		if (pathname === `/${token}/healthz`) {
			res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(healthBuf.byteLength) });
			res.end(method === "HEAD" ? undefined : healthBuf);
			return;
		}
		res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
		res.end("Not Found\n");
	});

	if (opts.port !== undefined) {
		boundPort = await listenOnce(server, host, opts.port);
	} else if (opts.preferredPort !== undefined) {
		try {
			boundPort = await listenOnce(server, host, opts.preferredPort);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
			boundPort = await listenOnce(server, host, 0);
		}
	} else {
		boundPort = await listenOnce(server, host, 0);
	}

	let closed = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const close = (): Promise<void> => {
		if (closed) return Promise.resolve();
		closed = true;
		if (timer) clearTimeout(timer);
		return new Promise((resolve) => {
			try {
				(server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
			} catch {
				// ignore
			}
			server.close(() => resolve());
		});
	};
	if (ttlMs > 0) {
		timer = setTimeout(() => {
			void close();
		}, ttlMs);
		timer.unref();
	}

	const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
	return { url: `http://${urlHost}:${boundPort}/${token}`, host, port: boundPort, token, close };
}
