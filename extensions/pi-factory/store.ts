/**
 * pi-factory — file-backed run store.
 *
 * Layout: <root>/<repoSlug>/<runId>/{packet.json, events.jsonl, state.json, logs…}
 * Root:   $PI_FACTORY_RUNS_DIR || ~/.pi/agent/factory-runs
 * Dirs are 0o700; files 0o600; state.json is written atomically (unique tmp + rename).
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FactoryState, RunPacket } from "./types.ts";

export function runsRoot(): string {
	return process.env.PI_FACTORY_RUNS_DIR || path.join(os.homedir(), ".pi/agent/factory-runs");
}

/** Stable, filesystem-safe slug for a repository path: `<basename>-<sha1(abs)[0..8]>`. */
export function repoSlug(cwd: string): string {
	const abs = path.resolve(cwd);
	const base = path.basename(abs).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 48) || "root";
	const hash = createHash("sha1").update(abs).digest("hex").slice(0, 8);
	return `${base}-${hash}`;
}

/** Sortable unique run id: `YYYYMMDD-HHMMSS-<6 hex>`. */
export function newRunId(now: Date = new Date()): string {
	const p = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
	return `${stamp}-${randomBytes(3).toString("hex")}`;
}

export function isValidRunId(runId: string): boolean {
	return /^[A-Za-z0-9._-]+$/.test(runId) && runId !== "." && runId !== ".." && runId.length <= 128;
}

export function writeFileAtomic(file: string, data: string, mode = 0o600): void {
	const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, data, { mode, flag: "wx" });
	try {
		fs.chmodSync(tmp, mode);
		fs.renameSync(tmp, file);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// best effort
		}
		throw err;
	}
}

export class RunStore {
	readonly dir: string;
	readonly runId: string;
	readonly slug: string;

	constructor(cwd: string, runId: string, root: string = runsRoot()) {
		if (!isValidRunId(runId)) throw new Error(`invalid runId: ${JSON.stringify(runId)}`);
		this.runId = runId;
		this.slug = repoSlug(cwd);
		this.dir = path.resolve(root, this.slug, runId);
		fs.mkdirSync(path.join(root, this.slug), { recursive: true, mode: 0o700 });
		fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		try {
			fs.chmodSync(this.dir, 0o700);
		} catch {
			// best effort
		}
	}

	/** Resolve a file inside the run dir; rejects absolute paths and `..` escapes. */
	path(name: string): string {
		const resolved = path.resolve(this.dir, name);
		if (!resolved.startsWith(`${this.dir}${path.sep}`)) throw new Error(`path escapes run dir: ${JSON.stringify(name)}`);
		return resolved;
	}

	writePacket(packet: RunPacket): void {
		writeFileAtomic(this.path("packet.json"), `${JSON.stringify(packet, null, 2)}\n`);
	}

	readPacket(): RunPacket | undefined {
		return readJson<RunPacket>(this.path("packet.json"));
	}

	appendEvent(type: string, data: Record<string, unknown> = {}): void {
		const line = `${JSON.stringify({ ts: new Date().toISOString(), type, ...data })}\n`;
		fs.appendFileSync(this.path("events.jsonl"), line, { mode: 0o600 });
	}

	readEvents(): Array<Record<string, unknown>> {
		let raw = "";
		try {
			raw = fs.readFileSync(this.path("events.jsonl"), "utf8");
		} catch {
			return [];
		}
		const out: Array<Record<string, unknown>> = [];
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try {
				out.push(JSON.parse(line) as Record<string, unknown>);
			} catch {
				// skip torn line
			}
		}
		return out;
	}

	writeState(state: FactoryState): void {
		writeFileAtomic(this.path("state.json"), `${JSON.stringify(state, null, 2)}\n`);
	}

	readState(): FactoryState | undefined {
		return readJson<FactoryState>(this.path("state.json"));
	}
}

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}
