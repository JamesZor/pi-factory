import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FlowManager } from "../flow/index.ts";

export async function openLedger(manager: FlowManager, _args: string, ctx: ExtensionContext): Promise<void> {
	const { findings, decisions } = manager.store.loadSnapshot();
	const provisional = decisions.filter(d => d.status === "provisional").length;
	ctx.ui.notify(`Factory memory: ${findings.length} findings · ${decisions.length} decisions (${provisional} provisional).`, "info");
}
