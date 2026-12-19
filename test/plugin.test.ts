import { expect, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigRecord, PluginContext, SecretMetadata } from "@windline/sdk";
import { SECRET_MAX_VALUE_BYTES } from "@windline/sdk";
import { apiKey, configExtension, effectiveConfig, startConfig, validateConfig } from "../src/config";
import { provider } from "../src/provider";
import { tools } from "../src/runs";
import { extra } from "../src/extra";
import { kernel } from "./fixture";

const caller = { caller: "plugin:agent" };
const stranger = { caller: "plugin:other" };
const name = "windline-search-" + provider.id;
const proof = { delegation: "test" };

type SecretRecord = { metadata: SecretMetadata; value: string };

class Vault {
  readonly records = new Map<string, SecretRecord>();
  getOverride?: () => Promise<void>;
  readCount = 0;

  private find(input: Record<string, unknown>): SecretRecord | undefined {
    if (typeof input.id === "string") return this.records.get(input.id);
    if (typeof input.name !== "string") return undefined;
    const scope = JSON.stringify(input.scope);
    return [...this.records.values()].find((record) => record.metadata.name === input.name &&
      JSON.stringify(record.metadata.scope) === scope);
  }

  async call(method: string, raw: unknown): Promise<unknown> {
    const input = (raw ?? {}) as Record<string, unknown>;
    if (method === "describe") return { id: "vault", label: "Test vault", readOnly: false };
    if (method === "getMetadata") return this.find(input)?.metadata ?? null;
    if (method === "list") return [...this.records.values()].map(({ metadata }) => metadata);
    if (method === "put") {
      const previous = this.find(input);
      const id = previous?.metadata.id ?? crypto.randomUUID();
      const now = new Date().toISOString();
      const metadata: SecretMetadata = {
        id,
        name: String(input.name),
        provider: "vault",
        scope: input.scope as SecretMetadata["scope"],
        version: (previous?.metadata.version ?? 0) + 1,
        createdAt: previous?.metadata.createdAt ?? now,
        updatedAt: now,
      };
      this.records.set(id, { metadata, value: String(input.value) });
      return metadata;
    }
    if (method === "get") {
      this.readCount++;
      await this.getOverride?.();
      const record = this.find(input);
      if (!record) throw new Error("Secret not found.");
      return { metadata: record.metadata, value: record.value };
    }
    if (method === "delete") {
      const record = this.find(input);
      if (record) this.records.delete(record.metadata.id);
      return { deleted: !!record };
    }
    throw new Error("Unsupported secret method.");
  }

