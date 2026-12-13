import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { renderDecisionsMarkdown, renderFindingsMarkdown, renderStateMarkdown } from "../memory/render.ts";
import { sha256Hex } from "../types.ts";
import type { ProjectConfig, TicketRecord, UpsertTicketInput } from "../types.ts";
import { atomicWrite, readText } from "./files.ts";
import { decode, encode } from "./records.ts";
import { initialData, PresetStore, snapshot } from "./store.ts";
import type { StoreData } from "./store.ts";
import { parseMarkdown, writeMarkdown } from "./tracker-markdown.ts";

type Native = ReturnType<typeof parseMarkdown> & { path: string; raw: string; parentKey?: string; name: string };
type Fingerprint = { nativeSha256: string; nativeBriefSha256: string };
const epicKey = /^E\d+$/;
const ticketFile = /^(\d+)-(.+)\.md$/;
const numberId = (num: string) => num.replace(/^0+(?=\d)/, "");
const padded = (num: string) => numberId(num).padStart(2, "0");
const list = (value?: string, separator = /\s*,\s*/) => !value || /^none$/i.test(value) ? [] : value.split(separator).filter(Boolean);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function generatedView(raw: string | undefined, rendered: string): string {
	const start = "<!-- pi-factory:generated:start -->";
	const end = "<!-- pi-factory:generated:end -->";
	const block = `${start}\n${rendered}${end}`;
	if (raw === undefined) return `${block}\n`;
	const from = raw.indexOf(start);
	const to = raw.indexOf(end, from + start.length);
	if (from !== -1 && to !== -1) return raw.slice(0, from) + block + raw.slice(to + end.length);
	if (from !== -1 || to !== -1) throw new Error("Unpaired pi-factory memory view markers");
	return `${raw}${raw ? "\n\n" : ""}${block}\n`;
}

/** Explicit, optional check. The installed CLI expects --root to contain work/. */
export function validateWithTrackercheckBin(trackerRoot: string): void {
	const binary = join(homedir(), ".local", "bin", "trackercheck");
	const root = basename(trackerRoot) === "work" ? dirname(trackerRoot) : trackerRoot;
	const output = spawnSync(binary, ["check", "--root", root], { encoding: "utf8", timeout: 10_000 });
	if (output.error && (output.error as NodeJS.ErrnoException).code === "ENOENT") return;
	if (output.status !== 0 || output.error) throw new Error(`trackercheck failed: ${output.error ?? (output.stdout + output.stderr).trim()}`);
}

/** Native Markdown owns visible ticket fields. The ledger retains fields which Markdown cannot express. */
export class TrackercheckStore extends PresetStore {
	readonly preset = "trackercheck" as const;

	private trackerRoot(config: ProjectConfig): string {
		const root = config.trackerRoot ?? "work";
		if (typeof root !== "string" || root.split("/")[0].toLowerCase() === ".factory") throw new Error("Invalid tracker root");
		this.file(root, true);
		return root;
	}

	private names(dir: string): string[] {
		const path = this.file(dir, true);
		return lstatSync(path, { throwIfNoEntry: false }) ? readdirSync(path).sort() : [];
	}

	private nativeFiles(config: ProjectConfig): Native[] {
		const root = this.trackerRoot(config);
		const files: Native[] = [];
		const load = (path: string, epic: boolean) => {
			const raw = readText(this.file(path));
			if (raw === undefined) return;
			try { return { ...parseMarkdown(raw, epic), raw, path }; }
			catch (error) { throw new Error(`${path}: ${(error as Error).message}`); }
		};
		for (const folder of this.names(root)) {
			const dir = `${root}/${folder}`;
			let parentKey: string | undefined;
			if (folder !== "backlog") {
				const name = /^(E\d+)-(.+)$/.exec(folder);
				if (!name) continue;
				const record = load(`${dir}/epic.md`, true);
				if (!record) continue;
				if (record.number !== name[1]) throw new Error(`Epic heading does not match tracker path: ${record.path}`);
				parentKey = record.number;
				files.push({ ...record, name: name[2] });
			}
			const used = new Set<string>();
			for (const name of this.names(`${dir}/tickets`)) {
				const match = ticketFile.exec(name);
				if (!match) continue;
				const record = load(`${dir}/tickets/${name}`, false);
				if (!record) continue;
				const number = numberId(record.number);
				if (number !== numberId(match[1]) || used.has(number)) throw new Error(`Duplicate or mismatched native ticket number: ${record.path}`);
				used.add(number);
				files.push({ ...record, name: match[2], parentKey });
			}
		}
		return files;
	}

	protected bootstrap(config: ProjectConfig): StoreData { return this.readData(config); }

