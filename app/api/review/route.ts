import { z } from "zod";
import { safeErrorMessage } from "@/lib/errors";
import { fetchPR } from "@/lib/github";
import { checkRateLimit, clientIp } from "@/lib/rate-limit";
import { readJsonBody } from "@/lib/request-body";
import { reviewPR } from "@/lib/review";
import { getSample } from "@/lib/samples";
import type { ReviewResult, StreamEvent } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function encode(event: StreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

async function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function streamSample(sampleId: string, push: (e: StreamEvent) => void): Promise<void> {
  const sample = getSample(sampleId);
  if (!sample) {
    push({ type: "error", message: "Unknown sample." });
    return;
  }
  // Replay canned output through the same event shapes as a live review,
  // with a short pause between steps so the UI motion matches reality.
  push({ type: "step", label: "Load sample PR", status: "running" });
  await delay(450);
  push({
    type: "step",
    label: "Load sample PR",
    status: "done",
    detail: `${sample.result.pr.changedFiles} files · sample data`,
  });
  push({
    type: "step",
    label: "Summarize PR intent & risk",
    status: "done",
    detail: `${sample.result.summary.risk} risk`,
  });
  for (const finding of sample.result.findings) {
    await delay(260);
    push({ type: "finding", finding });
  }
  await delay(300);
  push({ type: "done", result: sample.result });
}

export async function POST(req: Request) {
  const encoder = new TextEncoder();
  const controllerRef: {
    c: ReadableStreamDefaultController<Uint8Array> | null;
  } = { c: null };

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controllerRef.c = c;
    },
  });

  const push = (event: StreamEvent) => {
    try {
      controllerRef.c?.enqueue(encoder.encode(encode(event)));
    } catch {
      // Client disconnected; req.signal cancels in-flight model calls.
    }
  };

  (async () => {
    try {
      const parsedBody = z
        .object({
          prUrl: z.string().trim().min(1).max(500).optional(),
          sampleId: z.string().trim().min(1).max(100).optional(),
        })
        .strict()
        .safeParse(await readJsonBody(req));
      if (!parsedBody.success) {
        push({ type: "error", message: "Invalid request." });
        return;
      }
      const body = parsedBody.data;

      if (body.sampleId) {
        await streamSample(body.sampleId, push);
        return;
      }

      const limit = checkRateLimit(clientIp(req));
      if (!limit.allowed) {
        push({ type: "error", message: limit.message });
        return;
      }

      if (!body.prUrl) {
        push({
          type: "error",
          message: "Provide a GitHub PR URL, or choose a sample PR.",
        });
        return;
      }

      push({ type: "step", label: "Fetch PR from GitHub", status: "running" });
      const pr = await fetchPR(body.prUrl);
      push({
        type: "step",
        label: "Fetch PR from GitHub",
        status: "done",
        detail: `${pr.files.length} file(s) to review, ${pr.skipped.length} skipped`,
      });
      if (pr.files.length === 0) {
        push({
          type: "error",
          message:
            "No reviewable files in that PR (everything was filtered as generated/lockfile/binary, or the diff was too large).",
        });
        return;
      }

      const { summary, findings, trace } = await reviewPR(pr, {
        onStep: (label, status, detail) => push({ type: "step", label, status, detail }),
        onFinding: (finding) => push({ type: "finding", finding }),
        signal: req.signal,
      });

      const result: ReviewResult = {
        mode: "live",
        pr: {
          title: pr.title,
          author: pr.author,
          url: pr.url,
          changedFiles: pr.files.length,
          additions: pr.additions,
          deletions: pr.deletions,
        },
        summary,
        findings,
        trace,
        skippedFiles: pr.skipped,
        totalCostUSD: trace.reduce((sum, t) => sum + t.costUSD, 0),
        totalLatencyMs: trace.reduce((sum, t) => sum + t.latencyMs, 0),
      };
      push({ type: "done", result });
    } catch (err) {
      push({
        type: "error",
        message: safeErrorMessage(err, "Something went wrong during review."),
      });
    } finally {
      try {
        controllerRef.c?.close();
      } catch {
        // Already closed by disconnect.
      }
    }
  })();

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