  seed(id: string, value: string, name = "test-secret") {
    const now = new Date().toISOString();
    const metadata: SecretMetadata = {
      id,
      name,
      provider: "vault",
      scope: { kind: "plugin", plugin: "windline-search-tavily" },
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(id, { metadata, value });
  }
}

function context(dataDir: string, values: ConfigRecord = {}, options: { secretProviders?: string[] } = {}) {
  let current = Object.freeze({ ...values }) as ConfigRecord;
  const listeners = new Set<(next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>>();
  const events: unknown[] = [];
  const vault = new Vault();
  let invalidations = 0;
  const ctx = {
    name,
    dataDir,
    config: {
      get: () => current,
      onChange(listener: (next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onInvalidate: () => () => {},
      invalidate() { invalidations++; },
      list: async () => [],
      describe: async () => ({}),
      patch: async () => ({}),
      action: async () => ({}),
    },
    scopes: {
      providers(ref: string) { return ref === "secret@1" ? options.secretProviders ?? ["vault"] : []; },
      async call(ref: string, providerName: string, method: string, input: unknown) {
        if (ref !== "secret@1" || providerName !== "vault") throw new Error("Secret provider unavailable.");
        return vault.call(method, input);
      },
    },
    permissions: {
      check({ principal }: { principal?: string }) {
        return { allowed: principal !== stranger.caller, userId: "owner" };
      },
    },
    tokens: {
      verifyDelegation(value: string) {
        if (value !== proof.delegation) throw new Error("Invalid delegation");
        return { userId: "owner", plugin: name };
      },
    },
    async emit(_scope: string, _event: string, data: unknown) {
      events.push(data);
      return { cancelled: false, errors: [], cancels: [] };
    },
  } as unknown as PluginContext;
  return {
    ctx,
    vault,
    events,
    get config() { return current; },
    get invalidations() { return invalidations; },
    async update(next: ConfigRecord) {
      const previous = current;
      current = Object.freeze({ ...next });
      for (const listener of listeners) await listener(current, previous);
    },
  };
}

async function saveKey(ctx: PluginContext, value: string) {
  await configExtension.action!({
    id: "set-api-key",
    input: { apiKey: value },
    values: ctx.config.get(),
    userId: "owner",
  });
}

test("write-only credential actions store keys in secret@1 and tools authenticate without exposing them", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const requests: (string | null)[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      requests.push(req.headers.get(kernel.authHeader));
      return Response.json(kernel.reply);
    },
  });
  const fixture = context(tmp.path, { baseUrl: server.url.href, apiKeyEnv: "WINDLINE_TEST_UNUSED_KEY" });
  const stopConfig = startConfig(fixture.ctx);
  const runs = tools(fixture.ctx);
  try {
    const description = await configExtension.describe!({ values: fixture.config, userId: "owner" });
    expect(description.actions?.map(({ id }) => id)).toEqual(["set-api-key"]);
    expect(JSON.stringify(description)).not.toContain("kernel-key");
    expect((description.actions?.[0]?.input as { properties: Record<string, { writeOnly?: boolean }> }).properties.apiKey?.writeOnly).toBeTrue();

    await saveKey(fixture.ctx, "kernel-key");
    expect([...fixture.vault.records.values()].map(({ value }) => value)).toEqual(["kernel-key"]);
    expect(JSON.stringify(fixture.config)).not.toContain("kernel-key");
    const req = { callId: "first", name: "web_search", input: { query: "test" }, sessionId: "a" };
    const first = await runs.scope.invokeTool(caller, req);
    expect(first.content).toEqual([{ type: "text", text: kernel.output }]);
    expect((await runs.scope.invokeTool(caller, req)).errorCode).toBe("TOOL_INVALID_INPUT");
    expect(await runs.scope.getToolRun(stranger, req.callId)).toBeNull();
    expect(await runs.scope.listToolRuns(stranger)).toEqual([]);
    expect(await runs.scope.listToolRuns(caller, { sessionId: "b" })).toEqual([]);
    expect(await runs.scope.getToolRun(caller, req.callId)).toMatchObject({ status: "completed", result: first });

    await saveKey(fixture.ctx, "another-key");
    await runs.scope.invokeTool(caller, { ...req, callId: "second" });
    expect(requests).toEqual(["Bearer kernel-key", "Bearer another-key"]);
    expect(JSON.stringify(await runs.scope.listToolRuns(caller))).not.toContain("kernel-key");
    expect(fixture.invalidations).toBe(0);

    const refreshed = await configExtension.describe!({ values: fixture.config, userId: "owner" });
    expect(refreshed.actions?.map(({ id }) => id)).toEqual(["set-api-key", "clear-api-key"]);
    expect(JSON.stringify(refreshed)).not.toContain("another-key");
    await configExtension.action!({ id: "clear-api-key", input: {}, values: fixture.config, userId: "owner" });
    expect(fixture.vault.records.size).toBe(0);
    expect(fixture.invalidations).toBe(0);
  } finally {
    await runs.close();
    stopConfig();
  }
});

test("validates tool arguments, delegation and tool identity before dispatch", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const fixture = context(tmp.path, { baseUrl: "http://127.0.0.1:1" });
  const runs = tools(fixture.ctx);
  try {
    const req = { name: "web_search", callId: "check", input: { query: "test" } };
    expect((await runs.scope.invokeTool(caller, { ...req, name: "other" })).errorCode).toBe("TOOL_NOT_FOUND");
    expect((await runs.scope.invokeTool(caller, { ...req, delegation: "bad" })).errorCode).toBe(
      "TOOL_PERMISSION_DENIED",
    );
    expect((await runs.scope.invokeTool(caller, { ...req, ...proof, ownerUserId: "someone" })).errorCode).toBe(
      "TOOL_PERMISSION_DENIED",
    );
    for (const input of [{ query: " " }, { query: "q", numResults: 99 }, { query: "q", apiKey: "key" }])
      expect((await runs.scope.invokeTool(caller, { ...req, input })).errorCode).toBe("TOOL_INVALID_INPUT");
    for (const urls of [
      [],
      ["file:///tmp/a"],
      ["https://user:pass@example.org"],
      Array(11).fill("https://example.org"),
    ])
      expect((await runs.scope.invokeTool(caller, { ...req, name: "web_fetch", input: { urls } })).errorCode).toBe(
        "TOOL_INVALID_INPUT",
      );
    expect(await runs.scope.listToolRuns(caller)).toEqual([]);
  } finally {
    await runs.close();
  }
});

