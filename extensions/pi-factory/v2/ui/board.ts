import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeText } from "../../sanitize.ts";
import type { FlowManager } from "../flow/index.ts";
import { summarizeSwimlanes } from "./swimlanes.ts";

export async function openBoard(manager: FlowManager, _args: string, ctx: ExtensionContext): Promise<void> {
	const rows = summarizeSwimlanes(manager.store.loadSnapshot().tickets);
	ctx.ui.notify(rows.length ? sanitizeText(rows.join("\n")) : "Factory board: no tickets.", "info");
}
