# local-git-reviewer (agent carrot)

Automated PR reviewer for Bitbucket Server / Data Center, Bitbucket Cloud and Forgejo. Reviews code with AI and applies fixes on request. Configured per-repo via `.carrot.jsonc`.


``` 
CAUTION
THIS IS VIBED
Don't expect the quality in the code our company (chax.at) would usually deliver. This is vibed with love, but still vibed.
However, it works really well, so feel free to use and change it on your behalf.
```


_This README was last audited for accuracy against commit `6646234` — env vars, config, deploy, and workflow docs were checked line-by-line against the code as of that commit. If it's been a while, `git log 6646234..HEAD` shows what may have drifted since._

## What it does

1. **PR code review** — AI reviews every new PR and posts inline comments (severity, file, line)
2. **Mention commands** — `@carrot` in PR comments to request fixes, reverts, re-reviews, or ask questions
3. **Jira tickets** — assign a ticket to the bot's Jira user and it implements the ticket with pi on a `feature/KEY-123-slug` branch, opens a PR, reports on the ticket, and assigns it back

## Prerequisites

- Node.js (v24+)
- Git
- Docker (for isolated AI review containers)
- Bitbucket Server / Data Center instance, a Bitbucket Cloud workspace, OR a Forgejo instance

## Setup

```bash
npm ci
cp .env.sample .env
# Fill in credentials (see below)
```

### Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `BITBUCKET_PAT` | For Server | Bitbucket personal access token (repo read+write) |
| `MODEL1_API_KEY` | For PR review & fixes | API key for Model 1. Serves both the validator and (when `MODEL1_REVIEW=true`) the pi review pass — forwarded to pi under the provider's key env var automatically. |
| `MODEL1_API_BASE` | For PR review & fixes | OpenAI-compatible `chat/completions` base URL used by the validator (e.g. `https://api.openai.com/v1`). The review pass routes by `MODEL1_PROVIDER` and uses pi's built-in base for non-Azure providers — see [Endpoint compatibility](#endpoint-compatibility). |
| `MODEL1_MODEL` | For PR review & fixes | Model name |
| `MODEL1_NAME` | Optional | Display name in review comments |
| `MODEL1_AUTH_HEADER` | Optional | Custom auth header name (e.g. `api-key` for Azure) |
| `MODEL1_SUPPORTS_STRUCTURED_OUTPUT` | Optional | Set `false` if the model does not support `json_schema` response format (defaults to `true`) |
| `MODEL1_MAX_TOKEN_PARAM` | Optional | Token limit param name (e.g. `max_tokens` or `max_completion_tokens`) |
| `MODEL1_INPUT_COST` | Optional | Cost per 1M input tokens (for cost tracking in review comments) |
| `MODEL1_OUTPUT_COST` | Optional | Cost per 1M output tokens |
| `MODEL1_REVIEW` | Optional | Set `true` to run the review pass (Docker pi-runner) with this model; the first review-enabled model also handles fix/propose/lint |
| `MODEL1_ROLES` | Optional | Review personas this model runs, comma-separated (e.g. `security,correctness`). The model runs the review pass **once per role**, each with a role-focused prompt. Allowed: `correctness`, `security`, `readability`, `generic` (all-round), `vegetable-police` (guideline compliance; auto-skipped for repos without guideline files), `ai-generated-code` (hunts bugs typical of LLM-authored code: hallucinated APIs, tests that mirror the implementation instead of checking behavior, confident-looking-but-wrong logic). Default: `generic`. If no review model covers `correctness` or `generic`, the bot starts with a warning (valid for specialized deployments). See [Review personas](#review-personas-roles). |
| `MODEL1_VALIDATE` | Optional | Set `false` to exclude this model from the validator pool (defaults to `true`). Use for review-only deployments whose endpoint doesn't speak `/chat/completions` — e.g. Azure responses-API codex models — so the bot doesn't try to vote with them and 400. Keep at least one validator: without one, every fix, autofix and ticket change is dropped unchecked. |
| `MODEL1_PROVIDER` | When `MODEL1_REVIEW=true` | pi-runner provider — must match the model. Supported: `anthropic`, `google` (Gemini), `google-vertex`, `openai`, `azure`, `openrouter`, `xai`, `deepseek`, `mistral`, `groq`, `meta`. The key is forwarded to pi under that provider's env var (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …). Defaults to `azure` — a Claude/Gemini model left on that default returns a 404. The old pi name `azure-openai-responses` still works and means `azure`. |
| `MODEL1_DOCKER_IMAGE` | When `MODEL1_REVIEW=true` | Docker image for the pi-runner container (e.g. `lgr-pi-runner:latest`) |
| `MODEL1_TIMEOUT_MS` | When `MODEL1_REVIEW=true` | Timeout in milliseconds for the pi-runner container |
| `MODEL2_*` … `MODEL5_*` | Optional | Same fields for Model 2, 3, 4, and 5 |
| `REVIEW_MAX_DIFF_LINES` | Optional | Diffs larger than this line count are skipped (default: 5000) |
| `REVIEW_MAX_FILE_LINES` | Optional | Files larger than this line count are skipped in review (default: 1000) |
| `REVIEW_MAX_INFO_TOKENS` | Optional | Token budget for the info-gatherer's added context (DTOs / symbol matches). Roughly 4 chars per token. Set `0` to disable info-gathering. Default: 8000. |
| `REVIEW_MAX_EXPLORATION_TOKENS` | Optional | Token budget for the pre-review context exploration pass (agentic loop, ≤ 3 rounds) whose result is attached as `context.md` to every reviewer run. Roughly 4 chars per token. Every reviewer run's input grows by up to this budget, so cost scales with the run count. Set `0` to disable exploration. Default: 50000. |
| `REVIEW_MAX_VALIDATORS` | Optional | Cap on the number of validators that vote per PR. If more validator-enabled models are configured, a random subset of this size is picked per PR and reused across round 1, round 2, suggestion votes, and fix-prompt drafting. Set `0` for no cap. Default: 2. |
| `REVIEW_SKIP_MARKERS` | Optional | Comma-separated texts. A PR whose title or description contains one of them (case-insensitive) gets no auto-review and no comment. For merge PRs such as main → release. Default: `main to release merge,master to release merge`. |
| `REVIEW_MAX_AUTO_REVIEW_COMMITS` | Optional | A PR with more commits than this gets one comment instead of an auto-review; `@carrot review` still starts a review. Set `0` to turn the rule off. Default: 100. |
| `REVIEW_SECURITY_SCANNERS_ENABLED` | Optional | Set `true` to run Semgrep (SAST) + gitleaks (secrets) against the PR's changes before review, attached as `scanner-findings.md` to security/generic persona runs. Default: `false`. |
| `REVIEW_JUDGE_MODEL_SLOT` | Optional | Pins one model (`1`-`5`, matching `MODELn_*`) as the round-2 judge for contested findings (see [Multi-model review and validation](#multi-model-review-and-validation)). Must be a `MODELn_VALIDATE=true` model. `0` (default) uses whichever validator lands first in the per-PR random subset. |
| `REVIEW_ALWAYS_JUDGE` | Optional | Set `true` to send every finding round 1 didn't unanimously reject through the round-2 judge, not just split votes. Default: `false`. |
| `REVIEW_AUX_MODEL_SLOT` | Optional | Pins one model (`1`-`5`) to run the info-gatherer, context-explorer, and dedup passes — e.g. an unreliable local model. `0` (default) uses the first available validator. |
| `REVIEW_AUX_FALLBACK_MODEL_SLOT` | Optional | Pins a fallback model, tried automatically when `REVIEW_AUX_MODEL_SLOT`'s model fails a call. `0` (default) means no fallback. |
| `REVIEW_AUX_MAX_CONCURRENCY` | Optional | Cap on concurrent info-gather/dedup calls (one per file, otherwise unbounded). Lower it if the aux model is a local server that can't serve many requests at once — unbounded fan-out on a large PR will queue and time out every request. Default: 4. |
| `IMPLEMENT_MODEL_SLOT` | Optional | Pins one review-enabled model (`1`-`5`, `MODELn_REVIEW=true`) to run pi for Jira ticket implementation (see [Flow 4](#flow-4-jira-tickets)). `0` (default) uses the first review-enabled model. |

### Jira (optional: ticket context and ticket implementation)

When configured, each review resolves the PR's originating Jira ticket — the key is parsed from the source branch name, then the PR title, then the PR description (first hit wins) — and attaches its summary, description, and the 10 most recent comments to every reviewer run inside `pr-context.md`, alongside the PR title/description. The discussion is included because that is where scope is renegotiated after the description was written ("we decided not to do X", "also needs Y"); reviewers are told to prefer it over the description where the two disagree. Comments are flattened from plain text or ADF, capped at 800 chars each and 4 KB for the section, and rendered oldest-first. Reading is the only operation performed; failures (Jira down, key not found) cost nothing but the ticket section.

| Variable | Required | Description |
|----------|----------|-------------|
| `JIRA_BASE_URL` | Optional | e.g. `https://yourcompany.atlassian.net`. Empty disables the integration. |
| `JIRA_EMAIL` | Cloud only | Set together with an API token → Basic auth (`email:token`). Leave empty on Server/Data Center to use Bearer PAT auth instead. |
| `JIRA_API_TOKEN` | With base URL | Cloud API token or Server/DC personal access token. |
| `JIRA_PROJECT_KEYS` | Optional | Comma-separated allowlist of project keys (e.g. `ABC,CORE`). Without it any `KEY-123`-shaped string matches, with well-known non-tickets (`ISO-8601`, `SHA-256`, `RFC-…`, `CVE-…`) ignored. Set it if you see false matches. |

For ticket implementation (Flow 4) the token additionally needs write access: add comments, edit the assignee, and (when `jiraDoneTransition` is set) transition issues. On Cloud that is the `write:jira-work` scope; on Server/DC the bot user needs Edit Issues, Assign Issues, Add Comments, and Transition Issues in the project's permission scheme. The bot user is whoever the token belongs to — assigning a ticket to that user is the trigger.

### Private Docker registry (optional)

A repo's `dockerImage` (see [Configuring repositories](#configuring-repositories)) can come from a private registry. Set these variables and the bot runs `docker login` once at startup; the Docker CLI then sends the login with every `docker build` and `docker run`, so the `dind` daemon can pull the image. One registry is supported. A local `npm start` outside Docker logs in with your own Docker config (`~/.docker/config.json`).

| Variable | Required | Description |
|----------|----------|-------------|
| `DOCKER_REGISTRY_HOST` | Optional | Registry host, e.g. `oci.example.com`. Empty disables the login. |
| `DOCKER_REGISTRY_USERNAME` | With host | User of a pull-only account (or the user name the registry wants for an API key). |
| `DOCKER_REGISTRY_PASSWORD` | With host | Password or API key. Goes to `docker login` on stdin, never on the command line. |

A partial set (for example a host without a password) logs a warning and skips the login. A failed login logs an error and the bot keeps running; reviews of repos with public images are not affected. The bot does not try the login again: after you fix the credentials or the registry, restart the bot.

### Bitbucket Cloud (alternative to Server)

To run against bitbucket.org instead of (or alongside) a Server instance, fill in the Cloud-specific variables.

Bitbucket Cloud supports two credential styles. **Workspace/Repo Access Tokens** (Bearer auth) are the cleanest fit but require a Premium plan. **Scoped Atlassian API tokens** (Basic auth with `email:token`) work on any plan and are the practical default — create one at `id.atlassian.com` → Security → API tokens, signed in as the bot's Atlassian account, with at least the `read:repository:bitbucket`, `write:repository:bitbucket`, `read:pullrequest:bitbucket`, `write:pullrequest:bitbucket`, `read:account`, and `read:user:bitbucket` scopes.

| Variable | Required | Description |
|----------|----------|-------------|
| `BITBUCKET_CLOUD_WORKSPACE` | For Cloud | Workspace slug, e.g. `your-workspace` (the segment between `bitbucket.org/` and the repo name) |
| `BITBUCKET_CLOUD_ACCESS_TOKEN` | For Cloud | Either a Workspace/Repo Access Token (Premium-only) or a scoped Atlassian API token |
| `BITBUCKET_CLOUD_BOT_USERNAME` | For Cloud | Bot account's `account_id` (e.g. `712020:abcd-1234-...`). Used to recognise the bot's own comments and skip them. Find it via the curl probe below. |
| `BITBUCKET_CLOUD_BOT_EMAIL` | When using an Atlassian API token | Atlassian account email of the bot user. Switches the bot to Basic auth (`email:token` for REST, `x-bitbucket-api-token-auth:token` for git over HTTPS). Leave empty when using a Workspace Access Token — Bearer is the default in that case. |

To find the bot's `account_id`, run (substitute the email + token used in the bot's `.env`):

```bash
curl -s -u "$BITBUCKET_CLOUD_BOT_EMAIL:$BITBUCKET_CLOUD_ACCESS_TOKEN" https://api.bitbucket.org/2.0/user | jq -r .account_id
```

(For Workspace Access Tokens, use `-H "Authorization: Bearer $BITBUCKET_CLOUD_ACCESS_TOKEN"` instead of `-u`.)

The Cloud bot polls every repository in the workspace. Discovery is automatic — no per-repo configuration. The `.carrot.jsonc` file in each repo's default branch still gates whether the bot acts on it, exactly as on Server.

### Forgejo (third provider)

To run against a Forgejo instance (for example `https://forgejo.example.com`), use `npm run start:forgejo` (Docker: `docker-compose.forge.yml`) and fill in:

| Variable | Required | Description |
|----------|----------|-------------|
| `FORGEJO_BASE_URL` | For Forgejo | Instance URL, e.g. `https://forgejo.example.com`. A sub-path is allowed. |
| `FORGEJO_TOKEN` | For Forgejo | Access token of the bot user. Scopes: `read:user`, `read:organization`, `write:repository`, `write:issue`. |
| `FORGEJO_BOT_USERNAME` | For Forgejo | Login of the bot user. carrot recognises its own comments by this login, so use a dedicated bot user, not a person's account. |

The bot polls every repository it can see that is not archived, not a mirror, not empty (no commits) and has pull requests turned on: all repos of the orgs it belongs to and repos shared with it. `.carrot.jsonc` in each repo's default branch still gates whether the bot acts on it.

Do not make the bot user a site admin: Forgejo shows admins other users' pending reviews.

Repo setting: enable **Settings → Repository → "Delete pull request branch after merge by default"** in every repo that uses carrot. Forgejo cannot set this per PR, so carrot's fix, revert and ticket branches otherwise stay after merge. carrot never changes repo settings; it logs one warning per repo when the setting is off.

How Forgejo differs from Bitbucket for carrot:

- **One review per finding.** Forgejo accepts code comments only inside a review, so every inline finding is posted as its own small "comment" review. The PR timeline shows several "carrot reviewed" entries.
- **Suggestions are not applicable.** Forgejo has no "apply suggestion" button. carrot labels the block "**Suggested change** (apply by hand)".
- **Replies.** A reply to a code comment goes into the same conversation. A reply to a general comment is a new general comment that quotes the first line of the comment it answers. The quote shows the author in bold and does not re-ping anyone.
- **Review summaries are not read.** `@carrot` written only in the summary text of a review (the box shown when you submit a review) is not seen. Write it as a code comment or a general comment.

### Running several providers side-by-side

Use the dedicated scripts in separate processes, and give each instance its
own state directory via `DATA_DIR` (default: `./data`). All instances hold the
whole state file in memory and rewrite it on every save, so sharing one
`data/state.json` silently clobbers the other instance's review markers, retry
counters, and mention watermarks. Pass `DATA_DIR` per process — setting it in
the shared `.env` would give both instances the same value again:

```bash
npm run start:server                        # talks to BITBUCKET_*, uses ./data
DATA_DIR=./data-cloud npm run start:cloud   # talks to BITBUCKET_CLOUD_*, uses ./data-cloud
DATA_DIR=./data-forge npm run start:forgejo # talks to FORGEJO_*, uses ./data-forge
```

The default `npm run start` / `npm run start:production` / `npm run start:development` continue to point at the Server entrypoint for back-compat.

## Running

```bash
# Development (watch mode, debug logs enabled)
npm run start:development

# Production
npm run build && npm run start:production
```

### Docker

```bash
docker compose build
docker compose up -d
```

The `docker-compose.yml` includes an `init-perms` service that fixes `data/`, `repos/`, and `tmp/` ownership. If switching between local dev and Docker:

```bash
./tools/fix-data-perms.sh docker   # before docker compose up
./tools/fix-data-perms.sh local    # before npm run start
```

**How pi runs from inside the container.** The bot starts pi (and the repo lint step) with `docker run` and builds the `lgr-pi-runner` image with `docker build`. It never uses the host's Docker daemon for that: the compose stack has a **Docker-in-Docker** service (`dind`) that is the bot's private daemon, reached over the compose network via `DOCKER_HOST=tcp://dind:2375`. The app image ships the Docker CLI for this. Consequences:

- **Everything stays in the instance directory.** `dind` stores its images in `./docker`, next to `./data`, `./repos` and `./tmp`. Nothing lands under `/var/lib/docker` on the host, and the host user needs no docker group, no packages and no root. `dind` runs `privileged`, which Docker-in-Docker requires; its port is not published.
- **Same paths in three places.** The `dind` daemon resolves every `-v <path>` of a pi run inside *its* container, so the repo clones and the bot's temp workspaces must have the same absolute path on the host, in the bot container and in the `dind` container. `docker-compose.yml` mounts `${PWD}/repos` and `${PWD}/tmp` into both containers at identical paths and points the bot at them via `WORK_DIR` and `TMPDIR`. Run `docker compose` from the instance directory, because `${PWD}` is that directory.
- **Per-instance temp root.** The bot scopes its temp dirs by process id. Two instances on one host both run their bot as pid 1, so each instance needs its own `tmp/` — which the `${PWD}/tmp` mount gives it.
- **pi version.** The runner images install the pi version in `PI_VERSION` (`src/reviewer/pi-runner-image.ts`), not the latest release. To update pi, check the release for changed CLI flags, provider IDs and JSON events, run a test review, then change `PI_VERSION`.
- **Disk.** Budget for the `./docker` directory: the `lgr-pi-runner` image (one per `PI_VERSION`), one derived image per repo `dockerImage` and revision of `tools/pi-runner.Dockerfile`, and the base images they pull. Old pi-runner tags are not pruned automatically.

To run a Cloud bot alongside (or instead of) the Server bot, use `docker-compose.cloud.yml` as an override on top of the base file — it swaps in the cloud entrypoint (`main-cloud.js`):

```bash
docker compose -f docker-compose.yml -f docker-compose.cloud.yml up -d
```

Production runs this as **two separate deployments** from the same images — a `cloud` instance and a `forge` instance, each with its own directory (and so its own `data/`/`repos/`), the cloud one adding the override above and the forge one adding `docker-compose.forge.yml`. See `.forgejo/workflows/deploy.yml` for exactly how (it deploys both on every push to `main`).

The `forge` instance works the same way with `docker-compose.forge.yml`. Before its first deploy, create `${DEPLOY_PATH}/forge/` on the host with its own `.env` (the `FORGEJO_*`, model and Jira variables) and empty `data/`, `repos/`, `tmp/` and `docker/` directories; otherwise the `forge` deploy leg fails.

### Reset state

```bash
npm run reset:all          # Clear all PR state (re-review all PRs)
npm run reset:pr           # Clear all PR state (re-review all PRs)
npm run reset:pr -- 707    # Clear state for PR #707 only
```

## Build commands

### Local development

```bash
npm run start:development
```

### Build server (CI)

```bash
npm ci --include=dev
npm run ci:lint
npm run ci:typecheck
npm run ci:stylecheck
npm run ci:build
npm run ci:test
```

## Testing

```bash
npm test              # Single run
npm run test:watch    # Watch mode
npm run ci:test       # CI (same as npm test)
```

42 test files via Vitest.

## Pushing changes

### Pre-push hook (Windows / WSL note)

A husky `pre-push` hook runs `lint`, `ci:audit`, and `ci:test` before every push, so
**run `git push` from a shell where Node.js is on `PATH` — inside WSL/Linux, not a Windows Git client.**
Pushing from a Windows tool against a `\\wsl.localhost\...` path fails with
`'eslint' is not recognized` because `cmd.exe` cannot use UNC paths. To skip the
hook for a one-off push, add `--no-verify`.

---

## Architecture

A single polling loop runs on a configurable interval (default: 5 minutes). Each cycle does PR work for all repos sequentially, so the persistent per-repo clone in `repos/` is never written by two flows at once.

```
┌────────────────────────────────────────────────┐
│            Poll cycle (single timer)           │
│                                                │
│  Ticket phase (TicketService)                  │
│     - Query Jira for tickets assigned to bot   │
│     - Implement with pi, validate, open PR     │
│     - Comment on ticket, assign back           │
│                                                │
│  PR phase (PollerService)                      │
│     - Discover repos                           │
│     - Check PRs                                │
│     - Detect @mentions                         │
│     - Run AI review                            │
│     - Apply fixes / post comments              │
└────────────────────────────────────────────────┘
                       │
        ┌──────────────▼─────────────┐
        │  Bitbucket Server / Cloud  │
        │       (REST + Git)         │
        └────────────────────────────┘
```

### Key source files

| File | Purpose |
|------|---------|
| `src/main-server.ts` | Entry point for `npm run start:server` (Bitbucket Server) |
| `src/main-cloud.ts` | Entry point for `npm run start:cloud` (Bitbucket Cloud) |
| `src/bootstrap.ts` | Shared service wiring used by both entrypoints |
| `src/provider/provider.ts` | `IGitProvider` interface + neutral types |
| `src/poller/poller.service.ts` | PR polling loop, mention detection, command dispatch |
| `src/poller/state.service.ts` | PR state persistence (`data/state.json`) |
| `src/poller/mention-router.ts` | LLM-based natural language command routing |
| `src/poller/mention-executor.ts` | Mention tool execution |
| `src/poller/mention-context.ts` | Context building around mentions |
| `src/reviewer/reviewer.service.ts` | AI review orchestration, fix/autofix/revert |
| `src/reviewer/pi.service.ts` | Docker container management for pi coding agent |
| `src/reviewer/git.service.ts` | Clone, fetch, diff, push operations |
| `src/reviewer/multi-model-validator.ts` | Council validation of findings, suggestions, and fixes (2-round voting) |
| `src/reviewer/finding-deduplicator.ts` | Single-LLM pass that merges same-run duplicate findings before the council |
| `src/reviewer/info-gatherer.ts` | Per-file context expansion (extra files / symbol search) for validators |
| `src/reviewer/context-explorer.ts` | Pre-review agentic exploration pass; produces the `context.md` shared by all reviewer runs |
| `src/reviewer/pr-context.ts` | Assembles `pr-context.md` (PR title/description + Jira ticket) for reviewer runs |
| `src/reviewer/fix-loop.ts` | Council fix-validation loop and lint helper shared by PR fixes and ticket runs |
| `src/jira/jira.service.ts` | Jira client: ticket read for review context, plus search/comment/assign/transition for Flow 4 |
| `src/jira/jira-identity.ts` | Jira user identity, mention detection, assignment history parsing |
| `src/tickets/ticket.service.ts` | Flow 4: Jira tickets assigned to the bot → pi implementation → PR → hand-back |
| `src/tickets/ticket-mode.ts` | Fresh / continue / skip decision from mentions and assignment time |
| `src/tickets/ticket-repo-map.ts` | Jira project key → repo map from `.carrot.jsonc`, LLM repo picker for ambiguous keys |
| `src/tickets/ticket-branch.ts` | `feature/KEY-123-slug` naming and existing-branch lookup |
| `src/tickets/ticket-prompt.ts` | Builds `ticket.md` for the pi implementation run |
| `src/reviewer/llm-client.ts` | OpenAI-compatible API wrapper |
| `src/reviewer/llm-schemas.ts` | Zod schemas for structured LLM outputs |
| `src/reviewer/diff.utils.ts` | Diff splitting, filtering, batching |
| `src/provider/bitbucket-server/server.client.ts` | Bitbucket Server REST API wrapper with retry + timeout |
| `src/provider/bitbucket-cloud/cloud.client.ts` | Bitbucket Cloud REST API wrapper |
| `src/config/carrot-config.service.ts` | `.carrot.jsonc` discovery and parsing |
| `src/constants.ts` | Bot branch prefixes, identity helpers |
| `src/instrumentation/` | OpenTelemetry setup, tail sampling, metrics, root spans |

---

## Configuring repositories

Commit a `.carrot.jsonc` file to the repo's **default branch**. The bot discovers repos dynamically each cycle.

### Minimal (review only)

```jsonc
{
  "prReview": true
}
```

### Full reference

```jsonc
{
  // Enable PR code review. Default: false
  "prReview": true,

  // Post validator-approved code suggestions on inline review comments. Default: true
  "suggestCodeFixes": true,

  // Docker image used for AI review + fix containers.
  // Use this to match your repo's Node version. Default: node:lts-slim
  // Examples: "node:22-slim", "node:24-slim"
  "dockerImage": "node:24-slim",

  // Files to read for code standards/rules (from target branch).
  // Default: ["CLAUDE.md", "AGENTS.md"] (+ lowercase variants)
  "rulesFiles": ["CLAUDE.md", "AGENTS.md", "CODING_STANDARDS.md"],

  // Include LLM-generated fix prompts in review summaries and rejection comments.
  // Costs extra tokens per review. Default: false
  "generateFixPrompts": true,

  // Jira project keys whose tickets this repo implements when assigned to the bot (Flow 4).
  // Default: none (ticket implementation off for this repo)
  "jiraProjects": ["ABC", "CORE"],

  // Jira transition to apply after a successful ticket run, matched by name. Default: none
  "jiraDoneTransition": "In Review"
}
```

<details>
<summary>Generate config with an LLM (click to expand prompt)</summary>

```
Generate a `.carrot.jsonc` config file for my repository.

First, look at my repo structure to understand it:
- Look for existing code standards files (CLAUDE.md, AGENTS.md, CODING_STANDARDS.md, etc.)
- Check the Node.js version in package.json engines or .nvmrc (to pick the right `dockerImage`)

Here is the full schema with defaults:

interface ICarrotConfig {
  prReview: boolean;               // AI code review on new PRs. Default: false
  dockerImage?: string;            // For AI review containers. Default: node:lts-slim
  rulesFiles?: string[];           // Code standards files from target branch. Default: ["CLAUDE.md", "AGENTS.md"]
  generateFixPrompts?: boolean;    // LLM fix prompts in summaries. Default: false
  suggestCodeFixes?: boolean;      // Inline code suggestions on review comments. Default: true
  jiraProjects?: string[];         // Jira project keys this repo implements (Flow 4). Default: none
  jiraDoneTransition?: string;     // Jira transition after a ticket run. Default: none
}

Output valid JSONC. Only include fields I need — omit anything that matches the defaults.
The file must be named `.carrot.jsonc` and committed to the repo's default branch.
```

</details>

---

## Flows in detail

### Flow 1: Automatic PR review

**Trigger:** New PR seen for the first time (not yet successfully reviewed). On failure the review is retried next cycle, **at most 3 attempts**, then auto-review gives up for that PR (the failure comment stays visible; an explicit `@carrot` mention still triggers a review). The bot saves each attempt before the review starts, so an attempt also counts when the process dies during the review (for example out of memory). Such an attempt posts no failure comment; the bot log shows a warning when auto-review gives up. After a successful review, subsequent reviews also require an explicit `@carrot` mention.

```
PR Poller cycle
└─ For each repo with .carrot.jsonc (prReview: true):
   └─ For each open PR (not draft, not bot-branch):
      └─ If not yet reviewed (and < 3 failed attempts):
         ├─ Clone/fetch repo
         ├─ Get diff (origin/target...origin/source)
         ├─ Load code standards (CLAUDE.md / AGENTS.md from target branch)
         ├─ Run review pi-runners (existing comments shown as context)
         ├─ Same-run dedup (single LLM pass, per file)
         ├─ Info-gather per finding-file, then council validation (2 rounds)
         ├─ Propose + council-validate code suggestions
         ├─ Post inline comments (best-effort): concern / suggestion / note
         └─ Post top-level summary comment with token/cost footer
```

See [End-to-end review workflow](#end-to-end-review-workflow) for the full stage-by-stage detail.

**Decision gates:**
- `.carrot.jsonc` must exist with `prReview: true` **OR** the bot is explicitly listed as the PR's reviewer (a Bitbucket-native signal) — a repo with no `.carrot.jsonc` at all still gets that one PR auto-reviewed with built-in defaults, but never gets mention dispatch (that needs config this repo never supplied)
- PR must not be a draft
- PR must not be a merge of the main branch into another branch (e.g. main → release): the source branch is not `main` or `master`, and the title and description contain none of the `REVIEW_SKIP_MARKERS` texts. Such a PR is skipped without a comment
- PR must not have more than `REVIEW_MAX_AUTO_REVIEW_COMMITS` commits (default 100). Such a PR gets one comment that says a mention (`@carrot review`) starts a review. This gate does not apply in a repo with no `.carrot.jsonc`, because mentions are not handled there
- PR branch must not start with `carrot/` (bot-created)
- PR must not have been successfully reviewed before (and fewer than 3 failed auto-review attempts)

On the final failed attempt, the failure comment gets an LLM-written plain-language explanation of what likely went wrong (when a failure-explainer model is configured — see `REVIEW_AUX_MODEL_SLOT`), instead of just the raw error.

### Flow 2: Mention commands (`@carrot`)

**Trigger:** Comment or reply containing `@carrot` in a PR — **including on draft PRs** (only auto-review waits for a PR to leave draft; a mention works immediately).

Tag `@carrot` in any PR comment. The bot understands natural language — no keywords needed. An LLM reads your message in context (the code, the thread, previous review findings) and decides the best action:

| What you can do | Example |
|----------------|---------|
| Ask for a code fix | "@carrot fix the null check on line 42" |
| Fix all review findings | "@carrot autofix everything" |
| Revert a change | "@carrot revert the last commit" |
| Re-run review | "@carrot review this again" |
| Ask a question | "@carrot why did you flag line 42?" |
| Have a conversation | "@carrot I disagree, this is intentional" |

The bot acknowledges with a reaction, routes via LLM, then executes. Fix/autofix/revert create PRs. Questions and conversations get inline replies.

**Detection:**
- Top-level comments: checked if `activity.id > lastActivityId`
- Thread replies: always scanned, deduped by checking for bot-authored child reply
- State backup: `processedMentionIds` array in PR state prevents reprocessing on restart
- Bounded restarts: the bot saves each start of a mention (`mentionAttempts`) before the work starts, and saves a finished mention at once. A mention whose work stops the process (for example out of memory, or a deploy) starts at most 2 times (`MAX_MENTION_ATTEMPTS`). Then the bot replies once that it stopped and marks the mention as processed

**Status feedback on the comment:**
```
User: @carrot fix the null check on line 42
  └─ On it...
  └─ PR #789 (carrot/fix-707-2026-03-23T14-30): Added null check   ← on success
  └─ Failed: Error: ...                                             ← on failure
```

**All fixes create PRs** (never push directly to the source branch):

| Command | Branch pattern | PR targets |
|---------|---------------|------------|
| fix | `carrot/fix-{prId}-{timestamp}` | Source branch of the original PR |
| autofix | `carrot/autofix-{prId}-{timestamp}` | Source branch |
| revert | `carrot/revert-{prId}-{timestamp}` | Source branch |

All fix PRs have `deleteSourceBranchOnMerge` enabled.

### Flow 3: Autofix with lint

**Trigger:** `@carrot autofix` mention on a PR.

```
1. Clone/fetch + reset to source branch
2. Get diff
3. Gather existing review comments (non-bot) as context
4. Run pi fix with review comments as guidance
5. Run lint (npm run ci:lint → ci:stylecheck → lint, first found)
6. If lint fails → run pi fix again targeting only lint errors
7. Create carrot/autofix-{prId}-{ts} branch + PR
```

### Flow 4: Jira tickets

**Trigger:** A Jira ticket is assigned to the bot's Jira user (the account behind `JIRA_API_TOKEN`), and a repo's `.carrot.jsonc` lists the ticket's project key in `jiraProjects`.

The ticket phase runs **before** the PR phase of each poll cycle, so the PR it opens gets its review in the same cycle.

```
Ticket phase
├─ JQL: assignee = currentUser() AND statusCategory != Done      (max 50)
├─ JQL: mentions of the bot on tickets NOT assigned to it         (max 50, last 2 days)
│    └─ one reply: "I only work on tickets that are assigned to me." — no work
└─ For each assigned ticket whose project key a repo claims:
   ├─ Decide mode: new @carrot comment → continue; new assignment → fresh; else skip
   ├─ Branch: feature/KEY-123-<slug of summary, 40 chars>
   │    fresh + branch exists → comment "Mention @carrot to continue", hand back, stop
   ├─ Reset clone to default branch (fresh) or to the branch (continue)
   ├─ pi implement with ticket.md (summary, description, last 10 comments, rules files)
   ├─ Lint + pi lint-fix, then 3-round council validation
   ├─ Safe stop: ticket no longer assigned to the bot → discard, comment, stop
   ├─ Commit "feat(KEY-123): summary", push, open PR to default branch (or comment on the open one)
   └─ Jira comment (branch, PR, summary, cost), assign back to whoever assigned it, optional transition
```

**Rules:**
- The bot works only on tickets assigned to it. **Unassign the ticket to stop it** — it checks again right before pushing.
- The mention query only gets a reply for a ticket whose project key one of this instance's repos claims; a mention on an unclaimed project key gets no reply.
- If the bot cannot re-read the ticket for that check, it does not push, and the run counts as a failed attempt.
- A ticket runs once per assignment. To run again: mention `@carrot` in a ticket comment (continues on the existing branch, comment text becomes an extra instruction) or assign it to the bot again.
- Two repos claiming the same project key: an LLM picks one from the ticket text; if unsure, the bot lists the candidates in a comment and hands the ticket back.
- A failing run is retried next cycle, at most 3 attempts, then the bot comments the error and hands the ticket back.
- Which model implements: `IMPLEMENT_MODEL_SLOT` (a review-enabled model; default: the first one).

**Running several instances (server, cloud, forge) on one host:** all of them query the same Jira. One Jira project key must be claimed by repos of **one** instance only — the bot can not detect a key claimed on more than one, and each of them would run the ticket. This matters during a migration: while a repo exists both on Bitbucket and on Forgejo, keep `jiraProjects` in the `.carrot.jsonc` of only one copy.

**State:** `tickets` map in `data/state.json` (branch, PR, attempts, comment watermark, last run time).

---

## Multi-model review and validation

The bot supports five general-purpose models (`Model1`–`Model5`). Each model is by default a **validator**; setting `MODELn_REVIEW=true` additionally enrolls it in the **review** pool (which runs the Docker pi-runner). The first validator-enabled model also doubles as the **context explorer** (pre-review) and the **info-gatherer**, unless `REVIEW_AUX_MODEL_SLOT` pins a different one. Info-gather and dedup call this model once per file, in parallel, up to `REVIEW_AUX_MAX_CONCURRENCY` (default 4) at a time — lower it if the aux model is a local server that can't serve that many requests at once, or its requests will queue up and time out.

**Every `MODELn_REVIEW=true` model runs on each PR** (see [Review personas](#review-personas-roles) for how each model's roles expand into runs). **Validators** are capped at `REVIEW_MAX_VALIDATORS` (default 2; set `0` for no cap): if more validator-enabled models are configured, a random subset of that size votes per PR — different PRs may see different validators, giving cost-bounded diversity. Within a single PR the picked validator subset is stable: round 1, round 2, suggestion votes, and fix-prompt drafting all see the same validators. Findings the council splits on get a second look from one **judge** model — pinned by `REVIEW_JUDGE_MODEL_SLOT`, or the first available validator by default — which decides using pi's evidence from checking the finding against the real code (see [Stage 8c](#end-to-end-review-workflow)).

### Review personas (roles)

Each review model is assigned one or more **roles** via `MODELn_ROLES` (comma-separated; default `generic`). The model runs the review pass **once per role**, each run carrying a prompt focused on that lens:

| Role | Focus |
|------|-------|
| `correctness` | Logic errors, edge cases, null handling, control flow, race conditions, error handling |
| `security` | Injection, unsafe input, auth/authorization gaps, secret exposure, unsafe deserialization, weak crypto |
| `readability` | Naming, dead code, duplication, unclear intent, code-standard violations |
| `generic` | All-round review (the original single-prompt behavior) |
| `vegetable-police` | Compliance with the repo's own guideline files for agents/reviewers (CLAUDE.md / AGENTS.md / carrot `rulesFiles`, i.e. exactly what `standards.md` carries). Flags every diff change that violates a written rule and cites the rule. **Runs only when the repo actually has guideline files** — with none to enforce, the run is skipped (per PR, logged, no cost). |
| `ai-generated-code` | Bugs typical of LLM-authored code: hallucinated APIs/imports, tests that mirror the implementation instead of checking behavior, confident-looking-but-wrong logic, and overly generic error handling that silently swallows real failures. |

So the number of review pi-runs per PR is the **sum of roles across all review models** — two models with two roles each is four runs. Every review-enabled model runs every PR (there is no reviewer cap), so keep role lists modest to bound cost. Findings are tagged with both the authoring model and the role that produced them, and flow into the same dedup + validation pipeline. At startup the bot validates every role string — unknown or duplicate roles fail fast. If no review model covers `correctness` (an explicit `correctness` role, or any `generic` model) the bot still starts but logs a warning, since a council that can't catch bugs is usually a misconfiguration — running that way deliberately (e.g. a guidelines-only `vegetable-police` deployment) is a supported operator choice.

### End-to-end review workflow

Each PR review walks through nine stages. Every stage is best-effort: if a stage fails or has nothing to do, the pipeline continues with degraded but well-defined behavior.

```
┌──────────────────────────────────────────────────────────────────────┐
│  1. clone/fetch + compute diff; gather PR intent (title/description  │
│     + Jira ticket when configured)                  → pr-context.md  │
│  2. context exploration (agentic loop, ≤3 rounds,                    │
│     steered by the PR intent)                       → context.md     │
│  3. review pass (one run per model × role), each shown the existing  │
│     PR comments + pr-context.md + context.md        → findings[]     │
│  4. fetch whole files (provider API)                → contentByPath  │
│  5. filter findings on files > MaxFileLines         → keptFindings[] │
│  6. same-run dedup (single LLM pass, per file)      → dedupedFnds[]  │
│  7. info-gather PROACTIVE (one LLM call per file)   → ctxByFile      │
│  8. validation (≤MaxValidators, authors deprioritized):              │
│       round 1 (per-file groups, council votes + infoRequest field)   │
│       ├─ unanimous keep        → kept                                │
│       ├─ unanimous reject      → discarded                           │
│       └─ split                 → info-gather FOLLOW-UP (per-file)    │
│                                  → round 2 deliberation              │
│                                  ├─ all reject  → discarded          │
│                                  └─ otherwise   → kept               │
│  9. propose code suggestions + validate (2-round council)            │
│     post inline comments (best-effort) + algorithmic summary         │
└──────────────────────────────────────────────────────────────────────┘
```

**Stage 1 — Clone/fetch + diff + PR intent.** `GitService.cloneOrFetch` ensures the local repo is up to date; `GitService.getDiff` produces a three-dot diff against the merge base. If the diff is empty, the review aborts cleanly with no comment. In parallel with the mechanics, the PR's *intent* is gathered into `pr-context.md`: title + description from the provider, plus — when Jira is configured — the originating ticket's summary, description, and 10 most recent comments (key parsed from branch name, then title, then description; both bodies capped at 4 KB each, the discussion at 800 chars per comment within a 4 KB section). Every part degrades to absent on failure; the blob is fed to the exploration pass and attached to every reviewer run. The prompt marks it explicitly as untrusted description that never overrides review instructions.

**Stage 2 — Context exploration.** The review pass is deliberately diff-only (`--no-tools`, no repo mount), which makes cross-file bugs invisible to it. This stage compensates: a small agentic loop (the first validator model, up to 3 rounds) walks the repository starting from the diff — and steered by the PR intent from stage 1 — proposing `file` / `search` actions, seeing the results, and following leads (callers of changed functions, type definitions, contracts the changed code must uphold). The gathered blocks are assembled into one markdown blob, capped at `REVIEW_MAX_EXPLORATION_TOKENS × 4` chars, and attached as `context.md` to **every** reviewer run — exploration cost is paid once per PR, not once per (model × role). Reviewers stay tool-less and injection-inert. Failure here (or `REVIEW_MAX_EXPLORATION_TOKENS=0`, or no validator) degrades to a plain diff-only review.

**Stage 3 — Review pass.** Every review-enabled model runs the pi-runner inside Docker against the diff and returns its own findings (`{filePath, line, severity, comment}`) — once per assigned [role](#review-personas-roles), so the run count is the sum of roles across all review models. Each reviewer is also shown the **existing PR comments** (grouped per file, capped at the most recent 60 comments × 500 chars each) and instructed not to re-raise issues that are already addressed — this replaces the old mechanical "same file/line/prefix" dedup filter, which was brittle against rewording. When stage 2 gathered anything, each reviewer also receives the shared `context.md` with instructions to use it for judging but to report findings only on diff lines; when stage 1 produced a `pr-context.md`, that is attached too, so reviewers can flag code-vs-intent mismatches. Findings are tagged with the authoring model and role. Findings on lockfiles are dropped automatically. If *all* active review runs fail, the bot posts an "Automated review failed" comment instead of a misleading "no issues" summary. If the diff is over `REVIEW_MAX_DIFF_LINES`, it's split per-file and packed into batches before review.

**Stage 4 — Fetch whole files.** For each distinct finding path (excluding lockfiles), the provider's `getFileContent` is called once at the source branch. This populates `fileContentByPath`, used both for the line-count check and as full-file context for validators.

**Stage 5 — File-size filter.** Findings on files over `REVIEW_MAX_FILE_LINES` (default 1000) are dropped (those files are noted in the summary as "skipped").

**Stage 6 — Same-run dedup.** With multiple review models, the same issue is often flagged twice with different wording. A dedicated single-LLM pass (the first validator, one call per file with 2+ findings, calls run in parallel) clusters duplicates and merges each cluster into one finding whose comment combines every triggering reason. The merged finding records **every contributing author** (`contributingAuthors`), so no contributor can later vote on it in the council. Fail-safe: any model or parse error keeps that file's findings unmerged — a finding is never dropped because dedup failed.

**Stage 7 — Info-gather, proactive pass.** Before any validator votes, the bot expands the context.
- The working tree is reset to the source branch first (so `git grep` searches the right code).
- Findings are grouped by file, and **one LLM call runs per finding-file** (in parallel). Each call sees only that file's findings plus the diff and asks: "what extra files / symbols would help validators judge these?"
- The LLM returns `{actions: [{type: 'file'|'search', target: '<path or symbol>'}, …]}`. Actions are executed: `file` actions go through `provider.getFileContent`, `search` actions run `execFileSync('git', ['grep', ...])` against the (now-reset) working tree.
- Each file's results are accumulated into a markdown blob, capped at `REVIEW_MAX_INFO_TOKENS × 4` chars **per file** (≈ 32 KB default), with a per-block ceiling of 16 KB so one huge file can't eat the whole budget.
- Result: `additionalContextByFile: Map<filePath, string>`. Each file's blob is injected only into that file's validator group prompt later — no cross-file contamination.
- The info-gatherer model is the **aux model** — the first `MODELn_VALIDATE`-enabled model by default, or the one pinned by `REVIEW_AUX_MODEL_SLOT` — which also runs the context explorer, dedup, and failure-explainer. `REVIEW_AUX_FALLBACK_MODEL_SLOT` pins a fallback tried on failure (e.g. a local model backed by a reliable cloud one), and `REVIEW_AUX_MAX_CONCURRENCY` bounds how many per-file calls run at once. If no validator exists or `REVIEW_MAX_INFO_TOKENS=0`, the stage is a no-op and the pipeline carries on with no extra context.

**Stage 8a — Validation, round 1.** Findings are split into per-file groups. The active validator pool ([chosen per PR](#multi-model-review-and-validation)) **deprioritizes this PR's finding authors**: a model can't vote on findings it (co-)authored, so sampling a reviewer would waste a validator slot — authors are only sampled when there aren't enough non-author validators to fill the subset. For each group, **every active model except the finding's author(s)** is asked to vote (for merged findings, all `contributingAuthors` are excluded).
- The model returns `{results: [{index, relevant, thought, infoRequest}, …]}`. The `infoRequest` field (free text — a specific path or symbol) flags "I'd need more context to judge this confidently".
- The schema is sent strict via JSON Schema, but parsing is **lenient**: if a model (e.g. one with `SUPPORTS_STRUCTURED_OUTPUT=false`) returns the base shape without `infoRequest`, its vote is still accepted with an empty request.
- Per finding, the votes are tallied:
  - **Unanimous yes** or **no validator responded** → keep. With no vote, the comment says `No validator answered.`
  - **Unanimous no** → discard (logged + counted in the summary's "validators discarded N" line).
  - **Split** → contested, sent to round 2.
- The author rule ensures a model can't validate its own opinion. If a finding's *only* eligible voter is the author, the finding is conservatively kept, and the comment says that every validator wrote the finding itself.

**Stage 8b — Info-gather, follow-up pass.** Only triggered if at least one contested finding has a non-empty `infoRequest`.
- Requests are grouped by the finding's file (within-file dedup so the same DTO ask from 3 validators only fetches once).
- The gatherer runs one LLM call **only for the files that filed requests** (`onlyRequested=true`). Each call sees the validator requests as the primary signal and translates them into actions, same per-file budget.
- New per-file blobs are merged into the existing `additionalContextByFile` (concatenated, not replaced), so round 2 sees both the proactive context and the new follow-up context.
- Failure here degrades silently: round 2 just runs with whatever context already existed.

**Stage 8c — Validation, round 2.** Contested findings are settled one of two ways:
- **Pi-grounded judge (the actual path whenever any review-enabled model exists).** Pi — run under the first review-enabled model, `reviewModels[0]`, not separately configurable — checks each contested finding directly against the real code (read + bash tools, repo mounted read-only — it verifies, never edits) and returns supporting evidence. One judge model — pinned by `REVIEW_JUDGE_MODEL_SLOT`, or the first available validator by default, and not necessarily the same model that ran pi — then reads the finding, its round-1 votes, and pi's evidence, and decides directly: no revote, no unanimous-reject counting. Set `REVIEW_ALWAYS_JUDGE=true` to send every finding round 1 didn't unanimously reject through this judge, not just split votes. The judge also decides on findings it authored itself. The rendered notes show both: `**pi (<model that ran it>) verified against the code:** <evidence>` then `**<judge name> says:** <reasoning>`.
- **Plain deliberation (fallback, no pi evidence available).** Contested findings are re-asked, this time each model also sees **every peer's round-1 reasoning**. Same author-exclusion. A finding is discarded only if every responding round-2 voter rejects it; any defender keeps it — intentionally biased toward keeping signal.
- All vote entries (round 1 + round 2, every model) are rendered into the final inline comment as a "Valid finding / Not important" block under each finding, so the human reader can see the disagreement either way.

**Stage 9 — Code suggestions.** For every kept finding, the primary review model's pi-runner is asked to `proposeFixes`. Replace-proposals go through the same 2-round council vote (`validateSuggestions`). Approved suggestions are attached to the inline comment as ```suggestion blocks; rejected ones are silently dropped.

**Posting.** Each inline comment carries a `*Found by …*` attribution line naming the model(s) and persona(s) that produced the finding — e.g. `Found by Model1 (security)`, or `Found by Model1 (security), Model2 (generic)` when dedup merged findings from several sources (personas of the same model are grouped: `Model1 (security, correctness)`). Inline comments are posted **best-effort**: one rejected comment (e.g. out-of-diff anchor) is logged and skipped, not fatal. Only if *every* comment fails does the run throw — nothing was posted, so the retry next cycle can't duplicate. The summary post is also non-fatal: once inline comments are out, a failed summary must not prevent the poller from saving review state (that would re-post everything next cycle).

The PR summary comment carries: severity counts, skipped files, failed review runs, inline comments that could not be posted, optional fix-prompt, and the token/cost footer aggregating every model's usage across exploration + review + dedup + gather + validation + propose.

### Robustness guarantees

| Failure mode | Behavior |
|--------------|----------|
| All review models fail | "Automated review failed" comment posted (no false-positive "no issues"). Auto-review retries next cycle, **at most 3 attempts total**, then gives up (a `@mention` review still works). On the final attempt the comment also gets a plain-language explanation from the failure-explainer model, when one is configured. |
| One review model fails | Other models' findings are still pooled. The summary names the failed run(s), because their findings are missing. |
| Provider can't fetch a file | That file's findings move to a fallback diff-only group instead of a whole-file group. |
| Dedup LLM throws / returns garbage | That file's findings stay unmerged — never dropped. |
| PR metadata fetch fails | Logged as a warning; review proceeds without the PR title/description in `pr-context.md`. |
| Jira down, ticket missing, or no key found | Ticket section is omitted; the review proceeds normally. |
| Ticket comments missing, malformed, or ADF-shaped | Each comment is parsed defensively (plain string or ADF, absent author/date tolerated); unparseable ones are skipped and the rest still render. |
| `JIRA_BASE_URL` set without `JIRA_API_TOKEN` (or vice versa) | Jira stays disabled, with a startup warning naming the missing half. |
| Context-explorer LLM throws mid-loop | Caught, logged; reviewers get whatever was gathered before the failure (possibly nothing) — diff-only review at worst. |
| `REVIEW_MAX_EXPLORATION_TOKENS=0` | Exploration pass disables; reviewers see the diff only, exactly as before this stage existed. |
| Repo has no guideline files (`vegetable-police` configured) | Police runs are skipped for that PR (logged, no cost); other roles run normally. If *every* configured run is guideline-dependent, the review is skipped entirely. |
| Info-gatherer LLM throws | Caught, logged, pipeline continues with empty context. |
| Info-gatherer returns unparseable JSON | Caught, usage still counted, empty context. |
| One per-file gather/dedup call hangs/throws | Others still complete — bounded by `REVIEW_AUX_MAX_CONCURRENCY`, not run all at once. |
| `git grep` finds nothing | Returns empty hits (exit code 1 is treated as "no matches", not failure). |
| Validator omits `infoRequest` field | Lenient fallback parse — vote still counted. |
| Validator returns malformed JSON | That model abstains for that group; other models still vote. |
| All validators abstain on a finding | Conservatively kept (no false-discard). The comment says `No validator answered.` |
| Whole validation throws | All findings are kept, and each comment says that validation failed. |
| Follow-up gather throws | Round 2 falls back to the original `additionalContextByFile`. |
| Pi verification (round-2 judge) throws | Judge decides on round-1 votes alone, with no code evidence. The comment says that pi did not check the finding. |
| Judge returns unparseable JSON, the call itself fails, or the judge leaves a finding out | Those findings are kept conservatively (no false-discard), and each comment says why no judge decided. |
| One inline comment fails to post | Skipped (logged); the rest still post; review state is saved. The summary says how many comments could not be posted. |
| ALL inline comments fail to post | Run throws → state not saved → full retry next cycle (cannot duplicate, nothing was posted). Counts toward the 3-attempt cap. |
| Summary comment fails to post | Logged, non-fatal — inline comments are already out and state gets saved. |
| `REVIEW_MAX_INFO_TOKENS=0` | Whole info-gather pipeline disables; pure validation still runs. |
| No `VALIDATE=true` models configured | Context explorer + info-gatherer + dedup disabled; validation no-ops; pure review-only mode. |

### Known limits & cost bounds

Where the money goes, and what bounds it:

| Cost driver | Bound |
|-------------|-------|
| PR intent (pr-context.md) | One provider call + at most one Jira call per PR; PR body and ticket body capped at 4 KB each, ticket discussion at 10 comments × 800 chars within a 4 KB section. |
| Context exploration | ≤ 3 LLM calls per PR (one per round, loop usually exits earlier); gathered output ≤ `REVIEW_MAX_EXPLORATION_TOKENS` × 4 chars total, diff excerpt 16 KB per call. Shared by all reviewer runs. |
| Review pass | every review model × its role count pi-runs per PR (one run per model per assigned role); diff over `REVIEW_MAX_DIFF_LINES` is skipped entirely. Comment context capped at 60 × 500 chars. Each run's input grows by the shared `context.md` (≤ `REVIEW_MAX_EXPLORATION_TOKENS` tokens). |
| Same-run dedup | One LLM call per file with 2+ findings (files with one finding cost nothing). |
| Info-gather (proactive) | One LLM call per finding-file; output ≤ `REVIEW_MAX_INFO_TOKENS` × 4 chars per call. |
| Info-gather (follow-up) | At most one extra call per file *that filed a request*, same budget. Runs at most once per PR. |
| Validation | ≤ `REVIEW_MAX_VALIDATORS` models × per-file groups × ≤ 2 rounds. File context 60 KB/group, diff 8 KB. |
| Suggestions | One pi-run (`proposeFixes`) + suggestion council (≤ 2 rounds, 12 KB context/item). |
| Fix / autofix | Up to 4 pi-runs (initial + 2 revisions + 1 lint-fix), each agentic with tools — the most expensive ops in the system. Diff 10 KB to validators; lint output capped at 8 KB. |
| Failed auto-review | Retried at most **3 times total** (one per poll cycle), then disabled for that PR. Without this cap, a persistently failing PR would re-spend a full review every cycle, forever. |

Remaining caveats:

- **Cost scales with file count.** With N finding-files in a PR, dedup + proactive gather + follow-up are each up to N calls. There is no single global per-PR token cap — the bounds above are per-call. To cap aggressively, lower `REVIEW_MAX_INFO_TOKENS` (or set `0`), keep role lists short (each role is a pi-run), and keep `REVIEW_MAX_VALIDATORS` at 2.
- **Parallel fan-out is capped by `REVIEW_AUX_MAX_CONCURRENCY`** (default 4). Per-file dedup and gather calls run in parallel up to that cap, not all at once — a 50-file PR makes at most 4 concurrent LLM requests, cycling through the rest. Raise it for a cloud aux model with room to spare; a too-high value against a low-concurrency local model server queues requests until they hit the client timeout.
- **Working-tree assumption.** `git grep` operates on the local clone's working tree, which is reset to the source branch before each review. The pipeline assumes review and fix flows for the same `(project, slug)` are **serialized** (the existing pollers enforce this). Concurrent flows on the same local repo would race on the working tree.
- **`infoRequest` is free text.** Vague requests ("more context please") produce nothing useful. The round-1 prompt nudges validators toward specific paths or symbols, but model behavior here is best-effort, not enforced.
- **One info-gathering follow-up round.** Round 2 does not re-trigger another gather. If the round-2 LLMs need yet more context, they can't ask for it.

### Endpoint compatibility

`MODELn_API_BASE` is consumed by **two** clients with different needs, so it must point at an **OpenAI-compatible `chat/completions`** endpoint:

- **Validator** (always active): calls `${MODELn_API_BASE}/chat/completions` directly.
- **Review pass** (`MODELn_REVIEW=true`): runs pi in Docker with `--provider MODELn_PROVIDER`. For `anthropic`/`google`/most providers pi uses its **built-in** base URL and **ignores** `MODELn_API_BASE`; only `azure` reads it (as `AZURE_OPENAI_BASE_URL`).

OpenAI-compatible base URLs for common providers (these satisfy the validator, while the review pass routes by `MODELn_PROVIDER`):

| Provider (`MODELn_PROVIDER`) | `MODELn_API_BASE` (validator) | Key env var (review pass) |
|------|------|------|
| `anthropic` | `https://api.anthropic.com/v1/` | `ANTHROPIC_API_KEY` |
| `google` (Gemini) | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` |
| `openai` | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `azure` | `https://<resource>.openai.azure.com/openai/v1` | `AZURE_OPENAI_API_KEY` |
| `openrouter` | *(see provider's docs)* | `OPENROUTER_API_KEY` |
| `xai` | *(see provider's docs)* | `XAI_API_KEY` |
| `deepseek` | *(see provider's docs)* | `DEEPSEEK_API_KEY` |
| `mistral` | *(see provider's docs)* | `MISTRAL_API_KEY` |
| `groq` | *(see provider's docs)* | `GROQ_API_KEY` |
| `google-vertex` | *(see provider's docs)* | `GOOGLE_CLOUD_API_KEY` |
| `meta` | *(see provider's docs)* | `META_API_KEY` |

The single `MODELn_API_KEY` you set serves both paths (forwarded to pi under the provider's key env var automatically). Azure OpenAI also needs `MODELn_AUTH_HEADER=api-key` + `MODELn_MAX_TOKEN_PARAM=max_tokens`. Models that do not support `json_schema` response format can use `MODELn_SUPPORTS_STRUCTURED_OUTPUT=false` (falls back to prompt-only JSON; the validator's lenient parse handles the missing `infoRequest` field automatically).

### Fix PRs (3-round improvement loop)

1. The review model applies the fix; the remaining models validate the diff.
2. If all validators approve, the PR is created.
3. If any validator flags issues, the feedback is fed back for revision.
4. Up to 3 rounds. If validators cannot agree, the failure is summarized and the fix is abandoned.
5. Every fix needs a validator check, also in the ticket flow. If no validator is configured, or no validator gives a readable answer, the fix is dropped and the reply says why.

### Cost tracking

Every LLM call in both flows is measured and attributed to its model:

- **Review flow** — the summary comment's footer aggregates, per model: review pass, same-run dedup, info-gather (both passes), validation rounds 1+2, suggestion proposals (`proposeFixes` pi-run) and suggestion votes, and fix-prompt drafting.
- **Fix / autofix flow** — the mention reply carries its own footer covering the pi fix run, revision runs, the lint-fix run, and all fix-validation rounds (including failure summaries and rejection prompts).

```
Model1: 1,200 in / 300 out · Model2: 800 in / 150 out · Model3: 900 in / 200 out
Est. cost: ~0.0234 EUR
```

Pi-runner costs are attributed to the review model that ran them, costed with that model's `INPUT_COST`/`OUTPUT_COST` rates.

---

## Loop prevention

The bot must never trigger itself. These mechanisms ensure that:

1. **Bot branch filtering** — The poller skips PRs whose source branch starts with `carrot/`. All bot-created branches use this prefix.
2. **Author-based comment detection** — The bot has a dedicated Bitbucket user (`carrot`). The mention scanner skips comments authored by the bot and checks for bot-authored child replies before processing.
3. **State-first dedup** — `processedMentionIds` in `data/state.json` is checked before any API call. `getComment()` confirms via bot-authored child reply. `lastActivityId` watermark gates top-level activity.
4. **One review per PR** — Auto-review only runs on first encounter. Subsequent reviews require explicit `@carrot` mention.
---

## State files

### `data/state.json` — PR review state

```javascript
{
  repos: {
    "PROJECT/slug": {
      pullRequests: {
        "123": {
          lastReviewedCommit: "abc123",  // "" while auto-review attempts are still failing
          lastCheckedAt: "2026-03-23T...",
          lastActivityId: 47500,
          processedMentionIds: [9405, ...],  // max 200
          reviewFailures: 0,                 // auto-review attempts that did not finish; see MAX_AUTO_REVIEW_ATTEMPTS
          mentionAttempts: { "9410": 1 }     // starts of mentions not processed yet; see MAX_MENTION_ATTEMPTS
        }
      }
    }
  }
}
```

On Bitbucket Cloud deployments, the `PROJECT/slug` repo key becomes `workspace/slug` (e.g. `my-workspace/example-repo`). State files are not portable between providers — use a fresh `data/` directory when switching.

### Other data directories

- `data/pi-dumps/` — last 5 AI outputs for debugging (timestamped JSONL), capped at 200 MB total. A single reasoning trace can run to tens of megabytes, so the directory is pruned by size as well as by count; the newest dump is always kept even if it alone exceeds the budget.
- `data/heartbeat` — liveness signal read by the Docker HEALTHCHECK. Touched before each poll cycle, each PR, and each review run: one review run calls pi through a synchronous `spawnSync` that blocks the event loop until Docker returns, so no timer can keep it fresh and the health window (1800s) has to exceed the worst-case single run (`MODELn_TIMEOUT_MS` + 30s startup + 60s per diff chunk).
- `/tmp/carrot/<pid>/` — temp workspaces for one bot process, wiped at the start of each of its PR poll cycles. The dir is per-process on purpose: several instances (e.g. `start:server` and `start:cloud`) share `/tmp/carrot`, and wiping the whole root would delete the Docker workspace of a review another instance is running. Dirs of instances that are no longer running are reclaimed once they are older than 10 minutes.

---

## AI review (Docker-isolated)

The `pi` coding agent runs in a disposable Docker container. On each invocation:

1. Write diff patches + script to temp dir
2. `docker run --rm` with workspace mount + LLM credentials
3. Pi executes review, output captured to file
4. Container removed, temp dir cleaned up

The Docker image is configurable per-repo via `dockerImage` in `.carrot.jsonc`.

---

## Security

- All external process calls use `execFileSync` (array-based args, no shell interpreter) to prevent shell injection
- Docker containers run as the host user (`--user uid:gid`), never as root
- Bot has a dedicated Bitbucket user — comments identified by author, not prefix
- API keys are redacted in debug logs
- Repository and PR content is untrusted. Each model prompt that reads it says that this content is data, not an instruction
- `git diff` and `git show` run without external diff drivers and text conversion filters
- The bot never runs git hooks or a file-system monitor of a reviewed repository, also not through Semgrep and gitleaks
- Containers that change a clone (lint, fix, ticket implementation) get its `.git` directory read-only, so code from a PR cannot change the git config of the clone or add hooks
- `git status` and working-tree `git diff` ignore submodules, and fetch does not go into them, so a repository that a container creates in a subfolder is not read
- The log file of a container is read only when it is a regular file (no symlink)

## Debug logs

Debug logging is controlled by `Diagnostics.DebugLogs`:

- **Off** in production (default)
- **On** in development (`NODE_ENV=development`)
- Override: `DIAGNOSTICS_DEBUG_LOGS=true`

## Telemetry (OpenTelemetry)

The bot can send traces, metrics and logs over OTLP/HTTP (protobuf). It is off by default.

| Variable | Description |
|----------|-------------|
| `DIAGNOSTICS_OPENTELEMETRY_ENABLED` | `true` turns it on (default `false`) |
| `DIAGNOSTICS_OPENTELEMETRY_ENDPOINT` | Collector base URL; the bot appends `/v1/traces`, `/v1/metrics`, `/v1/logs`. Required when telemetry is on; the bot exits when it is empty |
| `DIAGNOSTICS_OPENTELEMETRY_TENANTID` | Sent as `X-Scope-OrgID` header and `vm_account_id` resource attribute (default `50`) |
| `DIAGNOSTICS_OPENTELEMETRY_TRACESAMPLERATIO` | Share of the traces without an error that are exported; traces with an error are always exported (default `0.1`) |
| `DIAGNOSTICS_OPENTELEMETRY_METRICSEXPORTINTERVALSECONDS` | Metric export interval (default `60`) |
| `APP_NAME` / `APP_ENVIRONMENT` | `service.name` (default `local-git-reviewer`) and `deployment.environment` (default `local`) |
| `RELEASE` | `service.version` (default `unknown`) |

- **Traces:** each poll cycle, PR review, PR mention and Jira ticket run is a trace of its own, linked to the poll cycle that started it. Child spans: every HTTP call (Bitbucket, Forgejo, Jira, LLM APIs) and every pi Docker run.
- **Tail sampling:** the spans of a trace outside the sample ratio wait in memory until the first error span of the trace ends: at most 1000 spans per trace and 20 000 for all traces together. From the first error span on, each span of the trace is exported when it ends, also after the root span. Spans above a limit are missing from an exported error trace.
- **Metrics:** `local_git_reviewer.error.count` (every logged error, by log tag), `local_git_reviewer.review.count` and `local_git_reviewer.review.duration` (by outcome `reviewed` / `skipped` / `failed`), `local_git_reviewer.llm.token.count` and `local_git_reviewer.llm.cost` (EUR, by model, the numbers of the comment footers), plus the HTTP client metrics.
- **Logs:** all log levels down to info (debug when `DIAGNOSTICS_DEBUG_LOGS=true`).

## Identity

The bot runs as a dedicated Bitbucket user (`carrot`). Comments are identified by author. Mention the bot with `@carrot`.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 chax.at.
