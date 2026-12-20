import fs from "node:fs";
import path from "node:path";

const manifestPath = process.env.PI_FACTORY_INPUT_MANIFEST;
if (!manifestPath) {
	process.stderr.write("missing PI_FACTORY_INPUT_MANIFEST\n");
	process.exit(2);
}
const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const stagedFiles = fs.existsSync(process.env.PI_FACTORY_INPUT_DIR)
	? fs.readdirSync(process.env.PI_FACTORY_INPUT_DIR).sort()
	: [];

const readJson = (port) => JSON.parse(fs.readFileSync(m.inputs[port].path, "utf8"));

const summarizeBranch = (branch, propPort, smokePort, verifyPort) => {
	const proposal = Object.prototype.hasOwnProperty.call(m.inputs, propPort) ? readJson(propPort) : null;
	const smoke = Object.prototype.hasOwnProperty.call(m.inputs, smokePort) ? readJson(smokePort) : null;
	const outcome = m.inputOutcomes?.[verifyPort];
	if (!outcome) {
		throw new Error(`missing inputOutcomes entry for ${verifyPort}`);
	}
	if (outcome.state === "skipped") {
		if (Object.prototype.hasOwnProperty.call(m.inputs, verifyPort)) {
			throw new Error(`skipped port ${verifyPort} must not be staged in m.inputs`);
		}
		if (stagedFiles.some((f) => f === verifyPort || f.startsWith(`${verifyPort}.`))) {
			throw new Error(`skipped port ${verifyPort} must not appear in stagedFiles`);
		}
		return {
			branch,
			proposal: proposal?.summary ?? null,
			smokeStatus: smoke?.status ?? null,
			verifierState: "skipped",
			skipReason: outcome.reason,
			rejectingCode: outcome.verdict?.code ?? null,
			rejectingReason: outcome.verdict?.reason ?? null,
			score: null,
		};
	}
	const verify = readJson(verifyPort);
	return {
		branch,
		proposal: proposal?.summary ?? null,
		smokeStatus: smoke?.status ?? null,
		verifierState: "present",
		skipReason: null,
		rejectingCode: null,
		rejectingReason: null,
		score: verify.score,
	};
};

// Pure deterministic report: no PIDs, timestamps, flowIds, or temp paths.
const report = {
	branches: {
		a: summarizeBranch("a", "proposal_a", "smoke_a", "verify_a"),
		b: summarizeBranch("b", "proposal_b", "smoke_b", "verify_b"),
	},
};

fs.writeFileSync(path.join(m.outputDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ report: "out/report.json" }), "utf8");
