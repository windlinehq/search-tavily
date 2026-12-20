import type {
  PluginContext,
  ToolInvocationRequest,
  ToolResult,
  ToolRunRecord,
  ToolSpec,
  ToolsScopeProvider,
} from "@windline/sdk";
import { catalog, failure, validUrl, type Input } from "./tools";
import { extra } from "./extra";
import { makeHttp, ProviderError } from "./http";
import { apiKey, effectiveConfig, type RuntimeConfig } from "./config";

type Active = { controller: AbortController; done: Promise<void> };

function snapshotInput(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  const keys = Object.keys(src);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const val = src[key];
    copy[key] = Array.isArray(val) ? val.slice() : val;
  }
  return copy;
}

function cloneInput(input: Input): Input {
  const copy: Record<string, unknown> = {};
  const keys = Object.keys(input);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const val = input[key];
    copy[key] = Array.isArray(val) ? val.slice() : val;
  }
  return copy as Input;
}

function cloneResult(result: ToolResult): ToolResult {
  return {
    ...result,
    content: result.content.map((item) => ({ ...item })),
  };
}

function cloneRecord(record: ToolRunRecord): ToolRunRecord {
  return {
    ...record,
    input: cloneInput(record.input as Input),
    ...(record.result !== undefined && { result: cloneResult(record.result) }),
  };
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneValue) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneValue(v);
    return out as T;
  }
  return value;
}

export function tools(context: PluginContext) {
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
    const values = context.config.get();
    const config = effectiveConfig(values);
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
      input = snapshotInput(request.input);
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
    if (request.signal?.aborted) {
      const result = failure("TOOL_ABORTED", "Request cancelled.", true);
      const now = new Date().toISOString();
      records.set(callId, {
        provider: context.name,
        toolName: name,
        callId,
        caller,
        ownerUserId,
        input,
        sessionId: request.sessionId,
        runId: request.runId,
        idempotencyKey: request.idempotencyKey,
        status: "aborted",
        errorCode: result.errorCode,
        result: cloneResult(result),
        startedAt: now,
        updatedAt: now,
        finishedAt: now,
      });
      finished.push(callId);
      if (finished.length > 64) records.delete(finished.shift()!);
      return result;
    }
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
      const key = await apiKey(context, values, config).catch(() => {
        throw new ProviderError("Could not read the configured API key.");
      });
      signal.throwIfAborted();
      const text = await tool.execute(input, config, makeHttp(config.baseUrl, key), signal);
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
      record.result = cloneResult(result);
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

  function describe(name: string, config?: RuntimeConfig): ToolSpec | null {
    const tool = catalog.get(name);
    if (!tool) return null;
    if (name === extra.name) {
      const current = config ?? effectiveConfig(context.config.get());
      if (!current.crawlEnabled) return null;
      const spec = cloneValue(tool.spec);
      const props = spec.inputSchema.properties as Record<string, Record<string, unknown>>;
      props.limit.maximum = current.maxCrawlPages;
      props.limit.default = current.defaultCrawlPages;
      return spec;
    }
    return cloneValue(tool.spec);
  }

  const scope: ToolsScopeProvider = {
    listTools(_, filter) {
      const result: ToolSpec[] = [];
      let config: RuntimeConfig | undefined;
      for (const [name, tool] of catalog) {
        const spec = tool.spec;
        if (filter?.prefix && !spec.name.startsWith(filter.prefix)) continue;
        if (filter?.names && !filter.names.includes(spec.name)) continue;
        if (filter?.tags && !filter.tags.every((tag) => spec.tags?.includes(tag))) continue;
        if (name === extra.name) {
          config ??= effectiveConfig(context.config.get());
          if (!config.crawlEnabled) continue;
        }
        const described = describe(name, config);
        if (described) result.push(described);
      }
      return result;
    },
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
      return record && allowed(caller, record, "tools.runs.read") ? cloneRecord(record) : null;
    },
    listToolRuns({ caller }, f) {
      const limit = Math.max(0, f?.limit ?? 100);
      if (limit === 0 || records.size === 0) return [];
      const all = [...records.values()];
      const out: ToolRunRecord[] = [];
      let globalRead: boolean | undefined;
      for (let i = all.length - 1; i >= 0 && out.length < limit; i--) {
        const r = all[i]!;
        if (
          (f?.runId && f.runId !== r.runId) ||
          (f?.sessionId && f.sessionId !== r.sessionId) ||
          (f?.toolName && f.toolName !== r.toolName) ||
          (f?.status && f.status !== r.status)
        )
          continue;
        if (caller !== r.caller) {
          globalRead ??= context.permissions.check({ principal: caller, permission: "tools.runs.read" }).allowed;
          if (!globalRead) continue;
        }
        out.push(cloneRecord(r));
      }
      return out;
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
      finished.length = 0;
    },
  };
}
