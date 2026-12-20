/**
 * pi-factory CLI — Main command router (E7-06).
 *
 * Invariants:
 * - Zero external runtime dependencies; never imports `@earendil-works/pi-*` or `typebox`.
 * - No TypeScript constructor parameter properties (Node v26 type-stripping compatible).
 * - Never calls `process.exit()`; always returns an `ExitCode`.
 * - Live progress frames go strictly to `stderr` (and never on `--preview`);
 *   `stdout` is strictly reserved for the final output (or JSON error envelope when `--format json`).
 */

import fs from "node:fs";
import path from "node:path";

import { formatHelpText, installEpipeGuard, parseCliArgv } from "./args.ts";
import {
	ASCII_WIDTH,
	createLiveProgressRenderer,
	renderErrorAscii,
	renderInspectAscii,
	renderRunOutputAscii,
	sanitizeAscii,
} from "./ascii.ts";
import { executePruneCommand, executeRunnersCommand } from "./cmd-ops.ts";
import { executeRunCommand, writeOutputFileAtomic } from "./cmd-run.ts";
import { executeTrackerCommand } from "./cmd-tracker.ts";
import { executeWorkflowCommand } from "./cmd-workflow.ts";
import { inspectRun, resolveInspectRoot } from "./inspect.ts";
import { acquireRepoLease, getCrossProcessActiveProtection } from "./lease.ts";
import {
	CliError,
	type CliErrorEnvelope,
	EXIT_CODE,
	type ExitCode,
	type OutputFormat,
	type ParsedCliCommand,
} from "./types.ts";

export interface RunCliIo {
	stdout?: { write(chunk: string): unknown };
	stderr?: { write(chunk: string): unknown };
	readFile?: (p: string) => string;
	readStdin?: () => string;
	writeOutFile?: (outPath: string, content: string) => void;
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	runsRoot?: string;
	isPidAlive?: (pid: number) => boolean;
	installSignals?: boolean;
	installEpipe?: boolean;
}

/**
 * Best-effort scan of raw `argv` (stopping at `--`) to detect `--format json` / `--format=json`
 * when argument parsing itself fails.
 */
function detectRequestedFormat(argv: readonly string[]): OutputFormat {
	let detected: OutputFormat = "ascii";
	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i]!;
		if (tok === "--") break;
		if (tok === "--format") {
			const next = argv[i + 1];
			if (next === "json" || next === "ascii") {
				detected = next;
				i++;
			}
		} else if (tok.startsWith("--format=")) {
			const val = tok.slice("--format=".length);
			if (val === "json" || val === "ascii") {
				detected = val;
			}
		}
	}
	return detected;
}

/**
 * Ensures every help line is pure printable ASCII and <= `ASCII_WIDTH` (78 columns),
 * wrapping long lines cleanly at word boundaries while preserving leading indentation.
 */
function wrapHelpToAscii78(raw: string, width = ASCII_WIDTH): string {
	const out: string[] = [];
	for (const rawLine of raw.split(/\r?\n/)) {
		const clean = sanitizeAscii(rawLine).trimEnd();
		if (clean.length <= width) {
			out.push(clean);
			continue;
		}
		const indentMatch = clean.match(/^(\s*)/);
		const baseIndent = indentMatch ? indentMatch[1]! : "";
		const contIndent = baseIndent.length + 2 <= Math.floor(width / 3) ? `${baseIndent}  ` : "  ";
		const contLimit = Math.max(1, width - contIndent.length);

		let rest = clean;
		let isFirst = true;
		while (rest.length > 0) {
			const limit = isFirst ? width : contLimit;
			const pfx = isFirst ? "" : contIndent;
			isFirst = false;

			if (rest.length <= limit) {
				out.push(`${pfx}${rest}`);
				break;
			}
			const slice = rest.slice(0, limit + 1);
			const lastSpace = slice.lastIndexOf(" ");
			if (lastSpace > (pfx === "" ? baseIndent.length : 0)) {
				out.push(`${pfx}${rest.slice(0, lastSpace).trimEnd()}`);
				rest = rest.slice(lastSpace + 1).trimStart();
			} else {
				out.push(`${pfx}${rest.slice(0, limit)}`);
				rest = rest.slice(limit);
			}
		}
	}
	return out.join("\n");
}

function toErrorEnvelope(err: unknown): CliErrorEnvelope {
	if (err instanceof CliError) {
		return err.toEnvelope();
	}
	const message = err instanceof Error ? err.message : String(err);
	return {
		ok: false,
		exitCode: EXIT_CODE.ERROR,
		code: "INTERNAL_ERROR",
		message,
	};
}

