# GitPeek

GitPeek investigates public GitHub repositories. You give it a repository and a question such as "Where is authentication implemented?" or "Does this bug already have a fix?". It reads the code, issues, pull requests and discussions, then answers with clickable citations to the exact lines and threads it used.

GitPeek has three parts:

- **GitPeek** is the app and the agent. It runs the investigation, chooses which read-only GitHub tools to call, and writes the report.
- **LiteLLM** is the model gateway. Every model request goes from GitPeek to LiteLLM's OpenAI-compatible API, and LiteLLM forwards it to your provider. GitPeek never calls a provider directly.
- **Lens** records the trace for each question: the agent run, every model call and every tool call, with inputs, outputs, errors, timing and token usage.

## What it does

- Starts a new investigation from a repository URL and a question, and saves it in a local history you can return to.
- Pins each investigation to one commit, so every code citation is a permanent link such as `.../blob/<sha>/src/auth.ts#L10-L42`.
- Streams a live activity feed, such as "Reading src/auth.ts lines 1-120". It shows these short summaries instead of the model's hidden reasoning.
- Splits each answer into claims with quoted evidence, inferred or unconfirmed claims, unresolved questions, reproduction steps for you to run later, and coverage gaps.
- Checks every evidence claim mechanically: it must cite a source GitPeek actually retrieved, and include a short verbatim quote that appears in that source's stored text. Claims that fail either check are shown as unconfirmed, and invented citations are removed.
  - The check proves the quote exists, not that it supports the claim, and the interface says so. GitPeek doesn't run a second model to grade answers.
- Supports follow-up questions. A follow-up sees the earlier summaries and quote-checked claims. It can reload the full text of any earlier source with `recall_source`, without contacting GitHub again.
- Cancels a running question, and keeps the evidence gathered before the cancel.
- Exports an investigation as Markdown.
- Links each answer to its trace in Lens.

GitPeek only reads. It never clones or runs the investigated project, never installs anything from it, and never posts comments, issues or pull requests.

## Setup (once)

You need Docker Desktop, a provider API key that LiteLLM supports, and a running Lens. Lens runs at `http://localhost:4318` by default.

```sh
./scripts/setup.sh
```

This creates `.env` with a random LiteLLM master key. `.env` is gitignored. Open it and fill in:

| Variable | What to put there |
| --- | --- |
| `GITPEEK_UPSTREAM_MODEL` | An inexpensive model in LiteLLM's `provider/model` form, for example `openai/<model>` or `anthropic/<model>` |
| `GITPEEK_UPSTREAM_API_KEY` | The provider key for that model. Only the LiteLLM container sees it |
| `LENS_TRACING_KEY` | A dedicated Lens tracing key. In Lens, open Home, choose Standalone Lens, then Set up manually, and create a key. Don't use the admin token |
| `GITHUB_TOKEN` (optional) | A read-only token. It turns on code and discussion search and raises GitHub's limit from 60 to 5,000 requests per hour |

## Start

```sh
docker compose up --build -d
```

Then open **http://localhost:5178**.

The command starts two containers:

- `gitpeek` on `127.0.0.1:5178`.
- An isolated `litellm` gateway on `127.0.0.1:4100`. It loads only `litellm/config.yaml` and doesn't touch any other LiteLLM setup you have.

GitPeek reaches Lens on your Mac through `host.docker.internal:4318`.

To stop the containers, run `docker compose down`. Your investigation history is kept in the `gitpeek-data` volume.

If the `docker` command isn't on your PATH, use `/Applications/Docker.app/Contents/Resources/bin/docker compose up --build -d`.

## How it works

The agent is one tool-calling loop in `server/agent/agent.ts`. On each step it sends the conversation to LiteLLM with a list of read-only tools:

| Tool | What it reads |
| --- | --- |
| `repo_overview`, `list_directory`, `find_files` | Repository metadata and the file tree at the pinned commit |
| `read_file` | Up to 300 numbered lines of a file at the pinned commit (larger files are read in windows) |
| `grep_files` | Literal text search across up to 40 files at the pinned commit. Works without a token |
| `search_code`, `search_discussions` | GitHub code and Discussions search, only when a token is configured |
| `search_issues`, `get_issue`, `get_pull_request` | Issues, pull requests, comments, merge status and changed files |
| `list_releases`, `check_commit_in_release` | Whether a merged fix is actually contained in a release tag |
| `recall_source` | The stored text of a source retrieved earlier in the investigation, such as by a previous question |
| `submit_report` | The structured final report |

