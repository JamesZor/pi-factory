# E7-06: CLI main router, bin/pi-factory.mjs shim, Pi skill isolation & E2E tests

Wire all CLI subcommands in cli/main.ts, add executable bin/pi-factory.mjs, register bin & scope pi.skills explicitly in package.json, and verify standalone execution without _pi-loader.mjs and Pi skill isolation in tests/cli-e2e.test.ts.