function formatJson(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Preflights `--out <path>` BEFORE executing any command with side effects.
 * Refuses existing symlinks, existing directories, non-regular files, or invalid
 * non-directory parent paths so mutations never commit before an obvious refusal.
 */
function preflightOutPath(outPath: string): void {
	try {
		const st = fs.lstatSync(outPath);
		if (st.isSymbolicLink()) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNSAFE_OUT_PATH",
				`Refused: --out target is an existing symlink (${outPath}).`,
			);
		}
		if (st.isDirectory()) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNSAFE_OUT_PATH",
				`Refused: --out target is an existing directory (${outPath}).`,
			);
		}
		if (!st.isFile()) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNSAFE_OUT_PATH",
				`Refused: --out target is not a regular file (${outPath}).`,
			);
		}
	} catch (err) {
		if (err instanceof CliError) throw err;
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT") {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNSAFE_OUT_PATH",
				`Refused: cannot inspect --out target (${outPath}): ${(err as Error)?.message ?? String(err)}`,
			);
		}
	}

	// Walk existing ancestor directories to verify no existing ancestor is a non-directory.
	let ancestor = path.dirname(outPath);
	while (true) {
		try {
			const st = fs.statSync(ancestor);
			if (!st.isDirectory()) {
				throw new CliError(
					EXIT_CODE.REFUSED,
					"UNSAFE_OUT_PATH",
					`Refused: --out parent path is not a directory (${ancestor}).`,
				);
			}
			break;
		} catch (err) {
			if (err instanceof CliError) throw err;
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT") {
				const parent = path.dirname(ancestor);
				if (parent === ancestor) break;
				ancestor = parent;
				continue;
			}
			throw new CliError(
				EXIT_CODE.REFUSED,
				"UNSAFE_OUT_PATH",
				`Refused: cannot inspect --out parent (${ancestor}): ${(err as Error)?.message ?? String(err)}`,
			);
		}
	}
}

/**
 * Emits the completed command output to `stdout` and persists `--out` if requested.
 *
 * If writing `--out` fails AFTER the command already completed:
 * - The completed command output is still written to `stdout` (never replaced by an error envelope).
 * - A distinct `OUT_WRITE_FAILED` diagnostic is written to `stderr`.
 * - Signal exit codes (`130`/`143`) and existing non-zero command exit codes are preserved;
 *   an otherwise `OK` (0) command returns `EXIT_CODE.ERROR` (1), never falsely returning `REFUSED` (7).
 */
function emitFinalOutput(opts: {
	stdout: { write(chunk: string): unknown };
	stderr: { write(chunk: string): unknown };
	output: string;
	commandExitCode: ExitCode;
	outPath?: string;
	writeOutFile?: (outPath: string, content: string) => void;
}): ExitCode {
	opts.stdout.write(opts.output);
	if (opts.outPath === undefined) {
		return opts.commandExitCode;
	}
	try {
		const writer = opts.writeOutFile ?? writeOutputFileAtomic;
		writer(opts.outPath, opts.output);
		return opts.commandExitCode;
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		const env: CliErrorEnvelope = {
			ok: false,
			exitCode: EXIT_CODE.ERROR,
			code: "OUT_WRITE_FAILED",
			message: `Command completed (exit ${opts.commandExitCode}), but writing --out (${opts.outPath}) failed: ${reason}`,
		};
		opts.stderr.write(`${renderErrorAscii(env)}\n`);
		if (opts.commandExitCode === EXIT_CODE.SIGINT || opts.commandExitCode === EXIT_CODE.SIGTERM) {
			return opts.commandExitCode;
		}
		return opts.commandExitCode === EXIT_CODE.OK ? EXIT_CODE.ERROR : opts.commandExitCode;
	}
}

/**
 * Main programmatic CLI entrypoint.
 *
 * Error output routing:
 * - `--format json`: writes `CliErrorEnvelope` JSON to `stdout` so `pi-factory ... --format json | jq .`
 *   always receives a valid JSON envelope on `stdout` even on non-zero exits.
 * - `--format ascii` (default): writes `renderErrorAscii(env)` to `stderr`.
 */
