import { canonicalJson } from "../types.ts";
import type { ProjectConfig } from "../types.ts";
import { initialData } from "./store.ts";
import type { StoreData } from "./store.ts";

type Collections = Pick<StoreData, "tickets" | "sprints" | "findings" | "decisions" | "checkpoints" | "approvedSpecs">;
type Kind = "config" | keyof Collections;
interface Row { kind: Kind; id: string; rev: number; value: unknown; configBaseSha256?: string }
const ids = { tickets: "key", sprints: "id", findings: "id", decisions: "id", checkpoints: "flowId" } as const;

export function encode(data: StoreData, configBaseSha256?: string): string {
	const rows: Row[] = [{ kind: "config", id: "project", rev: data.clock, value: data.config, configBaseSha256 }];
	for (const kind of Object.keys(ids) as Array<keyof typeof ids>) {
		for (const value of data[kind]) {
			const id = (value as unknown as Record<string, string>)[ids[kind]];
			rows.push({ kind, id, rev: "rev" in value ? value.rev : 0, value });
		}
	}
	for (const [id, value] of Object.entries(data.approvedSpecs)) rows.push({ kind: "approvedSpecs", id, rev: 0, value });
	const key = (row: Row) => `${row.kind}\0${row.id}`;
	return `${rows.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0).map(canonicalJson).join("\n")}\n`;
}

export function decode(raw: string): { data: StoreData; rows: Row[]; configBaseSha256?: string } {
	const seen = new Set<string>();
	const rows = raw.split("\n").flatMap((line, index): Row[] => {
		if (!line.trim()) return [];
		let row: Row;
		try { row = JSON.parse(line); }
		catch { throw new Error(`Invalid store JSONL at line ${index + 1}`); }
		const fail = () => { throw new Error(`Invalid store record at line ${index + 1}`); };
		if (!row || typeof row.id !== "string" || !row.id || !Number.isSafeInteger(row.rev) || row.rev < 0) return fail();
		const key = JSON.stringify([row.kind, row.id]);
		if (seen.has(key)) throw new Error(`Duplicate store record ${key}`);
		seen.add(key);
		if (row.kind === "approvedSpecs") {
			if (typeof row.value !== "string" || !/^[a-f0-9]{64}$/.test(row.value)) return fail();
		} else {
			if (!row.value || typeof row.value !== "object" || Array.isArray(row.value)) return fail();
			const value = row.value as Record<string, unknown>;
			if (row.kind === "config") {
				if (row.id !== "project" || (row.configBaseSha256 !== undefined &&
					(typeof row.configBaseSha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.configBaseSha256)))) return fail();
			} else {
				if (!Object.hasOwn(ids, row.kind) || value[ids[row.kind]] !== row.id) return fail();
				if (row.kind === "tickets" && (row.rev !== value.rev || ![value.owns, value.blockedBy].every(items =>
					Array.isArray(items) && items.every(item => typeof item === "string")) ||
					typeof value.title !== "string" || typeof value.name !== "string")) return fail();
			}
		}
		return [row];
	});
	const config = rows.find(row => row.kind === "config");
	if (!config) throw new Error("Missing config record in store JSONL");
	const data = initialData(config.value as ProjectConfig);
	data.clock = config.rev;
	for (const { kind, id, value } of rows) {
		if (kind === "approvedSpecs") data.approvedSpecs[id] = value as string;
		else if (kind !== "config") (data[kind] as unknown[]).push(value);
	}
	return { data, rows, configBaseSha256: config.configBaseSha256 };
}