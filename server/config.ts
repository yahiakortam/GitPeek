import { createHash } from "node:crypto";
import { z } from "zod";

const optionalSecret = z
  .string()
  .trim()
  .transform((value) => (value === "" ? undefined : value))
  .optional();

const positiveInt = (fallback: number, max: number) =>
  z.coerce.number().int().positive().max(max).default(fallback);

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(5178),
  HOST: z.string().default("127.0.0.1"),
  GITPEEK_DATA_DIR: z.string().default("./data"),

  LITELLM_BASE_URL: z.url().default("http://localhost:4100"),
  LITELLM_API_KEY: optionalSecret,
  GITPEEK_MODEL: z.string().min(1).default("gitpeek-default"),
  GITPEEK_MAX_OUTPUT_TOKENS: positiveInt(2000, 16000),

  GITHUB_TOKEN: optionalSecret,
  GITHUB_API_URL: z.url().default("https://api.github.com"),
  GITHUB_RAW_URL: z.url().default("https://raw.githubusercontent.com"),

  LENS_OTLP_ENDPOINT: z.url().default("http://localhost:4318/v1/traces"),
  LENS_TRACING_KEY: optionalSecret,
  LENS_PUBLIC_URL: z.url().default("http://localhost:4318"),
  LENS_TRACE_URL_TEMPLATE: z.string().optional(),
  GITPEEK_TELEMETRY: z.enum(["on", "off"]).default("on"),

  GITPEEK_MAX_MODEL_CALLS: positiveInt(12, 50),
  GITPEEK_MAX_TOOL_CALLS: positiveInt(30, 200),
  GITPEEK_TURN_TIMEOUT_MS: positiveInt(240_000, 1_800_000),
  GITPEEK_MODEL_TIMEOUT_MS: positiveInt(90_000, 600_000),
  GITPEEK_GITHUB_TIMEOUT_MS: positiveInt(20_000, 120_000),
  GITPEEK_MAX_RETRIEVED_CHARS: positiveInt(240_000, 5_000_000),
  GITPEEK_MAX_TOOL_RESULT_CHARS: positiveInt(14_000, 200_000),
  GITPEEK_MIN_MODEL_INTERVAL_MS: z.coerce.number().int().min(0).max(60_000).default(0),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""));
  if (!present.LITELLM_API_KEY && present.LITELLM_MASTER_KEY) present.LITELLM_API_KEY = present.LITELLM_MASTER_KEY;
  const parsed = schema.safeParse(present);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n${problems.join("\n")}`);
  }
  return parsed.data;
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig({}), GITPEEK_TELEMETRY: "off", ...overrides };
}

/**
 * Lens 0.7.0 merges every span that carries session.id into one trace per session, whose ID is the
 * first 16 bytes of sha256("litellm.claude.session.v1\0" + session) (see
 * src/worker/crates/traces/src/otlp/span.rs, session_trace_id). The span's own trace ID is kept as
 * the lens.original_trace_id attribute. GitPeek sets session.id to the investigation ID, so this is
 * the ID of the investigation's trace in Lens.
 */
export function lensSessionTraceId(sessionId: string): string {
  return createHash("sha256").update(`litellm.claude.session.v1\0${sessionId}`).digest().subarray(0, 16).toString("hex");
}

export function lensTraceUrl(config: Config, traceId: string): string {
  const template = config.LENS_TRACE_URL_TEMPLATE ?? `${config.LENS_PUBLIC_URL.replace(/\/+$/, "")}/ui/?trace={traceId}`;
  return template.replaceAll("{traceId}", encodeURIComponent(traceId));
}
