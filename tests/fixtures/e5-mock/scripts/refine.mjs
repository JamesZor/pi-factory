import fs from "node:fs";
import path from "node:path";

const manifestPath = process.env.PI_FACTORY_INPUT_MANIFEST;
if (!manifestPath) {
	process.stderr.write("missing PI_FACTORY_INPUT_MANIFEST\n");
	process.exit(2);
}
const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const draft = JSON.parse(fs.readFileSync(m.inputs.draft.path, "utf8"));

const nextIter = (Number.isInteger(draft.iteration) ? draft.iteration : 0) + 1;
const stopAtIteration = Number.isInteger(draft.stopAtIteration) ? draft.stopAtIteration : 99;
const pass = nextIter >= stopAtIteration;

if (typeof draft.eventsLog === "string" && draft.eventsLog.length > 0) {
	fs.appendFileSync(
		draft.eventsLog,
		`${JSON.stringify({
			stage: "refine",
			flowId: m.flowId,
			nodeKey: m.nodeKey,
			iteration: nextIter,
			pass,
		})}\n`,
		"utf8",
	);
}

const nextDraft = {
	...draft,
	iteration: nextIter,
	history: [...(Array.isArray(draft.history) ? draft.history : []), nextIter],
};
const verdict = pass
	? { v: 1, status: "pass", summary: `converged at iteration ${nextIter}` }
	: { v: 1, status: "reject", code: "not_converged", summary: `retry after iteration ${nextIter}` };

fs.writeFileSync(path.join(m.outputDir, "draft.json"), JSON.stringify(nextDraft), "utf8");
fs.writeFileSync(path.join(m.outputDir, "verdict.json"), JSON.stringify(verdict), "utf8");
fs.writeFileSync(
	m.outputManifestPath,
	JSON.stringify({ draft: "out/draft.json", verdict: "out/verdict.json" }),
	"utf8",
);

if (!pass) {
	process.exit(10);
}
