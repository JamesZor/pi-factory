import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeLine } from "../sanitize.ts";
import { FlowManager } from "./flow/index.ts";
import { openMockup } from "./nodes/mockup-gate.ts";
import { isStorePreset, readProjectConfig } from "./presets/index.ts";
import { openAddTicket } from "./ui/add-ticket.ts";
import { openBoard } from "./ui/board.ts";
import { openFlowView } from "./ui/flow-view.ts";
import { openLedger } from "./ui/ledger.ts";
import { readCachedReadyCard, renderReadyCardLines } from "./ui/ready-card.ts";

export const V2_SUBCOMMANDS = ["init", "board", "add-ticket", "manager", "memory", "mockup", "land", "import"] as const;
export const V2_WIDGET_KEY = "pi-factory-v2";
type V2Subcommand = typeof V2_SUBCOMMANDS[number];

export function createV2Controller({ openManager = cwd => new FlowManager(cwd) }: { openManager?: (cwd: string) => FlowManager } = {}) {
	let widgetUI: ExtensionContext["ui"] | undefined;

	function onSessionStart(ctx: Pick<ExtensionContext, "cwd" | "hasUI" | "ui">): void {
		if (!ctx.hasUI) return;
		// Do not construct the Manager (resolves the Git common directory) or refresh any projections here.
		try {
			const config = readProjectConfig(ctx.cwd);
			if (!config) return;
			const card = readCachedReadyCard(ctx.cwd, config.preset);
			if (!card) return;
			ctx.ui.setWidget(V2_WIDGET_KEY, () => ({ render: width => renderReadyCardLines(card, width), invalidate() {} }), { placement: "aboveEditor" });
			widgetUI = ctx.ui;
		} catch {
			// Missing, unsafe or malformed local cache/config must never break a V1 session.
		}
	}

	function onSessionShutdown(): void {
		const ui = widgetUI;
		widgetUI = undefined;
		try { ui?.setWidget(V2_WIDGET_KEY, undefined); }
		catch { /* UI already torn down */ }
	}

	async function handleCommand(sub: V2Subcommand, rest: string, ctx: ExtensionContext): Promise<void> {
		const args = rest.trim();
		try {
			if (sub === "init") {
				const requested = /^--preset(?:=|\s+)(\S+)$/.exec(args)?.[1];
				if (args && !isStorePreset(requested)) throw new Error("Usage: /factory init [--preset git-hybrid|sqlite-git|trackercheck]");
				const config = openManager(ctx.cwd).initProject({ preset: isStorePreset(requested) ? requested : undefined });
				onSessionStart(ctx);
				ctx.ui.notify(`Factory initialized (${config.preset}).`, "info");
				return;
			}
			if (!readProjectConfig(ctx.cwd)) throw new Error("Factory not initialized. Run /factory init first.");
			const manager = openManager(ctx.cwd);
			switch (sub) {
				case "board": return await openBoard(manager, args, ctx);
				case "add-ticket": return await openAddTicket(manager, args, ctx);
				case "manager": return await openFlowView(manager, args, ctx);
				case "memory": return await openLedger(manager, args, ctx);
				case "mockup": return await openMockup(manager, args, ctx);
				case "import": {
					if (!args) throw new Error("Usage: /factory import <path.jsonl>");
					const path = resolve(ctx.cwd, args.replace(/^(['"])(.*)\1$/, "$2"));
					const { imported } = manager.importTicketsJsonl(readFileSync(path, "utf8"));
					onSessionStart(ctx);
					ctx.ui.notify(`Factory imported ${imported} ticket(s).`, "info");
					return;
				}
				case "land": {
					const flowId = args || manager.store.listCheckpoints().filter(cp => cp.targetRef)
						.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.flowId.localeCompare(b.flowId))[0]?.flowId;
					if (!flowId) throw new Error("No flow to land.");
					const result = await manager.landFlow(flowId);
					if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
					ctx.ui.notify(`Factory landed ${sanitizeLine(flowId)} at ${result.commit}.`, "info");
				}
			}
		} catch (error) {
			ctx.ui.notify(`pi-factory: ${sanitizeLine(error instanceof Error ? error.message : String(error))}`, "error");
		}
	}

	return { onSessionStart, onSessionShutdown, handleCommand,
		isV2Subcommand: (sub: string): sub is V2Subcommand => (V2_SUBCOMMANDS as readonly string[]).includes(sub) };
}

export * from "./flow/index.ts";
