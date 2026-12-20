import fs from "node:fs";
import path from "node:path";

const manifestPath = process.env.PI_FACTORY_INPUT_MANIFEST;
if (!manifestPath) {
	process.stderr.write("missing PI_FACTORY_INPUT_MANIFEST\n");
	process.exit(2);
}
const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const cfg = JSON.parse(fs.readFileSync(m.inputs.mode.path, "utf8"));
const attemptDir = process.env.PI_FACTORY_ATTEMPT_DIR || path.dirname(m.outputDir);

if (cfg.kind === "traversal") {
	// Point output manifest at a REAL existing regular file outside attemptDir via '..'
	// traversal segments, so only the path-escape guard can reject it (never missing_output).
	const target = typeof cfg.target === "string" ? cfg.target : "";
	if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
		process.stderr.write(`traversal probe requires an existing regular target file: ${String(target)}\n`);
		process.exit(2);
	}
	const rel = path.relative(attemptDir, target).split(path.sep).join("/");
	if (!rel.startsWith("../")) {
		process.stderr.write(`traversal target must resolve outside attemptDir: ${rel}\n`);
		process.exit(2);
	}
	if (!fs.existsSync(path.resolve(attemptDir, rel))) {
		process.stderr.write(`resolved traversal target does not exist: ${rel}\n`);
		process.exit(2);
	}
	fs.writeFileSync(m.outputManifestPath, JSON.stringify({ artifact: rel }), "utf8");
} else if (cfg.kind === "symlink") {
	const target = typeof cfg.target === "string" ? cfg.target : "/etc/hosts";
	if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
		process.stderr.write(`symlink probe requires an existing regular target file: ${String(target)}\n`);
		process.exit(2);
	}
	const linkPath = path.join(m.outputDir, "link.txt");
	fs.symlinkSync(target, linkPath);
	fs.writeFileSync(m.outputManifestPath, JSON.stringify({ artifact: "out/link.txt" }), "utf8");
} else if (cfg.kind === "symlink_internal") {
	// Symlink to a valid regular file INSIDE outDir: only the symlink/O_NOFOLLOW guard rejects it.
	const realPath = path.join(m.outputDir, "real.txt");
	fs.writeFileSync(realPath, "ok\n", "utf8");
	const linkPath = path.join(m.outputDir, "link.txt");
	fs.symlinkSync("real.txt", linkPath);
	fs.writeFileSync(m.outputManifestPath, JSON.stringify({ artifact: "out/link.txt" }), "utf8");
} else if (cfg.kind === "oversized") {
	const size = typeof cfg.sizeBytes === "number" ? cfg.sizeBytes : 1024;
	fs.writeFileSync(path.join(m.outputDir, "big.txt"), "x".repeat(size), "utf8");
	fs.writeFileSync(m.outputManifestPath, JSON.stringify({ artifact: "out/big.txt" }), "utf8");
} else {
	fs.writeFileSync(path.join(m.outputDir, "ok.txt"), "ok\n", "utf8");
	fs.writeFileSync(m.outputManifestPath, JSON.stringify({ artifact: "out/ok.txt" }), "utf8");
}
