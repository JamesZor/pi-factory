import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeText } from "../../sanitize.ts";
import type { FlowManager } from "../flow/index.ts";

export async function openFlowView(manager: FlowManager, _args: string, ctx: ExtensionContext): Promise<void> {
	const flows = manager.store.listCheckpoints();
	ctx.ui.notify(flows.length ? sanitizeText(flows.map(flow => `${flow.flowId} [${flow.status}] ${flow.targetRef ?? ""}`.trim()).join("\n")) : "Factory manager: no flows.", "info");
}
