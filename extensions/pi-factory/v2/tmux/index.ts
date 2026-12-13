import type { NodeHandler } from "../graph/index.ts";

export const runTmuxTicket: NodeHandler = async () => ({ status: "needs_you", reason: "tmux ticket runner is not loaded yet" });
