import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function safeId(id: string): string {
	if (typeof id !== "string" || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(id)) throw new Error(`Invalid path ID: ${id}`);
	return id;
}

/** Check each component before descending; do not follow repository symlinks. */
export function confined(root: string, relative: string, directory = false): string {
	const parts = relative.split("/");
	let path = root;
	for (const [i, part] of parts.entries()) {
		if (!part || part === "." || part === ".." || part.toLowerCase() === ".git" || /[\\:\0\r\n]/.test(part)) {
			throw new Error(`Invalid store path: ${relative}`);
		}
		path = join(path, part);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (stat && !(i < parts.length - 1 || directory ? stat.isDirectory() : stat.isFile())) throw new Error(`Unsafe store path: ${path}`);
	}
	return path;
}

export function readText(path: string): string | undefined {
	try { return readFileSync(path, "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export function readJson<T>(path: string): T | undefined {
	const text = readText(path);
	return text === undefined ? undefined : JSON.parse(text) as T;
}

export function atomicWrite(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, content, { flag: "wx" });
		renameSync(temp, path);
	} finally { rmSync(temp, { force: true }); }
}

export function jsonText(value: unknown): string { return `${JSON.stringify(value, null, 2)}\n`; }