test("owner cancellation, timeout, caller signal and unload interrupt a pending secret lookup", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const fixture = context(tmp.path, { baseUrl: "http://127.0.0.1:1" });
  const stopConfig = startConfig(fixture.ctx);
  await saveKey(fixture.ctx, "pending-key");
  let release!: () => void;
  fixture.vault.getOverride = () => new Promise<void>((resolve) => { release = resolve; });
  const runs = tools(fixture.ctx);
  try {
    const req = { name: "web_search", callId: "cancel", input: { query: "test" } };
    const first = runs.scope.invokeTool(caller, req);
    await Bun.sleep(0);
    expect(await runs.scope.cancelToolRun(stranger, req.callId)).toBe(false);
    expect(await runs.scope.cancelToolRun(caller, req.callId)).toBe(true);
    expect((await first).errorCode).toBe("TOOL_ABORTED");
    release();

    let releaseTimeout!: () => void;
    fixture.vault.getOverride = () => new Promise<void>((resolve) => { releaseTimeout = resolve; });
    const timeout = await runs.scope.invokeTool(caller, { ...req, callId: "timeout", timeoutMs: 15 });
    expect(timeout.errorCode).toBe("TOOL_TIMEOUT");
    releaseTimeout();
    const abort = await runs.scope.invokeTool(caller, { ...req, callId: "signal", signal: AbortSignal.abort() });
    expect(abort.errorCode).toBe("TOOL_ABORTED");
    let releaseUnload!: () => void;
    fixture.vault.getOverride = () => new Promise<void>((resolve) => { releaseUnload = resolve; });
    const last = runs.scope.invokeTool(caller, { ...req, callId: "unload" });
    await runs.close();
    expect((await last).errorCode).toBe("TOOL_PROVIDER_UNLOADED");
    releaseUnload();
  } finally {
    await runs.close();
    stopConfig();
  }
});

test("resolves an explicit secret@1 reference on demand", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const fixture = context(tmp.path, { apiKeySecret: "secret:search-key:vault" });
  fixture.vault.seed("search-key", "first");
  expect(await apiKey(fixture.ctx, fixture.config)).toBe("first");
  fixture.vault.records.set("search-key", {
    metadata: fixture.vault.records.get("search-key")!.metadata,
    value: "second",
  });
  expect(await apiKey(fixture.ctx, fixture.config)).toBe("second");
  expect(JSON.stringify(fixture.config)).not.toContain("first");
});

test("API errors and redirects never echo keys or forward credentials", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const requests: string[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      requests.push(new URL(req.url).pathname);
      if (requests.length === 1) return new Response("secret-api-key", { status: 401 });
      return Response.redirect(new URL("/elsewhere", req.url), 307);
    },
  });
  const fixture = context(tmp.path, { baseUrl: server.url.href });
  const stopConfig = startConfig(fixture.ctx);
  await saveKey(fixture.ctx, "secret-api-key");
  const runs = tools(fixture.ctx);
  try {
    for (const callId of ["auth", "redirect"]) {
      const result = await runs.scope.invokeTool(caller, { callId, name: "web_search", input: { query: "test" } });
      expect(result.errorCode).toBe("TOOL_EXECUTION_ERROR");
      expect(JSON.stringify(result)).not.toContain("secret-api-key");
    }
    expect(requests).toEqual(["/search", "/search"]);
  } finally {
    await runs.close();
    stopConfig();
  }
});

