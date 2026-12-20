import fs from "node:fs";
import path from "node:path";

const branch = process.argv[2];
if (branch !== "a" && branch !== "b") {
	process.stderr.write(`invalid smoke branch: ${String(branch)}\n`);
	process.exit(2);
}

const manifestPath = process.env.PI_FACTORY_INPUT_MANIFEST;
if (!manifestPath) {
	process.stderr.write("missing PI_FACTORY_INPUT_MANIFEST\n");
	process.exit(2);
}
const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const brief = JSON.parse(fs.readFileSync(m.inputs.brief.path, "utf8"));
const proposal = JSON.parse(fs.readFileSync(m.inputs.proposal.path, "utf8"));

if (typeof brief.eventsLog === "string" && brief.eventsLog.length > 0) {
	fs.appendFileSync(
		brief.eventsLog,
		`${JSON.stringify({
			stage: "smoke",
			branch,
			flowId: m.flowId,
			nodeKey: m.nodeKey,
			pid: process.pid,
		})}\n`,
		"utf8",
	);
}

const failSmoke = branch === "a" ? Boolean(brief.failSmokeA) : Boolean(brief.failSmokeB);
if (failSmoke) {
	process.stderr.write(`smoke ${branch} infrastructure failure\n`);
	process.exit(42);
}

const reject = branch === "a" ? Boolean(brief.rejectA) : Boolean(brief.rejectB);
const verdict = reject
	? {
			v: 1,
			status: "reject",
			code: `smoke_rejected_${branch}`,
			summary: `smoke ${branch} rejected`,
			reason: `threshold_${branch}`,
			details: { branch, proposal: proposal.summary },
	  }
	: {
			v: 1,
			status: "pass",
			summary: `smoke ${branch} passed`,
			details: { branch, proposal: proposal.summary },
	  };

fs.writeFileSync(path.join(m.outputDir, "verdict.json"), JSON.stringify(verdict), "utf8");
fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }), "utf8");

if (reject) {
	process.exit(10);
}
