import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function resolvePiReleaseNodeModules() {
  const installRoot =
    process.env.PI_MANAGED_INSTALL_ROOT || path.join(os.homedir(), ".pi", "agent", "install");
  const versionFile = path.join(installRoot, "current-version");
  const version = fs.readFileSync(versionFile, "utf8").trim();
  if (!version || /[/\\]/.test(version)) {
    throw new Error(`Invalid Pi current-version in ${versionFile}: ${JSON.stringify(version)}`);
  }
  const nm = path.join(installRoot, "releases", version, "node_modules");
  if (!fs.existsSync(nm)) {
    throw new Error(`Pi release node_modules not found at ${nm}`);
  }
  return nm;
}

const PI_NODE_MODULES = resolvePiReleaseNodeModules();

registerHooks({
  resolve(specifier, context, nextResolve) {
    const piMatch = /^@earendil-works\/(pi-[a-z-]+)$/.exec(specifier);
    if (piMatch) {
      const entry = path.join(PI_NODE_MODULES, "@earendil-works", piMatch[1], "dist", "index.js");
      return nextResolve(pathToFileURL(entry).href, context);
    }
    if (specifier === "typebox") {
      const entry = path.join(PI_NODE_MODULES, "typebox", "build", "index.mjs");
      return nextResolve(pathToFileURL(entry).href, context);
    }
    if (specifier.startsWith("typebox/")) {
      const sub = specifier.slice("typebox/".length);
      const entry = path.join(PI_NODE_MODULES, "typebox", "build", sub, "index.mjs");
      return nextResolve(pathToFileURL(entry).href, context);
    }
    return nextResolve(specifier, context);
  },
});
