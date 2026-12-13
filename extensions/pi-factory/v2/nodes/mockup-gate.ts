import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FlowManager } from "../flow/index.ts";
import type { NodeHandler } from "../graph/index.ts";

export const mockupGate: NodeHandler = async () => ({ status: "needs_you", reason: "Mockup gate is not loaded yet" });

export async function openMockup(_manager: FlowManager, _args: string, ctx: ExtensionContext): Promise<void> {
	ctx.ui.notify("Factory mockup is not loaded yet.", "info");
}
