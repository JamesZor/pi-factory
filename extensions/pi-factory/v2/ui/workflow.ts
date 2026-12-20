/**
 * E5-08 thin Pi `/factory workflow` surface reusing the exact same parser,
 * `WorkflowManager`, confirmation logic, and sanitized ASCII renderers as
 * the headless CLI (`cli/args.ts`, `cli/cmd-workflow.ts`, `cli/ascii.ts`).
 *
 * Invariants:
 * - No second workflow engine, no agent-facing tool, no unattended bypass.
 * - Does not require `.factory/config.json` initialization for read-only
 *   commands (`list`, `preview`, `status`) or `help`.
 * - Every displayed line is sanitized to pure printable ASCII (no raw secrets
 *   or terminal control sequences).
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { withUiLock } from "../../ui/launcher.ts";
import { formatHelpText, parseWorkflowCommand } from "../../cli/args.ts";
import { sanitizeAscii } from "../../cli/ascii.ts";
import {
	executeWorkflowCommand,
	mapWorkflowErrorToCliError,
	type WorkflowConfirmPrompt,
} from "../../cli/cmd-workflow.ts";
import { CliError, EXIT_CODE } from "../../cli/types.ts";

/** Preserves line breaks while stripping ANSI/control/non-ASCII bytes from every line. */
function sanitizeMultilineAscii(text: string): string {
	return text
		.split(/\r?\n/)
		.map((line) => sanitizeAscii(line))
		.join("\n");
}

/**
 * Splits a slash-command argument string into argv tokens respecting single quotes,
 * double quotes, and backslash escapes. Rejects unterminated quotes cleanly.
 */
export function splitWorkflowArgs(raw: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let quote: "'" | '"' | undefined;

	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
				const next = raw[i + 1]!;
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					current += next;
					i++;
					continue;
				}
			}
			if (ch === quote) {
				quote = undefined;
				continue;
			}
			current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
			continue;
		}
		if (ch === "\\" && i + 1 < raw.length) {
			current += raw[i + 1]!;
			inToken = true;
			i++;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		current += ch;
		inToken = true;
	}
	if (quote) {
		throw new CliError(EXIT_CODE.USAGE, "INVALID_QUOTING", `Unterminated ${quote} quote in /factory workflow arguments.`);
	}
	if (inToken) tokens.push(current);
	return tokens;
}

function createPiWorkflowPrompt(ctx: ExtensionContext): WorkflowConfirmPrompt {
	const buffered: string[] = [];
	return {
		isInteractive(): boolean {
			return ctx.hasUI === true && typeof ctx.ui?.input === "function";
		},
		display(text: string): void {
			const clean = sanitizeMultilineAscii(text);
			buffered.push(clean);
			ctx.ui.notify(clean, "info");
		},
		async ask(promptText: string) {
			if (ctx.hasUI !== true || typeof ctx.ui?.input !== "function") {
				return { cancelled: true, value: "" };
			}
			const cleanPrompt = sanitizeAscii(promptText.trim());
			const contextLines = buffered.join("\n");
			buffered.length = 0;
			const title = contextLines
				? `${contextLines}\n${cleanPrompt}`
				: cleanPrompt;
			const value = await withUiLock(() => ctx.ui.input(title, ""));
			if (value === undefined) {
				return { cancelled: true, value: "" };
			}
			return { cancelled: false, value };
		},
	};
}

export async function openWorkflowControl(
	rawArgs: string,
	ctx: ExtensionContext,
	deps?: { env?: NodeJS.ProcessEnv; now?: () => string },
): Promise<void> {
	try {
		const argv = splitWorkflowArgs(rawArgs);
		const parsed = parseWorkflowCommand(argv, ctx.cwd);
		if (parsed.kind === "help") {
			ctx.ui.notify(sanitizeMultilineAscii(formatHelpText("workflow")), "info");
			return;
		}
		const out = await executeWorkflowCommand(parsed, {
			env: deps?.env,
			now: deps?.now,
			prompt: createPiWorkflowPrompt(ctx),
			requestedBy: "pi",
			installSignals: false,
		});
		const text = sanitizeMultilineAscii(parsed.format === "json" ? JSON.stringify(out.json, null, 2) : out.ascii);
		const level =
			out.exitCode === EXIT_CODE.OK
				? "info"
				: out.exitCode === EXIT_CODE.NEEDS_YOU || out.exitCode === EXIT_CODE.BUSY
					? "warning"
					: "error";
		ctx.ui.notify(text, level);
	} catch (err) {
		const cliErr = mapWorkflowErrorToCliError(err);
		const level = cliErr.exitCode === EXIT_CODE.BUSY || cliErr.exitCode === EXIT_CODE.NEEDS_YOU ? "warning" : "error";
		ctx.ui.notify(
			sanitizeMultilineAscii(`pi-factory workflow (${cliErr.code}, exit ${cliErr.exitCode}): ${cliErr.message}`),
			level,
		);
	}
}
