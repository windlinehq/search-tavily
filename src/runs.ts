import type {
  PluginContext,
  ToolInvocationRequest,
  ToolResult,
  ToolRunRecord,
  ToolsScopeProvider,
} from "@windline/sdk";
import { catalog, failure, validUrl } from "./tools";
import { extra } from "./extra";
import { makeHttp, ProviderError } from "./http";
import type { openSettings } from "./settings";

type Settings = Awaited<ReturnType<typeof openSettings>>;
type Active = { controller: AbortController; done: Promise<void> };

export function tools(context: PluginContext, settings: Settings) {
  const records = new Map<string, ToolRunRecord>();
  const active = new Map<string, Active>();
  const finished: string[] = [];
  let closed = false;

  function allowed(caller: string, record: ToolRunRecord, permission: string) {
    return caller === record.caller || context.permissions.check({ principal: caller, permission }).allowed;
  }

  async function invoke(caller: string, request: ToolInvocationRequest): Promise<ToolResult> {
    if (closed) return failure("TOOL_PROVIDER_UNLOADED", "Provider is stopping.");
    const invalid = (message: string) => failure("TOOL_INVALID_INPUT", message);
    if (!request || !request.callId || typeof request.callId !== "string") return invalid("Missing call ID.");
    const { name, callId, timeoutMs } = request;
    const config = settings.current();
    const tool = catalog.get(name);
    if (!tool || (name === extra.name && !config.crawlEnabled)) return failure("TOOL_NOT_FOUND", "Unknown tool.");
    let ownerUserId = request.ownerUserId;
    if (request.delegation !== undefined) {
      try {
        const identity = context.tokens.verifyDelegation(request.delegation, { expectedPlugin: context.name });
        if (ownerUserId !== undefined && ownerUserId !== identity.userId) throw new Error();
        ownerUserId = identity.userId;
      } catch {
        return failure("TOOL_PERMISSION_DENIED", "Invalid delegation.");
      }
    }
    let input: unknown;
    try {
      input = structuredClone(request.input);
    } catch {
      return invalid("Expected JSON input.");
    }
    if (
      !tool.validate(input) ||
      (input.limit !== undefined && input.limit > config.maxCrawlPages) ||
      input.urls?.some((url) => !validUrl(url)) ||
      (typeof input.url === "string" && !validUrl(input.url)) ||
      (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647))
    )
      return invalid("Invalid arguments for " + name + ". Check the tool schema.");
    if (records.has(callId)) return invalid("Call ID already used.");
    const limit = name === extra.name ? config.extendedTimeoutMs : config.timeoutMs;
    const now = new Date().toISOString();
    const record: ToolRunRecord = {
      provider: context.name,
      toolName: name,
      callId,
      caller,
      ownerUserId,
      input,
      sessionId: request.sessionId,
      runId: request.runId,
      idempotencyKey: request.idempotencyKey,
      status: "running",
      startedAt: now,
      updatedAt: now,
    };
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    const done = Promise.withResolvers<void>();
    records.set(callId, record);
    active.set(callId, { controller, done: done.promise });
    const timer = setTimeout(() => controller.abort("timeout"), Math.min(limit, timeoutMs ?? limit));
    const execute = async (): Promise<ToolResult> => {
      signal.throwIfAborted();
      const key = await settings.key().catch(() => {
        throw new ProviderError("Could not read the configured API key.");
      });
      signal.throwIfAborted();
      const text = await tool.execute(input, config, makeHttp(settings.endpoint, key), signal);
      return { content: [{ type: "text", text }] };
    };
    try {
      const stopped = Promise.withResolvers<ToolResult>();
      const abort = () =>
        stopped.resolve(
          closed
            ? failure("TOOL_PROVIDER_UNLOADED", "Provider stopped.", true)
            : controller.signal.reason === "timeout"
              ? failure("TOOL_TIMEOUT", "Request timed out.", true)
              : failure("TOOL_ABORTED", "Request cancelled.", true),
        );
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      const result = await Promise.race([stopped.promise, execute()]).catch((error) =>
        failure("TOOL_EXECUTION_ERROR", error instanceof ProviderError ? error.message : "Invalid API response."),
      );
      signal.removeEventListener("abort", abort);
      record.status = result.cancelled ? "aborted" : result.isError ? "failed" : "completed";
      record.errorCode = result.errorCode;
      record.result = structuredClone(result);
      record.updatedAt = record.finishedAt = new Date().toISOString();
      return result;
    } finally {
      clearTimeout(timer);
      active.delete(callId);
      finished.push(callId);
      if (finished.length > 64) records.delete(finished.shift()!);
      done.resolve();
    }
  }

  function describe(name: string) {
    const tool = catalog.get(name);
    if (!tool) return null;
    const spec = structuredClone(tool.spec);
    if (name === extra.name) {
      const config = settings.current();
      if (!config.crawlEnabled) return null;
      const props = spec.inputSchema.properties as Record<string, Record<string, unknown>>;
      props.limit.maximum = config.maxCrawlPages;
      props.limit.default = config.defaultCrawlPages;
    }
    return spec;
  }

  const scope: ToolsScopeProvider = {
    listTools: (_, filter) =>
      [...catalog.keys()]
        .map(describe)
        .filter((spec) => spec !== null)
        .filter(
          (spec) =>
            (!filter?.prefix || spec.name.startsWith(filter.prefix)) &&
            (!filter?.names || filter.names.includes(spec.name)) &&
            (!filter?.tags || filter.tags.every((tag) => spec.tags?.includes(tag))),
        ),
    getTool: (_, name) => describe(name),
    invokeTool: (call, request) => invoke(call.caller, request),
    cancelToolRun({ caller }, id) {
      const run = active.get(id);
      if (!run || !allowed(caller, records.get(id)!, "tools.runs.manage")) return false;
      run.controller.abort();
      return true;
    },
    getToolRun({ caller }, id) {
      const record = records.get(id);
      return record && allowed(caller, record, "tools.runs.read") ? structuredClone(record) : null;
    },
    listToolRuns({ caller }, f) {
      return structuredClone(
        [...records.values()]
          .reverse()
          .filter(
            (r) =>
              allowed(caller, r, "tools.runs.read") &&
              (!f?.runId || f.runId === r.runId) &&
              (!f?.sessionId || f.sessionId === r.sessionId) &&
              (!f?.toolName || f.toolName === r.toolName) &&
              (!f?.status || f.status === r.status),
          )
          .slice(0, Math.max(0, f?.limit ?? 100)),
      );
    },
  };
  return {
    scope,
    async close() {
      closed = true;
      const pending = [...active.values()];
      for (const call of pending) call.controller.abort();
      await Promise.all(pending.map((call) => call.done));
      records.clear();
    },
  };
}
