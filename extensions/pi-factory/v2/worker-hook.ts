import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** E2-02 sidecar entry point. Registers no tools or hooks until IPC is implemented. */
export default function workerHook(_pi: ExtensionAPI): void {}
