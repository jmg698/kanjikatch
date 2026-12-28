/**
 * Local entry point for clients that launch the server themselves
 * (Claude Desktop, Claude Code). No network, no auth.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createLearner, readConfig } from "../app.ts";
import { buildServer } from "../tools.ts";

const config = readConfig();
const learner = await createLearner(config);
if (!learner.pack(config.lang)) {
  process.stderr.write(`kanjikatch: no language pack for '${config.lang}'. Run: npm run pack:${config.lang}\n`);
}
learner.pack(config.lang)?.warm?.();
await buildServer(learner).connect(new StdioServerTransport());
