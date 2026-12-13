import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, sha256Hex } from "../types.ts";
import type { ProjectConfig } from "../types.ts";
import { atomicWrite, jsonText } from "./files.ts";
import { decode, encode } from "./records.ts";
import { PresetStore } from "./store.ts";
import type { StoreData } from "./store.ts";

type Export = ReturnType<typeof decode> & { hash: string };
const configHash = (config: ProjectConfig) => sha256Hex(canonicalJson(config));

/** The export holds the durable snapshot; config.json also accepts explicit configuration edits. */
export class SqliteGitStore extends PresetStore {
	readonly preset = "sqlite-git" as const;

	protected bootstrap(config: ProjectConfig): StoreData {
		return lstatSync(this.factory("export.jsonl"), { throwIfNoEntry: false }) ? this.readExport().data : super.bootstrap(config);
	}

	private reconcileConfig(source: Export, marker: ProjectConfig) {
		const markerHash = configHash(marker);
		const exportHash = configHash(source.data.config);
		// The baseline is in the tracked export, not in disposable SQLite. An
		// unchanged marker cannot mask an export-only edit. A changed marker
		// takes precedence: this is FlowManager's explicit config-edit path.
		const markerEdited = markerHash !== exportHash && markerHash !== source.configBaseSha256;
		return {
			data: markerEdited ? { ...source.data, config: marker } : source.data,
			markerEdited,
			dirty: markerHash !== exportHash || (source.configBaseSha256 !== undefined && source.configBaseSha256 !== exportHash),
		};
	}

	protected readForMutation(config: ProjectConfig): StoreData {
		// Validate against effective settings, but do not commit anything (even
		// a pending config edit) until the mutation has passed validation.
		return this.reconcileConfig(this.readExport(), config).data;
	}

	private readExport(): Export {
		const bytes = readFileSync(this.factory("export.jsonl"));
		const parsed = decode(bytes.toString("utf8"));
		this.checkConfig(parsed.data.config);
		return { ...parsed, hash: sha256Hex(bytes) };
	}

	private indexPaths() {
		return { path: this.factory("local.db"), sidecars: ["-wal", "-shm", "-journal"].map(suffix => this.factory(`local.db${suffix}`)) };
	}

	private indexMatches(source: Export): boolean {
		const { path, sidecars } = this.indexPaths();
		if (!lstatSync(path, { throwIfNoEntry: false }) || sidecars.some(file => lstatSync(file, { throwIfNoEntry: false }))) return false;
		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(path, { readOnly: true });
			if (db.prepare("SELECT value FROM meta WHERE key = 'export_sha256'").get()?.value !== source.hash) return false;
			if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") return false;
			const rows = db.prepare("SELECT kind, id, rev, json FROM records").all();
			if (rows.length !== source.rows.length) return false;
			// Even a well-formed index carrying a copied digest cannot override the export.
			const indexed = new Map(rows.map(row => [JSON.stringify([row.kind, row.id]), row]));
			return source.rows.every(({ kind, id, rev, value }) => {
				const row = indexed.get(JSON.stringify([kind, id]));
				return row?.rev === rev && row.json === canonicalJson(value);
			});
		} catch { return false; }
		finally { db?.close(); }
	}

	private rebuildIndex(source: Export): void {
		const { path, sidecars } = this.indexPaths();
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			const db = new DatabaseSync(temp);
			try {
				db.exec(`BEGIN;
					CREATE TABLE records(kind TEXT, id TEXT, rev INTEGER, json TEXT, PRIMARY KEY(kind, id));
					CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);`);
				const insert = db.prepare("INSERT INTO records(kind, id, rev, json) VALUES (?, ?, ?, ?)");
				for (const { kind, id, rev, value } of source.rows) insert.run(kind, id, rev, canonicalJson(value));
				db.prepare("INSERT INTO meta(key, value) VALUES ('export_sha256', ?)").run(source.hash);
				db.exec("COMMIT");
			} finally { db.close(); }
			for (const file of sidecars) rmSync(file, { force: true });
			renameSync(temp, path);
		} finally { rmSync(temp, { force: true }); }
	}

	private reconcileLocked(source: Export, config: ProjectConfig): StoreData {
		const { data, markerEdited, dirty } = this.reconcileConfig(source, config);
		if (dirty) {
			if (markerEdited && !Number.isSafeInteger(++data.clock)) throw new Error("Store clock exhausted");
			const projections = this.projections(data);
			this.persist(data);
			this.writeProjections(projections);
		} else if (!this.indexMatches(source)) this.rebuildIndex(source);
		return data;
	}

	protected readData(config: ProjectConfig, locked: boolean): StoreData {
		const source = this.readExport();
		if (locked) return this.reconcileLocked(source, config);
		const { data, dirty } = this.reconcileConfig(source, config);
		if (!dirty && this.indexMatches(source)) return data;
		// FlowManager may already hold the lease for its memory read. Return the
		// effective config either way; only a lease owner can publish the repair.
		const lease = this.leases.tryAcquire("store");
		if (!lease) return data;
		try { return this.reconcileLocked(this.readExport(), this.config()); }
		finally { lease.release(); }
	}

	protected persist(data: StoreData): void {
		const path = this.factory("export.jsonl");
		const base = configHash(data.config);
		const raw = encode(data, base);
		const source = { ...decode(raw), hash: sha256Hex(raw) };
		this.indexPaths(); // preflight confinement before committing the authoritative write
		const marker = this.isInitialized() ? this.config() : data.config;
		const markerHash = configHash(marker);
		if (markerHash !== base) {
			// Export-only update. Publish the data first but keep the old marker
			// recognized until the mirror is replaced. Either crash boundary is
			// then recoverable without mistaking the stale mirror for a new edit.
			atomicWrite(path, encode(data, markerHash));
			atomicWrite(this.factory("config.json"), jsonText(data.config));
		}
		atomicWrite(path, raw);
		this.rebuildIndex(source);
	}
}