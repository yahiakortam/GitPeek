import { describe, expect, it } from "vitest";
import { lensTraceUrl, loadConfig } from "../server/config.ts";

describe("configuration", () => {
  it("treats empty values from docker compose as unset", () => {
    const config = loadConfig({ LENS_TRACE_URL_TEMPLATE: "", LENS_OTLP_ENDPOINT: " ", GITHUB_TOKEN: "", LENS_TRACING_KEY: "" });
    expect(config.LENS_OTLP_ENDPOINT).toBe("http://localhost:4318/v1/traces");
    expect(config.GITHUB_TOKEN).toBeUndefined();
    expect(config.LENS_TRACING_KEY).toBeUndefined();
    expect(lensTraceUrl(config, "abc")).toBe("http://localhost:4318/ui/?trace=abc");
  });

  it("falls back to the gateway master key when no separate API key is set", () => {
    expect(loadConfig({ LITELLM_MASTER_KEY: "sk-master" }).LITELLM_API_KEY).toBe("sk-master");
    expect(loadConfig({ LITELLM_MASTER_KEY: "sk-master", LITELLM_API_KEY: "sk-virtual" }).LITELLM_API_KEY).toBe("sk-virtual");
  });

  it("rejects limits outside safe bounds", () => {
    expect(() => loadConfig({ GITPEEK_MAX_MODEL_CALLS: "500" })).toThrow(/GITPEEK_MAX_MODEL_CALLS/);
    expect(() => loadConfig({ LITELLM_BASE_URL: "not a url" })).toThrow(/LITELLM_BASE_URL/);
  });

  it("builds Lens trace links from a template", () => {
    const config = loadConfig({ LENS_TRACE_URL_TEMPLATE: "http://lens.local/ui/lens?trace={traceId}" });
    expect(lensTraceUrl(config, "a b")).toBe("http://lens.local/ui/lens?trace=a%20b");
  });
});
