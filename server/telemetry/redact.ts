const PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED:github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED:github-token]"],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:api-key]"],
  [/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:api-key]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED:api-key]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED:slack-token]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:private-key]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:jwt]"],
  [
    /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|client[_-]?secret)\s*["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi,
    "$1[REDACTED]",
  ],
];

export class Redactor {
  private readonly literals: string[];

  constructor(secrets: Array<string | undefined>) {
    this.literals = secrets.filter((secret): secret is string => typeof secret === "string" && secret.length >= 6);
  }

  redact(text: string): string {
    let result = text;
    for (const literal of this.literals) {
      result = result.split(literal).join("[REDACTED:configured-secret]");
    }
    for (const [pattern, replacement] of PATTERNS) {
      result = result.replace(pattern, replacement);
    }
    return result;
  }
}

export function bound(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n…[GitPeek truncated ${omitted} characters]`;
}