export async function runCli(
	argv: readonly string[],
	io?: RunCliIo,
): Promise<ExitCode> {
	const stdout = io?.stdout ?? process.stdout;
	const stderr = io?.stderr ?? process.stderr;

	if (io?.installEpipe !== false) {
		const realStreams: NodeJS.WritableStream[] = [];
		if (!io?.stdout) realStreams.push(process.stdout);
		if (!io?.stderr) realStreams.push(process.stderr);
		if (realStreams.length > 0) {
			installEpipeGuard(realStreams);
		}
	}

	let parsedCmd: ParsedCliCommand | undefined;

	try {
		const cmd = parseCliArgv(argv, {
			cwd: io?.cwd,
			readFile: io?.readFile,
			readStdin: io?.readStdin,
		});
		parsedCmd = cmd;

		if (cmd.kind === "help") {
			const helpText = wrapHelpToAscii78(formatHelpText(cmd.topic));
			stdout.write(`${helpText}\n`);
			return EXIT_CODE.OK;
		}

		if (cmd.outPath !== undefined) {
			preflightOutPath(cmd.outPath);
		}

		if (cmd.kind === "inspect") {
			const res = await inspectRun({
				cwd: cmd.cwd,
				runId: cmd.runId,
				runsRoot: io?.runsRoot,
				isPidAlive: io?.isPidAlive,
			});
			const output =
				cmd.format === "json" ? formatJson(res) : `${renderInspectAscii(res)}\n`;
			return emitFinalOutput({
				stdout,
				stderr,
				output,
				commandExitCode: EXIT_CODE.OK,
				outPath: cmd.outPath,
				writeOutFile: io?.writeOutFile,
			});
		}

		if (cmd.kind === "runners") {
			const res = await executeRunnersCommand(cmd, { env: io?.env });
			const output =
				cmd.format === "json" ? formatJson(res.json) : `${res.ascii}\n`;
			return emitFinalOutput({
				stdout,
				stderr,
				output,
				commandExitCode: res.exitCode,
				outPath: cmd.outPath,
				writeOutFile: io?.writeOutFile,
			});
		}

		if (cmd.kind === "prune") {
			const rootInfo = await resolveInspectRoot(cmd.cwd);
			const res = await executePruneCommand(cmd, {
				getActiveProtection: () =>
					getCrossProcessActiveProtection(rootInfo.repoRoot, {
						runsRoot: io?.runsRoot,
						isPidAlive: io?.isPidAlive,
					}),
			});
			const output =
				cmd.format === "json" ? formatJson(res.json) : `${res.ascii}\n`;
			return emitFinalOutput({
				stdout,
				stderr,
				output,
				commandExitCode: res.exitCode,
				outPath: cmd.outPath,
				writeOutFile: io?.writeOutFile,
			});
		}

		if (cmd.kind === "tracker") {
			const res = await executeTrackerCommand(cmd);
			const output =
				cmd.format === "json" ? formatJson(res.json) : `${res.ascii}\n`;
			return emitFinalOutput({
				stdout,
				stderr,
				output,
				commandExitCode: res.exitCode,
				outPath: cmd.outPath,
				writeOutFile: io?.writeOutFile,
			});
		}

		if (cmd.kind === "workflow") {
			const res = await executeWorkflowCommand(cmd, {
				env: io?.env,
				installSignals: io?.installSignals,
			});
			const output =
				cmd.format === "json" ? formatJson(res.json) : `${res.ascii}\n`;
			return emitFinalOutput({
				stdout,
				stderr,
				output,
				commandExitCode: res.exitCode,
				outPath: cmd.outPath,
				writeOutFile: io?.writeOutFile,
			});
		}

		// cmd.kind === "run" (council, review_only, build_review, parallel_lanes)
		const liveRenderer = cmd.preview
			? undefined
			: createLiveProgressRenderer({
					write: (chunk) => {
						stderr.write(chunk);
					},
					minIntervalMs: cmd.liveIntervalMs,
				});

		let out;
		try {
			out = await executeRunCommand(cmd, {
				env: io?.env,
				runsRoot: io?.runsRoot,
				installSignals: io?.installSignals,
				onProgress: liveRenderer
					? (projection) => {
							liveRenderer.emit(projection);
						}
					: undefined,
				acquireLease: ({ repoRoot, mode }) =>
					acquireRepoLease({
						repoRoot,
						mode,
						runsRoot: io?.runsRoot,
						isPidAlive: io?.isPidAlive,
					}),
			});
		} finally {
			liveRenderer?.flush();
		}

		const output =
			cmd.format === "json" ? formatJson(out) : `${renderRunOutputAscii(out)}\n`;
		return emitFinalOutput({
			stdout,
			stderr,
			output,
			commandExitCode: out.exitCode,
			outPath: cmd.outPath,
			writeOutFile: io?.writeOutFile,
		});
	} catch (err) {
		const env = toErrorEnvelope(err);
		const format: OutputFormat =
			parsedCmd && "format" in parsedCmd
				? parsedCmd.format
				: detectRequestedFormat(argv);

		if (format === "json") {
			stdout.write(formatJson(env));
		} else {
			stderr.write(`${renderErrorAscii(env)}\n`);
		}
		return env.exitCode;
	}
}
