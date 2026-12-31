import { z } from "zod";
import { safeErrorMessage } from "@/lib/errors";
import { checkRateLimit, clientIp } from "@/lib/rate-limit";
import { readJsonBody } from "@/lib/request-body";
import { SAMPLE_WORKFLOW } from "@/lib/samples";
import type { WorkflowStreamEvent } from "@/lib/types";
import { runWorkflow } from "@/lib/workflow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function encode(event: WorkflowStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

async function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function streamSample(push: (e: WorkflowStreamEvent) => void): Promise<void> {
  push({ type: "step", label: "Tool: fetch repository", status: "running" });
  await delay(500);
  push({
    type: "step",
    label: "Tool: fetch repository",
    status: "done",
    detail: "README + tree + metadata · sample data",
  });
  push({
    type: "step",
    label: "Analyze repository",
    status: "done",
    detail: "5 key point(s)",
  });
  push({ type: "step", label: "Draft technical brief", status: "running" });
  for (const [index, section] of SAMPLE_WORKFLOW.sections.entries()) {
    await delay(280);
    push({ type: "section", index, section });
  }
  push({
    type: "step",
    label: "Draft technical brief",
    status: "done",
    detail: `${SAMPLE_WORKFLOW.sections.length} section(s) drafted`,
  });
  await delay(250);
  push({ type: "done", result: SAMPLE_WORKFLOW });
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

  const push = (event: WorkflowStreamEvent) => {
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
          template: z.enum(["repo-brief", "issue-plan", "freeform"]).optional(),
          inputs: z
            .object({
              repoUrl: z.string().trim().max(500).optional(),
              issueUrl: z.string().trim().max(500).optional(),
              goal: z.string().trim().max(4_000).optional(),
              context: z.string().trim().max(6_000).optional(),
            })
            .strict()
            .optional(),
          sample: z.boolean().optional(),
        })
        .strict()
        .safeParse(await readJsonBody(req));
      if (!parsedBody.success) {
        push({ type: "error", message: "Invalid request." });
        return;
      }
      const body = parsedBody.data;

      if (body.sample) {
        await streamSample(push);
        return;
      }

      const limit = checkRateLimit(clientIp(req));
      if (!limit.allowed) {
        push({ type: "error", message: limit.message });
        return;
      }

      if (!body.template) {
        push({
          type: "error",
          message: "Choose a workflow template: repo-brief, issue-plan, or freeform.",
        });
        return;
      }

      const result = await runWorkflow(body.template, body.inputs ?? {}, {
        onStep: (label, status, detail) =>
          push({ type: "step", label, status, detail }),
        onSection: (section, index) => push({ type: "section", section, index }),
        signal: req.signal,
      });
      push({ type: "done", result });
    } catch (err) {
      push({
        type: "error",
        message: safeErrorMessage(err, "Something went wrong running the workflow."),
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
