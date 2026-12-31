/**
 * Fetches a public GitHub pull request and prepares a size-capped,
 * noise-filtered diff for review.
 */
import { PublicError } from "./errors";

export interface PRFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string;
}

export interface PRBundle {
  title: string;
  author: string;
  url: string;
  body: string;
  files: PRFile[];
  skipped: string[];
  additions: number;
  deletions: number;
}

const MAX_FILES = 25;
const MAX_PATCH_CHARS = 8_000;
const MAX_TOTAL_CHARS = 60_000;

const SKIP_PATTERNS: RegExp[] = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /\.lock$/,
  /\.min\.(js|css)$/,
  /(^|\/)dist\//,
  /\.generated\./,
  /\.(png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|pdf|zip)$/i,
];

// GitHub login rules: alphanumeric + single hyphens, max 39 chars.
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
// Repo names: alphanumeric, dot, hyphen, underscore; never "." or "..".
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

function validOwnerRepo(owner: string, repo: string): boolean {
  return OWNER_RE.test(owner) && REPO_RE.test(repo) && repo !== "." && repo !== "..";
}

/** Parses a github.com URL into path segments, or null if it isn't one. */
function githubPathSegments(raw: string): string[] | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return null;
  return url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
}

export function parsePRUrl(raw: string): { owner: string; repo: string; number: number } | null {
  const seg = githubPathSegments(raw);
  if (!seg || seg.length < 4) return null;
  const [owner, repo, kind, num] = seg;
  if (kind !== "pull" || !/^\d+$/.test(num)) return null;
  if (!validOwnerRepo(owner, repo)) return null;
  return { owner, repo, number: Number(num) };
}

function ghHeaders(): HeadersInit {
  const headers: HeadersInit = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ai-agents-lab-pr-review",
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

async function ghFetch(path: string): Promise<unknown> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: ghHeaders(),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) {
    throw new PublicError(
      "Pull request not found. Live mode only supports public repositories — private repos return 404 from the GitHub API without a token.",
    );
  }
  if (res.status === 403) {
    throw new PublicError(
      "GitHub API rate limit reached. Unauthenticated requests allow 60/hour — add a GITHUB_TOKEN to raise it, or try one of the sample PRs.",
    );
  }
  if (!res.ok) {
    throw new PublicError(`GitHub API request failed (${res.status}). Please try again.`);
  }
  return res.json();
}

interface GhPR {
  title: string;
  body: string | null;
  html_url: string;
  user?: { login?: string };
  additions: number;
  deletions: number;
  changed_files: number;
}