	protected readData(config: ProjectConfig): StoreData {
		const raw = readText(this.factory("ledger.jsonl"));
		const data = raw === undefined ? initialData(config) : decode(raw).data;
		data.config = config;
		const ledger = new Map(data.tickets.map(ticket => [ticket.briefPath, ticket as TicketRecord & Partial<Fingerprint>]));
		const files = this.nativeFiles(config);
		const identities = new Map<Native, string>();
		const keys = new Set<string>();
		const byNumber = new Map<string, string>();
		for (const file of files) {
			const epic = file.path.endsWith("/epic.md");
			const key = epic ? file.number : ledger.get(file.path)?.key ?? `${file.parentKey ?? "T"}-${padded(file.number)}`;
			if (keys.has(key)) throw new Error(`Duplicate tracker ticket key: ${key}`);
			keys.add(key);
			identities.set(file, key);
			if (!epic) byNumber.set(`${file.parentKey ?? ""}/${numberId(file.number)}`, key);
		}
		data.tickets = files.map(file => {
			const entry = ledger.get(file.path);
			const { nativeSha256, nativeBriefSha256, description: oldDescription, ...prev } = entry ?? {} as Partial<TicketRecord & Fingerprint>;
			const hash = sha256Hex(file.raw);
			const briefHash = sha256Hex(file.brief);
			const epic = file.path.endsWith("/epic.md");
			const date = lstatSync(this.file(file.path)).mtime.toISOString();
			const key = identities.get(file)!;
			const parentKey = prev.parentKey ?? file.parentKey;
			const blockedBy = list(file.fields.get("blocked by"), /\s*,\s*|\s+(?=E?\d)/).map(ref => /^\d+$/.test(ref) && !epic
				? byNumber.get(`${file.parentKey ?? ""}/${numberId(ref)}`) ?? `${file.parentKey ?? "T"}-${padded(ref)}` : ref);
			const description = nativeBriefSha256 === briefHash ? oldDescription : file.brief || undefined;
			return { ...prev, key, name: prev.name ?? file.name, title: file.title, kind: epic ? "epic" : prev.kind ?? "feature",
				status: file.status, blockedBy, owns: list(file.fields.get("owns")), briefPath: file.path,
				...(parentKey !== undefined ? { parentKey } : {}), ...(description !== undefined ? { description } : {}),
				// Detect native edits, even if the file's timestamp is unchanged by a checkout.
				rev: nativeSha256 === hash && prev.rev !== undefined ? prev.rev : parseInt(hash.slice(0, 12), 16),
				createdAt: prev.createdAt ?? date, updatedAt: nativeSha256 === hash ? prev.updatedAt ?? date : date };
		});
		return data;
	}

	protected ticketPath(input: UpsertTicketInput, prior: TicketRecord | undefined, data: StoreData): string {
		const root = this.trackerRoot(data.config);
		const parentKey = Object.hasOwn(input, "parentKey") ? input.parentKey : prior?.parentKey;
		let path: string;
		if (prior && (prior.kind === "epic") !== (input.kind === "epic")) throw new Error("Cannot change between epic and native ticket");
		if (input.kind === "epic") {
			if (!epicKey.test(input.key) || parentKey !== undefined) throw new Error("Native epics require an E<number> key and no parent");
			path = prior?.briefPath ?? `${root}/${input.key}-${input.name}/epic.md`;
		} else {
			let parent = data.tickets.find(t => t.key === parentKey);
			const seen = new Set([input.key]);
			while (parent && parent.kind !== "epic" && !seen.has(parent.key)) {
				seen.add(parent.key);
				const ancestor = parent.parentKey;
				parent = data.tickets.find(t => t.key === ancestor);
			}
			const dir = `${parent?.kind === "epic" ? dirname(parent.briefPath!) : `${root}/backlog`}/tickets`;
			if (prior?.briefPath && dirname(prior.briefPath) === dir) path = prior.briefPath;
			else {
				if (prior?.briefPath && data.tickets.some(t => t.parentKey === prior.key)) throw new Error("Cannot move a native container across tracker directories");
				const used = new Set(this.names(dir).flatMap(name => {
					const num = ticketFile.exec(name)?.[1];
					return num ? [numberId(num)] : [];
				}));
				const preferred = /(?:^|-)(\d+)$/.exec(input.key)?.[1];
				let next = 1;
				while (used.has(String(next))) next++;
				const number = preferred && !used.has(numberId(preferred)) ? padded(preferred) : padded(String(next));
				path = `${dir}/${number}-${input.name}.md`;
			}
		}
		if (input.briefPath !== undefined && input.briefPath !== path) throw new Error(`Expected native brief path ${path}`);
		this.file(path);
		return path;
	}

