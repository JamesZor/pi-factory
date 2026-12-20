import fs from "node:fs";
import path from "node:path";

const branch = process.argv[2];
if (branch !== "a" && branch !== "b") {
	process.stderr.write(`invalid verify branch: ${String(branch)}\n`);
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

const appendEvent = (event) => {
	if (typeof brief.eventsLog === "string" && brief.eventsLog.length > 0) {
		fs.appendFileSync(brief.eventsLog, `${JSON.stringify(event)}\n`, "utf8");
	}
};

// Optional exclusive occupancy tracking across concurrent CLI processes.
let markerPath = "";
let occupancyDir = "";
if (typeof brief.occupancyDir === "string" && brief.occupancyDir.length > 0) {
	occupancyDir = brief.occupancyDir;
	const liveDir = path.join(occupancyDir, "live");
	fs.mkdirSync(liveDir, { recursive: true });
	const markerName = `${m.flowId}-${branch}-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
	markerPath = path.join(liveDir, markerName);
	fs.writeFileSync(markerPath, JSON.stringify({ flowId: m.flowId, branch, pid: process.pid }), { flag: "wx" });
	const liveHolders = fs.readdirSync(liveDir).sort();
	const liveCount = liveHolders.length;
	fs.appendFileSync(
		path.join(occupancyDir, "samples.jsonl"),
		`${JSON.stringify({ phase: "enter", flowId: m.flowId, branch, pid: process.pid, liveCount, liveHolders })}\n`,
		"utf8",
	);
	if (liveCount > 1) {
		fs.appendFileSync(
			path.join(occupancyDir, "violations.jsonl"),
			`${JSON.stringify({ phase: "enter", flowId: m.flowId, branch, pid: process.pid, liveCount, liveHolders })}\n`,
			"utf8",
		);
	}
	appendEvent({ stage: "verify_enter", branch, flowId: m.flowId, nodeKey: m.nodeKey, pid: process.pid, liveCount, liveHolders });
} else {
	appendEvent({ stage: "verify_enter", branch, flowId: m.flowId, nodeKey: m.nodeKey, pid: process.pid });
}

let exited = false;
const recordExit = (reason) => {
	if (exited) return;
	exited = true;
	let liveCount;
	let liveHolders;
	if (occupancyDir) {
		const liveDir = path.join(occupancyDir, "live");
		try {
			liveHolders = fs.readdirSync(liveDir).sort();
			liveCount = liveHolders.length;
			fs.appendFileSync(
				path.join(occupancyDir, "samples.jsonl"),
				`${JSON.stringify({ phase: "exit", reason, flowId: m.flowId, branch, pid: process.pid, liveCount, liveHolders })}\n`,
				"utf8",
			);
			if (liveCount > 1) {
				fs.appendFileSync(
					path.join(occupancyDir, "violations.jsonl"),
					`${JSON.stringify({ phase: "exit", reason, flowId: m.flowId, branch, pid: process.pid, liveCount, liveHolders })}\n`,
					"utf8",
				);
			}
		} catch {
			// best effort
		}
		if (markerPath) {
			try {
				fs.unlinkSync(markerPath);
			} catch {
				// already removed
			}
		}
	}
	appendEvent({
		stage: "verify_exit",
		reason,
		branch,
		flowId: m.flowId,
		nodeKey: m.nodeKey,
		pid: process.pid,
		...(liveCount !== undefined ? { liveCount, liveHolders } : {}),
	});
};

process.on("SIGTERM", () => {
	recordExit("SIGTERM");
	process.exit(143);
});
process.on("SIGINT", () => {
	recordExit("SIGINT");
	process.exit(130);
});

const finish = () => {
	const score = branch === "a" ? 0.91 : 0.87;
	fs.writeFileSync(
		path.join(m.outputDir, "verdict.json"),
		JSON.stringify({
			v: 1,
			status: "pass",
			summary: `verify ${branch} passed`,
			score,
			details: { branch, proposal: proposal.summary },
		}),
		"utf8",
	);
	fs.writeFileSync(m.outputManifestPath, JSON.stringify({ verdict: "out/verdict.json" }), "utf8");
	recordExit("completed");
	process.exit(0);
};

// Optional barrier hold for contention / cancel / SIGKILL recovery proofs.
// If barrierHoldOnce is true, hold only until a sibling "<flowId>.released-once" marker is absent
// so post-reconciliation authorized retry completes immediately without re-blocking.
const shouldHold =
	(brief.holdVerifier === branch || brief.holdVerifier === "both") &&
	typeof brief.verifierBarrierDir === "string" &&
	brief.verifierBarrierDir.length > 0;

if (shouldHold) {
	const barrierDir = brief.verifierBarrierDir;
	fs.mkdirSync(barrierDir, { recursive: true });
	const onceMarker = path.join(barrierDir, `${m.flowId}-${branch}.held-once`);
	let alreadyHeld = false;
	if (brief.holdVerifierOnce === true) {
		try {
			fs.writeFileSync(onceMarker, String(process.pid), { flag: "wx" });
		} catch {
			alreadyHeld = true;
		}
	}
	if (!alreadyHeld) {
		const pidFile = path.join(barrierDir, `${m.flowId}-${branch}.pid`);
		fs.writeFileSync(pidFile, String(process.pid), "utf8");
		const enteredFile = path.join(barrierDir, `${m.flowId}-${branch}.entered`);
		fs.writeFileSync(enteredFile, JSON.stringify({ flowId: m.flowId, branch, pid: process.pid }), "utf8");
		const releaseFile = path.join(barrierDir, `release-${m.flowId}`);
		const timeoutMs = typeof brief.barrierTimeoutMs === "number" ? brief.barrierTimeoutMs : 20_000;
		const deadline = Date.now() + timeoutMs;
		const poll = () => {
			if (fs.existsSync(releaseFile)) {
				finish();
				return;
			}
			if (Date.now() >= deadline) {
				recordExit("barrier_timeout");
				process.stderr.write(`verifier barrier timed out waiting for ${releaseFile}\n`);
				process.exit(99);
			}
			setTimeout(poll, 25);
		};
		poll();
	} else {
		finish();
	}
} else if (typeof brief.slowMs === "number" && brief.slowMs > 0) {
	setTimeout(finish, brief.slowMs);
} else {
	finish();
}
