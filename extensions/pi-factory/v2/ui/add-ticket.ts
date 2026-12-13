import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FlowManager } from "../flow/index.ts";

export async function openAddTicket(_manager: FlowManager, _args: string, ctx: ExtensionContext): Promise<void> {
	ctx.ui.notify("Ticket wizard is not loaded yet. Use /factory import <path.jsonl>.", "info");
}
