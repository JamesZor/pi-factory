# E5-01: Load project-local custom workflow nodes, subgraphs, and edge contracts from .factory/

Extend FlowManager.handlers() (extensions/pi-factory/v2/flow/manager.ts:157-214) and graph validator (v2/graph/validator.ts) so a repository can declare project-local subgraphs, typed artifact ports/edges, and confined command/agent node adapters (e.g. propose -> smoke-gate -> remote-mcmc-verifier -> report-card loop for turing-forge Stage 2) without patching pi-factory itself. Require human spec approval (store.isSpecApproved) before executing any project-local node handler.