test("domain and base URL validation preserve runtime fallbacks", async () => {
  expect(() => validateConfig({ includeDomains: ["https://example.org"] })).toThrow("unique hostnames");
  expect(() => validateConfig({ excludeDomains: ["a.test", "A.TEST"] })).toThrow("unique hostnames");
  expect(() => validateConfig({ baseUrl: "https://user:pass@example.org" })).toThrow("without credentials");
  expect(effectiveConfig({ defaultCrawlPages: 8, maxCrawlPages: 3 })).toMatchObject({
    mode: "basic",
    numResults: 8,
    defaultCrawlPages: 3,
    maxCrawlPages: 3,
    baseUrl: provider.baseUrl,
    apiKeyEnv: "TAVILY_API_KEY",
  });
});

test("disabling crawling removes the tool, blocks calls and preserves ToolsChanged events", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const fixture = context(tmp.path, { baseUrl: "http://127.0.0.1:1" });
  const stopConfig = startConfig(fixture.ctx);
  const runs = tools(fixture.ctx);
  try {
    expect((await runs.scope.listTools(caller)).map((tool) => tool.name)).toEqual([
      "web_search", "web_fetch", extra.name,
    ]);
    await fixture.update({ crawlEnabled: false });
    expect((await runs.scope.listTools(caller)).map((tool) => tool.name)).toEqual(["web_search", "web_fetch"]);
    expect(await runs.scope.getTool(caller, extra.name)).toBeNull();
    expect((await runs.scope.invokeTool(caller, {
      name: extra.name,
      callId: "disabled",
      input: { url: "https://a.test" },
    })).errorCode).toBe("TOOL_NOT_FOUND");
    expect(fixture.vault.readCount).toBe(0);

    await fixture.update({ crawlEnabled: true, maxCrawlPages: 2, defaultCrawlPages: 4 });
    expect(await runs.scope.getTool(caller, extra.name)).toMatchObject({
      inputSchema: { properties: { limit: { default: 2, maximum: 2 } } },
    });
    await fixture.update({ defaultCrawlPages: 1, maxCrawlPages: 2 });
    expect(await runs.scope.getTool(caller, extra.name)).toMatchObject({
      inputSchema: { properties: { limit: { default: 1, maximum: 2 } } },
    });
    const oversized = await runs.scope.invokeTool(caller, {
      name: extra.name,
      callId: "oversized",
      input: { url: "https://a.test", limit: 3 },
    });
    expect(oversized.errorCode).toBe("TOOL_INVALID_INPUT");
    expect(fixture.vault.readCount).toBe(0);
    expect(fixture.events).toEqual([
      { provider: name, reason: "removed", added: [], removed: [extra.name] },
      { provider: name, reason: "added", added: [extra.name], removed: [] },
      { provider: name, reason: "updated", added: [], removed: [] },
    ]);
  } finally {
    await runs.close();
    stopConfig();
  }
});

test("config actions require a writable secret provider and never accept multiline keys", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const fixture = context(tmp.path, {}, { secretProviders: [] });
  const stopConfig = startConfig(fixture.ctx);
  try {
    const details = await configExtension.describe!({ values: fixture.config, userId: "owner" });
    expect(details.actions).toBeUndefined();
    await expect(saveKey(fixture.ctx, "line one\nline two")).rejects.toThrow("one line");
    await expect(saveKey(fixture.ctx, "   ")).rejects.toThrow("one line");
    await expect(saveKey(fixture.ctx, "x".repeat(SECRET_MAX_VALUE_BYTES + 1))).rejects.toThrow("size limit");
  } finally {
    stopConfig();
  }
});
