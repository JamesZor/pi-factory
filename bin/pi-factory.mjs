#!/usr/bin/env node

import fs from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

// Install EPIPE guard before loading any TypeScript modules so a closed downstream pipe
// never aborts an in-flight build or prints an unhandled error.
for (const stream of [process.stdout, process.stderr]) {
	stream.on("error", (err) => {
		if (err && err.code === "EPIPE") return;
		if (stream.listenerCount("error") <= 1) throw err;
	});
}

// Node >=22.6 rejects native TypeScript stripping for modules located beneath `node_modules/`
// (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). Register a zero-dependency hook scoped
// strictly to this package's own `.ts` files under `node_modules/` so both source checkouts
// and npm-installed (`node_modules/pi-factory`) layouts execute cleanly.
const pkgRootUrl = new URL("../", import.meta.url).href;
registerHooks({
	load(url, context, nextLoad) {
		if (url.startsWith(pkgRootUrl) && url.includes("/node_modules/") && url.endsWith(".ts")) {
			const raw = fs.readFileSync(fileURLToPath(url), "utf8");
			const stripped = stripTypeScriptTypes(raw, { mode: "strip", sourceUrl: url });
			return { format: "module", shortCircuit: true, source: stripped };
		}
		return nextLoad(url, context);
	},
});

try {
	const mainUrl = new URL("../extensions/pi-factory/cli/main.ts", import.meta.url);
	const { runCli } = await import(mainUrl.href);
	const exitCode = await runCli(process.argv.slice(2));
	process.exitCode = exitCode;
} catch (err) {
	const message = err instanceof Error ? err.stack ?? err.message : String(err);
	process.stderr.write(`pi-factory fatal error: ${message}\n`);
	process.exitCode = 1;
}
