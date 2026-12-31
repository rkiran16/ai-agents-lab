# AGENTS.md — rules for AI coding agents (and humans vibe coding)

AgentLab is a Next.js 15 + React 19 + TypeScript app with two modes:
an AI PR Review Agent and a Workflow Builder. It spends real money
(Anthropic API) on live requests, so security and cost rules below are
not optional.

## Architecture

```text
app/page.tsx            UI (large; new UI goes in components, don't grow it)
app/api/review/         POST route: PR review (SSE stream)
app/api/workflow/       POST route: workflow builder (SSE stream)
lib/github.ts           GitHub API fetching + strict URL parsing + diff caps
lib/review.ts           Review engine + callModel (Anthropic), tracing/cost
lib/workflow.ts         Workflow templates (gather → analyze → draft)
lib/samples.ts          Canned sample data (must work with no API key)
lib/types.ts            Shared types + Zod schemas for model output
lib/rate-limit.ts       Shared live-request rate limiter + daily spend cap
lib/request-body.ts     Size-capped JSON body reader
lib/errors.ts           PublicError: messages safe to show clients
```

Routes stay thin: validate input, check rate limit, call `lib/`, stream
events. Business logic lives in `lib/`, never in route files or `page.tsx`.

## Security rules (never weaken without flagging in the PR)

- API keys are server-side only. Never `NEXT_PUBLIC_` a secret, never log
  keys or full prompts, never commit `.env*` (except `.env.example`).
- Every API request body is Zod-validated (`.strict()`, length caps) and
  read through `readJsonBody` (16 KB cap).
- Every live request goes through `checkRateLimit` in `lib/rate-limit.ts`
  (per-IP/minute + `AGENTLAB_DAILY_LIMIT` daily cap). Sample mode is exempt
  because it spends nothing — keep it that way.
- GitHub owner/repo/issue/PR inputs are parsed only via the strict parsers
  in `lib/github.ts`; path segments are `encodeURIComponent`-encoded.
  Never interpolate raw user input into an API URL.
- Model output is always Zod-validated before use. PR/issue/README text is
  untrusted prompt input — never render model output as raw HTML
  (no `dangerouslySetInnerHTML`).
- Client-facing errors go through `safeErrorMessage`; only `PublicError`
  messages reach the client. Raw upstream errors are logged, not leaked.
- Pass `req.signal` through to model calls so disconnects cancel spend.
- Diff/file/size caps in `lib/github.ts` are cost controls. Don't raise
  them casually.

## Conventions

- TypeScript strict; match surrounding style (double quotes in this repo).
- Small PRs, one concern each; conventional-commit messages
  (`feat(agents): ...`, `fix(...)`, `chore(...)`).
- No new dependencies without justification in the PR description.
- Sample mode must keep working with no `ANTHROPIC_API_KEY` set.

## Definition of done — run and report

```bash
npm ci
npm run typecheck
npm run build
```

Update README.md / this file in the same PR when behavior, env vars, or
structure change.
