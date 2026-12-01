import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { GitHubClient, type Tree } from "./github/client.ts";
import { LiteLLMGateway } from "./llm/litellm.ts";
import { RunManager } from "./runs.ts";
import { Store } from "./store.ts";
import { Redactor } from "./telemetry/redact.ts";
import { Telemetry } from "./telemetry/tracing.ts";

const root = resolve(import.meta.dirname, "..");
const config = loadConfig();
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const redactor = new Redactor([config.LITELLM_API_KEY, config.GITHUB_TOKEN, config.LENS_TRACING_KEY]);
const store = new Store(join(resolve(root, config.GITPEEK_DATA_DIR), "gitpeek.sqlite"));
const github = new GitHubClient({
  apiUrl: config.GITHUB_API_URL,
  rawUrl: config.GITHUB_RAW_URL,
  token: config.GITHUB_TOKEN,
  timeoutMs: config.GITPEEK_GITHUB_TIMEOUT_MS,
});
const gateway = new LiteLLMGateway({
  baseUrl: config.LITELLM_BASE_URL,
  apiKey: config.LITELLM_API_KEY,
  timeoutMs: config.GITPEEK_MODEL_TIMEOUT_MS,
});
const telemetry = new Telemetry({
  enabled: config.GITPEEK_TELEMETRY === "on",
  endpoint: config.LENS_OTLP_ENDPOINT,
  tracingKey: config.LENS_TRACING_KEY,
  serviceVersion: version,
  redactor,
});
const trees = new Map<string, Promise<Tree>>();
const runs = new RunManager({ config, store, github, gateway, telemetry, trees });
const app = createApp({ config, store, runs, github, gateway, telemetry, staticDir: join(root, "dist") });

const server = app.listen(config.PORT, config.HOST, () => {
  console.log(`GitPeek listening on http://${config.HOST === "0.0.0.0" ? "localhost" : config.HOST}:${config.PORT}`);
  console.log(`Model gateway: ${config.LITELLM_BASE_URL} (model ${config.GITPEEK_MODEL}, key ${config.LITELLM_API_KEY ? "set" : "missing"})`);
  console.log(`GitHub token: ${config.GITHUB_TOKEN ? "set" : "not set (code and discussion search disabled)"}`);
  console.log(`Lens tracing: ${telemetry.enabled ? `on, exporting to ${config.LENS_OTLP_ENDPOINT}` : `off (${telemetry.status.reason})`}`);
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, cancelling running questions and flushing traces`);
  server.close();
  await runs.drain();
  await telemetry.flush();
  await telemetry.shutdown();
  store.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