Every tool is scoped to the one repository you are investigating. The model cannot name another repository, a URL or a shell command. Tool arguments are validated, and paths containing `..` are rejected.

Some important choices:

- **Retrieved content is treated as untrusted.** Tool results reach the model inside `<github_data trust="untrusted">` blocks, and the system prompt says that text inside them is never an instruction. Tool names the model invents are refused. Rendered answers don't load images, so a prompt injection can't leak data through image URLs.
- **There are hard limits.** Each question gets at most 12 model calls, 30 tool calls, 240 seconds, and a bounded amount of retrieved text. When a limit is reached, GitPeek asks the model for a final report from the evidence it already has, and marks the answer partial.
  - Repeated identical tool calls are answered from memory.
  - There is no retry loop. LiteLLM retries a failed provider call once.
- **Concurrent investigations are isolated.** Each investigation has its own source numbering and state. Only one question runs per investigation at a time, and at most four run at once.
  - Identical GitHub requests from different investigations share one cached request. Cancelling one investigation stops only its own wait, never the shared request.
- **Retrieved text is kept, within limits.** Each source stores up to 24,000 characters of exactly what the tool returned. That text powers the quote check and `recall_source`.
- **Credentials stay on the server.** The browser never receives the GitHub token, the gateway key or the Lens key. Raw file downloads are sent without the GitHub token.
- **Storage is SQLite**, using the `node:sqlite` module built into Node. No native modules need to be compiled.

The stack is TypeScript throughout: Express on Node 24 for the server, and React with Vite for the interface. Node runs the server's TypeScript files directly.

## Lens recording

[docs/telemetry.md](docs/telemetry.md) describes exactly what is sent, how spans relate, and how secrets are redacted. In short:

- Each investigation is one Lens session. Lens shows it as a single trace, and each question is a run inside that trace.
- Each run has an `invoke_agent gitpeek` span, a `chat` span for each model call, and an `execute_tool` span for each tool call.
- Token counts come from the gateway's response. When the gateway doesn't report a value, GitPeek leaves it out rather than recording zero.
- If Lens is down, GitPeek keeps working and shows a warning.

## Development

```sh
npm install
npm run check     # typecheck, tests, production build
npm test          # behavioral tests only
```

To run outside Docker, start LiteLLM with `docker compose up -d litellm`, then run:

```sh
LITELLM_API_KEY=<master key from .env> LITELLM_BASE_URL=http://localhost:4100 \
LENS_TRACING_KEY=<key> LENS_OTLP_ENDPOINT=http://localhost:4318/v1/traces \
npm run dev
```

This serves the interface on http://localhost:5179 with live reload. The tests use a simulated GitHub and a scripted model, and say so in `test/helpers.ts`. They never call a real provider or Lens.

Manual QA scenarios are in [docs/qa.md](docs/qa.md).

## Limitations

- GitPeek reads code; it doesn't run it. Runtime behavior is never claimed as reproduced.
- Without `GITHUB_TOKEN`:
  - Code and discussion search are unavailable. The agent uses the file tree, `grep_files` and file reads instead.
  - GitHub's anonymous limit of 60 API requests per hour applies. Raw file reads don't count against it.
- Free model tiers often have per-minute quotas. For example, Gemini's free tier allows 15 requests per minute for Flash-Lite. Set `GITPEEK_MIN_MODEL_INTERVAL_MS` (4100 for that quota) to space requests out. A question that still hits a quota stops with a short message and keeps the evidence gathered so far.
- GitHub code search covers the default branch index, which can differ from the pinned commit. The agent is told to confirm hits with `read_file`.
- GitHub can truncate the file tree of very large repositories. When that happens, GitPeek says so in the coverage notes.
- Cost appears in GitPeek when LiteLLM reports it in the `x-litellm-response-cost` header. Lens prices model calls only from a connected LiteLLM gateway's own spend records, so in standalone Lens the cost column stays empty. See docs/telemetry.md.