	private blockers(ticket: TicketRecord, byKey: Map<string, TicketRecord>, installed: boolean): string {
		const refs = ticket.blockedBy.map(key => {
			const blocker = byKey.get(key);
			if (ticket.kind === "epic") {
				if (blocker?.kind !== "epic") throw new Error("Native epics must be blocked by other epics");
				return key;
			}
			if (blocker?.briefPath && dirname(blocker.briefPath) === dirname(ticket.briefPath!)) return ticketFile.exec(basename(blocker.briefPath))![1];
			if (installed) throw new Error("Installed trackercheck tickets can only name blockers in the same epic");
			return key;
		});
		return refs.join(", ") || "none";
	}

	protected persist(data: StoreData, before?: StoreData, change?: { ticket?: string; brief?: boolean }): void {
		const root = this.trackerRoot(data.config);
		const path = this.factory("ledger.jsonl");
		const prior = new Map(before?.tickets.map(ticket => [ticket.key, ticket]));
		const byKey = new Map(data.tickets.map(ticket => [ticket.key, ticket]));
		const writes: [string, string][] = [];
		const removals: string[] = [];
		const native = new Map(this.nativeFiles(data.config).map(file => [file.path, file]));
		const installedDirs = new Set([...native.values()].filter(file => file.installed).map(file => dirname(file.path)));
		const tickets = data.tickets.map(ticket => {
			const old = prior.get(ticket.key);
			const briefPath = ticket.briefPath!;
			const dest = this.file(briefPath);
			const source = old && native.get(old.briefPath!);
			const existing = readText(dest);
			if (existing !== undefined && old?.briefPath !== briefPath) throw new Error(`Native ticket path already exists: ${briefPath}`);
			const installed = source?.installed ?? installedDirs.has(dirname(briefPath));
			const moved = old !== undefined && old.briefPath !== briefPath;
			const blockersChanged = !same(ticket.blockedBy, old?.blockedBy) || moved || ticket.blockedBy.some(key => byKey.get(key)?.briefPath !== prior.get(key)?.briefPath);
			const needsWrite = !source || change?.ticket === ticket.key || blockersChanged;
			const raw = needsWrite ? writeMarkdown({ ticket, prior: old, raw: source?.raw,
				number: ticket.kind === "epic" ? ticket.key : moved || !source ? ticketFile.exec(basename(briefPath))![1] : source.number,
				installed, brief: change?.ticket === ticket.key && change.brief === true,
				blockers: blockersChanged ? this.blockers(ticket, byKey, installed) : undefined,
				branch: data.config.defaultTargetBranch ?? "local" }) : source.raw;
			if (raw !== existing) writes.push([dest, raw]);
			if (moved) removals.push(this.file(old.briefPath!));
			return { ...ticket, nativeSha256: sha256Hex(raw), nativeBriefSha256: sha256Hex(parseMarkdown(raw, ticket.kind === "epic").brief) };
		});
		const ledger = encode({ ...data, tickets });
		mkdirSync(this.file(root, true), { recursive: true });
		for (const [file, raw] of writes) atomicWrite(file, raw);
		atomicWrite(path, ledger);
		for (const file of removals) rmSync(file);
	}

	protected memoryWrites(data: StoreData): [string, string][] {
		const root = this.trackerRoot(data.config);
		const decisions = this.file(`${root}/decisions.md`);
		const findings = this.file(`${root}/findings.md`);
		const writes: [string, string][] = [
			[decisions, generatedView(readText(decisions), renderDecisionsMarkdown(data.decisions))],
			[findings, generatedView(readText(findings), renderFindingsMarkdown(data.findings))],
		];
		// Rollups are projections: do not overwrite the native epic's authored
		// design/building status merely because a child changes status.
		const view = snapshot(data);
		const byKey = new Map(view.tickets.map(ticket => [ticket.key, ticket]));
		for (const epic of view.tickets.filter(ticket => ticket.kind === "epic")) {
			const path = this.file(`${dirname(epic.briefPath!)}/STATE.md`);
			const belongs = (ticket: TicketRecord): boolean => {
				const seen = new Set<string>();
				for (let current: TicketRecord | undefined = ticket; current && !seen.has(current.key); current = byKey.get(current.parentKey ?? "")) {
					if (current.key === epic.key) return true;
					seen.add(current.key);
				}
				return false;
			};
			writes.push([path, generatedView(readText(path), renderStateMarkdown({ ...view, tickets: view.tickets.filter(belongs) }, data.checkpoints))]);
		}
		return writes;
	}
}