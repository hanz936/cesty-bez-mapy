// ================================================
// Shared Sentry init + handler wrapper for Edge Functions
// ================================================
// Reports BOTH unhandled exceptions (full stack) and any 5xx response
// the handler returns. Wrap each function: Deno.serve(withSentry(handler, "fn-name")).
// No DSN (local dev) → wrapper is a transparent pass-through.
// ================================================

import * as Sentry from "npm:@sentry/deno@^10";

let initialized = false;

function ensureInit(): boolean {
  if (initialized) return true;
  const dsn = Deno.env.get("SENTRY_DSN");
  if (!dsn) return false;
  Sentry.init({
    dsn,
    defaultIntegrations: false, // edge isolate is short-lived; default global handlers can interfere with flush
    attachStacktrace: true, // 5xx events go via captureMessage (no auto stack) — attach one so we can locate the origin
    tracesSampleRate: 0,
    sendDefaultPii: false,
    environment: Deno.env.get("SB_REGION") ? "production" : "development",
  });
  Sentry.setTag("region", Deno.env.get("SB_REGION") ?? "unknown");
  initialized = true;
  return true;
}

type Handler = (req: Request) => Response | Promise<Response>;

export function withSentry(handler: Handler, fnName: string): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (!ensureInit()) {
      // Sentry disabled — run handler unguarded so local dev / missing-DSN is a no-op
      return await handler(req);
    }
    const executionId = Deno.env.get("SB_EXECUTION_ID") ?? "unknown";
    try {
      const res = await handler(req);
      if (res.status >= 500) {
        // withIsolationScope isolates these tags to THIS request. A Deno isolate
        // serves concurrent requests on one global scope, so per-request tags
        // (fn/execution_id/status) must be scoped or they bleed across requests.
        Sentry.withIsolationScope((scope) => {
          scope.setTags({ fn: fnName, execution_id: executionId, status: String(res.status) });
          Sentry.captureMessage(`${fnName} returned ${res.status}`, "error");
        });
        await Sentry.flush(2000); // CRITICAL: isolate freezes after the response
      }
      return res;
    } catch (e) {
      Sentry.withIsolationScope((scope) => {
        scope.setTags({ fn: fnName, execution_id: executionId });
        Sentry.captureException(e);
      });
      await Sentry.flush(2000); // CRITICAL: isolate freezes after the response
      throw e; // re-throw → unchanged behavior (Deno.serve returns 500)
    }
  };
}

// Reports a problem that a 2xx answer hides, or for which "returned 500" does not say what it
// concerns. Tags go straight to the event: with `defaultIntegrations: false` the SDK has no async
// context, so scope tags would leak into later events of the same isolate. The fingerprint is
// ours, because the default grouping goes by the stack trace and would join different problems.
export async function reportProblem(message: string, tags: Record<string, string>): Promise<void> {
  if (!ensureInit()) return;
  Sentry.captureMessage(message, { level: "error", tags, fingerprint: [message, ...Object.values(tags)] });
  await Sentry.flush(2000); // see withSentry
}

// Re-exported for manual captures in edge functions that need finer control.
export { Sentry };
