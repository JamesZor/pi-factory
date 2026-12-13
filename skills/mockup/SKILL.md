---
name: mockup
description: Design single-file Pi dark.json-themed interactive HTML visual workbenches (dimension tabs D1../V1.., live preview, Copy Spec button, zero external network dependencies, zero browser POST endpoints) and drive the read-only /factory mockup preview -> SSH local port-forward -> /factory mockup lock <SPEC> settlement workflow.
---

# pi-factory Mockup Workbench Skill

Use this skill when a UI/TUI layout, interaction model, or visual architecture benefits from side-by-side interactive comparison before writing implementation code.

## 1. Workbench Design Contract (Single-File, Zero Network, Read-Only)

Every mockup artifact is a single, self-contained `.html` file inside the repository (e.g. `workbench/<slug>.html`).

### Hard constraints
- **Single self-contained file:** Inline `<style>` and inline `<script>` only.
- **Zero external network dependencies:** No CDNs, no Google Fonts, no external images, no `fetch()` / `XMLHttpRequest` / WebSocket calls. The loopback server enforces `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'`.
- **Zero browser POST / write endpoints:** The browser preview is strictly read-only (`GET` / `HEAD` only). Never add form submissions or HTTP callbacks to lock a decision from the browser.
- **Pi `dark.json` theme tokens:** Style the page and terminal preview panels with Pi's dark palette so TUI mockups match the live terminal:
  ```css
  :root {
    --pi-pageBg: #191721;
    --pi-cardBg: #211e2b;
    --pi-termBg: #13151a;
    --pi-panelBorder: #323546;
    --pi-text: #dee0e1;
    --pi-muted: #9da5a9;
    --pi-dim: #7e888e;
    --pi-accent: #c384d9;
    --pi-border: #768be5;
    --pi-borderAccent: #be7bd6;
    --pi-success: #5cc396;
    --pi-warning: #c8ad35;
    --pi-error: #e87c68;
    --pi-cyan: #5db3ba;
    --pi-gold: #d4b259;
    --pi-selectedBg: #242b54;
  }
  ```

### Required UI anatomy
1. **Dimension tabs (`D1..` / `V1..`):** Group independent design decisions into concise, numbered keys matching `/^[A-Za-z][A-Za-z0-9_-]{0,15}$/` (e.g. `V1`, `V2`, `D1`, `G1`). Each option value must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` (e.g. `box-swimlanes`, `split-accordion`).
2. **Live interactive preview:** Selecting any option immediately updates the rendered mockup (and terminal width/state toggles if applicable) so the human can compare trade-offs live.
3. **Sticky Spec Bar + `Copy Spec` button:** Always display the current pipe-separated token string in canonical format:
   ```text
   V1:box-swimlanes | V2:split-accordion | V3:inline-container
   ```
   Include a **Copy Spec** button (using `navigator.clipboard.writeText(...)` with a `<textarea>` fallback) so the human copies the exact token string in one click.

## 2. Human Preview & Lock Workflow (`/factory mockup`)

Agents **never** settle mockup decisions. Only the human locks a spec in Pi after inspecting the preview.

1. **Start the read-only loopback server:**
   ```text
   /factory mockup workbench/<slug>.html
   ```
   Pi confines the path inside the repository, hashes the HTML (`sha256`), binds `127.0.0.1` with a random 128-bit token route and strict `Host` check, and prints:
   - The loopback URL (`http://127.0.0.1:<port>/<token>`)
   - The `sha256` prefix of the HTML file
   - The SSH local port-forward command (when working over SSH):
     ```bash
     ssh -N -L <port>:127.0.0.1:<port> <host>
     ```
2. **Inspect & copy spec:** Open the URL locally, explore the dimension tabs, and click **Copy Spec**.
3. **Lock the human decision in Pi:**
   ```text
   /factory mockup lock V1:box-swimlanes | V2:split-accordion
   ```
   This validates the tokens, creates and immediately human-settles a `DecisionRecord` bound to the active HTML file's `sha256`, writes `.factory/memory/DECISIONS.md` + `ready-card.json`, and closes the temporary server.
4. **Manage the preview server:**
   - `/factory mockup status` — show the active URL, SSH tunnel hint, and artifact hash.
   - `/factory mockup close` — stop the active preview server without locking.

## 3. Graph Gate Behaviour (`mockup_gate`)

A workflow `gate` node with `via: "mockup"` stays in `needs_you` until a human-settled `DecisionRecord` exists with:
- Valid `specTokens` containing all `node.config.requiredKeys` (if configured), and
- Matching `artifactSha256` for the current confined `artifactPath` (or `config.artifactSha256` / `SpecRef` input).

If the HTML file is edited after an older lock, its `sha256` changes and `mockup_gate` automatically returns `needs_you` until the human re-previews and re-locks the updated artifact.