interface GhFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export async function fetchPR(prUrl: string): Promise<PRBundle> {
  const parsed = parsePRUrl(prUrl);
  if (!parsed) {
    throw new PublicError(
      "That doesn't look like a GitHub PR URL. Expected something like https://github.com/owner/repo/pull/123",
    );
  }
  const base = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pulls/${parsed.number}`;
  const [prRaw, filesRaw] = await Promise.all([ghFetch(base), ghFetch(`${base}/files?per_page=100`)]);

  const pr = prRaw as GhPR;
  const allFiles = filesRaw as GhFile[];

  const files: PRFile[] = [];
  const skipped: string[] = [];
  let totalChars = 0;

  for (const f of allFiles) {
    if (SKIP_PATTERNS.some((re) => re.test(f.filename))) {
      skipped.push(`${f.filename} (generated/lockfile/binary)`);
      continue;
    }
    if (!f.patch) {
      skipped.push(`${f.filename} (no diff available)`);
      continue;
    }
    if (files.length >= MAX_FILES) {
      skipped.push(`${f.filename} (over ${MAX_FILES}-file review cap)`);
      continue;
    }
    const patch = f.patch.slice(0, MAX_PATCH_CHARS);
    if (totalChars + patch.length > MAX_TOTAL_CHARS) {
      skipped.push(`${f.filename} (over total diff size cap)`);
      continue;
    }
    totalChars += patch.length;
    files.push({
      filename: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      patch,
    });
  }

  return {
    title: pr.title,
    author: pr.user?.login ?? "unknown",
    url: pr.html_url,
    body: (pr.body ?? "").slice(0, 4_000),
    files,
    skipped,
    additions: pr.additions,
    deletions: pr.deletions,
  };
}

/* ------------------------------------------------------------------ */
/* Mode 2 tools: repository & issue context                            */
/* ------------------------------------------------------------------ */

export function parseRepoUrl(
  raw: string,
): { owner: string; repo: string } | null {
  const seg = githubPathSegments(raw);
  if (seg && seg.length >= 2) {
    const owner = seg[0];
    const repo = seg[1].replace(/\.git$/, "");
    return validOwnerRepo(owner, repo) ? { owner, repo } : null;
  }
  const shorthand = raw.trim().match(/^([^/\s]+)\/([^/\s]+)$/);
  if (shorthand) {
    const owner = shorthand[1];
    const repo = shorthand[2].replace(/\.git$/, "");
    return validOwnerRepo(owner, repo) ? { owner, repo } : null;
  }
  return null;
}

export interface ParsedIssueUrl {
  owner: string;
  repo: string;
  number: number;
  isPull: boolean;
}

export function parseIssueUrl(raw: string): ParsedIssueUrl | null {
  const seg = githubPathSegments(raw);
  if (!seg || seg.length < 4) return null;
  const [owner, repo, kind, num] = seg;
  if ((kind !== "issues" && kind !== "pull") || !/^\d+$/.test(num)) return null;
  if (!validOwnerRepo(owner, repo)) return null;
  return { owner, repo, isPull: kind === "pull", number: Number(num) };
}

export interface RepoContext {
  fullName: string;
  url: string;
  description: string;
  homepage: string;
  language: string;
  stars: number;
  forks: number;
  topics: string[];
  license: string;
  defaultBranch: string;
  readme: string;
  rootEntries: string[];
}

interface GhRepo {
  full_name: string;
  html_url: string;
  description: string | null;
  homepage: string | null;
  language: string | null;
  stargazers_count: number;
  forks_count: number;
  topics?: string[];
  license?: { spdx_id?: string } | null;
  default_branch: string;
}

/** Gathers repo metadata + README + root tree via the GitHub API. */
export async function fetchRepoContext(
  owner: string,
  repo: string,
): Promise<RepoContext> {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  let info: GhRepo;
  try {
    info = (await ghFetch(base)) as GhRepo;
  } catch (err) {
    const detail = err instanceof Error ? err.message : "";
    throw new PublicError(
      `Could not fetch repository ${owner}/${repo}. Live workflows support public repositories only. ${detail}`.trim(),
    );
  }

  const [readmeRaw, treeRaw] = await Promise.allSettled([
    ghFetch(`${base}/readme`),
    ghFetch(`${base}/git/trees/${encodeURIComponent(info.default_branch)}`),
  ]);

  let readme = "(no README found)";
  if (readmeRaw.status === "fulfilled") {
    const r = readmeRaw.value as { content?: string; encoding?: string };
    if (r.content) {
      readme = Buffer.from(r.content, "base64").toString("utf8").slice(0, 12_000);
    }
  }

  let rootEntries: string[] = [];
  if (treeRaw.status === "fulfilled") {
    const t = treeRaw.value as {
      tree?: { path: string; type: string }[];
    };
    rootEntries = (t.tree ?? [])
      .slice(0, 80)
      .map((e) => (e.type === "tree" ? `${e.path}/` : e.path));
  }

  return {
    fullName: info.full_name,
    url: info.html_url,
    description: info.description ?? "",
    homepage: info.homepage ?? "",
    language: info.language ?? "unknown",
    stars: info.stargazers_count,
    forks: info.forks_count,
    topics: info.topics ?? [],
    license: info.license?.spdx_id ?? "unknown",
    defaultBranch: info.default_branch,
    readme,
    rootEntries,
  };
}

export interface IssueContext {
  title: string;
  url: string;
  state: string;
  labels: string[];
  author: string;
  body: string;
  comments: { author: string; body: string }[];
}

interface GhIssue {
  title: string;
  html_url: string;
  state: string;
  labels?: { name: string }[];
  user?: { login?: string };
  body: string | null;
  pull_request?: unknown;
}

interface GhComment {
  user?: { login?: string };
  body: string | null;
}

/** Gathers issue title/body/labels plus recent comments via the GitHub API. */
export async function fetchIssueContext(
  owner: string,
  repo: string,
  number: number,
): Promise<IssueContext> {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`;
  let issue: GhIssue;
  try {
    issue = (await ghFetch(base)) as GhIssue;
  } catch (err) {
    const detail = err instanceof Error ? err.message : "";
    throw new PublicError(
      `Could not fetch issue ${owner}/${repo}#${number}. Live workflows support public repositories only. ${detail}`.trim(),
    );
  }
  if (issue.pull_request) {
    throw new PublicError(
      `That's a pull request, not an issue — drop its URL into the AI PR Review Agent (Mode 1) instead.`,
    );
  }

  let comments: IssueContext["comments"] = [];
  try {
    const raw = (await ghFetch(`${base}/comments?per_page=30`)) as GhComment[];
    comments = raw.slice(0, 15).map((c) => ({
      author: c.user?.login ?? "unknown",
      body: (c.body ?? "").slice(0, 600),
    }));
  } catch {
    comments = [];
  }

  return {
    title: issue.title,
    url: issue.html_url,
    state: issue.state,
    labels: (issue.labels ?? []).map((l) => l.name),
    author: issue.user?.login ?? "unknown",
    body: (issue.body ?? "").slice(0, 8_000),
    comments,
  };
}
