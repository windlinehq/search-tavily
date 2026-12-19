import { vault } from "./vault";
import { expect, test } from "bun:test";
import { mkdtempDisposable, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext } from "@windline/sdk";
import { openSettings } from "../src/settings";
import { provider } from "../src/provider";
import { tools } from "../src/runs";
import { extra } from "../src/extra";
import { kernel } from "./fixture";

const caller = { caller: "plugin:agent" };
const stranger = { caller: "plugin:other" };
const name = "windline-search-" + provider.id;
const proof = { delegation: "test" };

function context(dataDir: string, baseUrl: string): PluginContext {
  return {
    name,
    dataDir,
    config: { baseUrl, apiKeyEnv: "WINDLINE_TEST_UNUSED_KEY" },
    permissions: {
      check: ({ principal }: { principal?: string }) => ({
        allowed: principal !== stranger.caller,
        userId: "owner",
      }),
    },
    tokens: {
      verifyDelegation(value: string) {
        if (value !== proof.delegation) throw new Error("Invalid delegation");
        return { userId: "owner", plugin: name };
      },
    },
    async emit() {
      return { cancelled: false, errors: [], cancels: [] };
    },
  } as unknown as PluginContext;
}

async function saveKey(settings: Awaited<ReturnType<typeof openSettings>>, value: string) {
  const scope = settings.scope;
  const opened = await scope.open(caller, proof);
  if (!opened.ok) throw new Error(opened.code);
  const { sessionId, revision } = opened.snapshot;
  const changed = await scope.change(caller, {
    ...proof,
    sessionId,
    revision,
    inputId: "apiKey",
    mode: "live",
    op: "set",
    value,
  });
  if (!changed.ok) throw new Error(changed.code);
  const saved = await scope.save(caller, { ...proof, sessionId, revision: changed.snapshot.revision });
  expect(saved.ok).toBe(true);
  expect(JSON.stringify([opened, changed, saved])).not.toContain(value);
}

test("settings persist privately, rotate live and authenticate search", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const headers: (string | null)[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      headers.push(req.headers.get(kernel.authHeader));
      return Response.json(kernel.reply);
    },
  });
  const ctx = context(tmp.path, server.url.href);
  const initial = await openSettings(ctx);
  await saveKey(initial, "kernel-key");
  initial.dispose();
  expect((await stat(join(tmp.path, "settings.json"))).mode & 0o777).toBe(0o600);
  const settings = await openSettings(ctx);
  const runs = tools(ctx, settings);
  try {
    const scope = runs.scope;
    const req = { callId: "first", name: "web_search", input: { query: "test" }, sessionId: "a" };
    const result = await scope.invokeTool(caller, req);
    expect(result.content).toEqual([{ type: "text", text: kernel.output }]);
    expect((await scope.invokeTool(caller, req)).errorCode).toBe("TOOL_INVALID_INPUT");
    expect(await scope.getToolRun(stranger, req.callId)).toBeNull();
    expect(await scope.listToolRuns(stranger)).toEqual([]);
    expect(await scope.listToolRuns(caller, { sessionId: "b" })).toEqual([]);
    expect(await scope.getToolRun(caller, req.callId)).toMatchObject({ status: "completed", result });
    await saveKey(settings, "another-key");
    await scope.invokeTool(caller, { ...req, callId: "second" });
    expect(headers).toEqual([kernel.authValue, kernel.authValue.replace("kernel-key", "another-key")]);
    expect(JSON.stringify(await scope.listToolRuns(caller))).not.toContain("kernel-key");
  } finally {
    await runs.close();
    settings.dispose();
  }
});

test("validates arguments, delegation and tool identity before dispatch", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const ctx = context(tmp.path, "http://127.0.0.1:1");
  const settings = await openSettings(ctx);
  const runs = tools(ctx, settings);
  const scope = runs.scope;
  try {
    const req = { name: "web_search", callId: "check", input: { query: "test" } };
    expect((await scope.invokeTool(caller, { ...req, name: "other" })).errorCode).toBe("TOOL_NOT_FOUND");
    expect((await scope.invokeTool(caller, { ...req, delegation: "bad" })).errorCode).toBe(
      "TOOL_PERMISSION_DENIED",
    );
    expect((await scope.invokeTool(caller, { ...req, ...proof, ownerUserId: "someone" })).errorCode).toBe(
      "TOOL_PERMISSION_DENIED",
    );
    for (const input of [{ query: " " }, { query: "q", numResults: 99 }, { query: "q", apiKey: "key" }])
      expect((await scope.invokeTool(caller, { ...req, input })).errorCode).toBe("TOOL_INVALID_INPUT");
    for (const urls of [
      [],
      ["file:///tmp/a"],
      ["https://user:pass@example.org"],
      Array(11).fill("https://example.org"),
    ])
      expect((await scope.invokeTool(caller, { ...req, name: "web_fetch", input: { urls } })).errorCode).toBe(
        "TOOL_INVALID_INPUT",
      );
    expect(await scope.listToolRuns(caller)).toEqual([]);
  } finally {
    await runs.close();
    settings.dispose();
  }
});

test("owner cancellation, timeout, caller signal and unload interrupt pending credential lookup", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const ctx = context(tmp.path, "http://127.0.0.1:1");
  const settings = await openSettings(ctx);
  settings.key = () => new Promise(() => {});
  const runs = tools(ctx, settings);
  try {
    const req = { name: "web_search", callId: "cancel", input: { query: "test" } };
    const first = runs.scope.invokeTool(caller, req);
    expect(await runs.scope.cancelToolRun(stranger, req.callId)).toBe(false);
    expect(await runs.scope.cancelToolRun(caller, req.callId)).toBe(true);
    expect((await first).errorCode).toBe("TOOL_ABORTED");
    const timeout = await runs.scope.invokeTool(caller, { ...req, callId: "timeout", timeoutMs: 15 });
    expect(timeout.errorCode).toBe("TOOL_TIMEOUT");
    const abort = await runs.scope.invokeTool(caller, { ...req, callId: "signal", signal: AbortSignal.abort() });
    expect(abort.errorCode).toBe("TOOL_ABORTED");
    const last = runs.scope.invokeTool(caller, { ...req, callId: "unload" });
    await runs.close();
    expect((await last).errorCode).toBe("TOOL_PROVIDER_UNLOADED");
  } finally {
    settings.dispose();
  }
});

test("resolves an explicitly selected secret on demand and keeps the key out of config", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const ctx = context(tmp.path, "http://127.0.0.1:1");
  let key = "first";
  Object.assign(ctx, {
    config: { apiKeySecret: "secret:search-key:vault" },
    scopes: {
      providers: () => ["other", "vault"],
      async call(...args: unknown[]) {
        expect(args).toEqual(["secret@1", "vault", "get", { id: "search-key" }]);
        return { value: key };
      },
    },
  });
  const settings = await openSettings(ctx);
  try {
    expect(await settings.key()).toBe("first");
    key = "second";
    expect(await settings.key()).toBe("second");
    expect(settings.current()).not.toHaveProperty("apiKey");
  } finally {
    settings.dispose();
  }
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
  const ctx = context(tmp.path, server.url.href);
  const settings = await openSettings(ctx);
  settings.key = async () => "secret-api-key";
  const runs = tools(ctx, settings);
  try {
    for (const callId of ["auth", "redirect"]) {
      const result = await runs.scope.invokeTool(caller, { callId, name: "web_search", input: { query: "test" } });
      expect(result.errorCode).toBe("TOOL_EXECUTION_ERROR");
      expect(JSON.stringify(result)).not.toContain("secret-api-key");
    }
    expect(requests).toEqual([kernel.searchPath, kernel.searchPath]);
  } finally {
    await runs.close();
    settings.dispose();
  }
});

test("domain defaults validate before save, persist and restore the startup list", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const ctx = context(tmp.path, "http://127.0.0.1:1");
  Object.assign(ctx.config, { includeDomains: ["docs.example.org"] });
  const settings = await openSettings(ctx);
  const opened = await settings.scope.open(caller, proof);
  if (!opened.ok) throw new Error(opened.code);
  let { snapshot } = opened;
  const edit = () => ({ ...proof, sessionId: snapshot.sessionId, revision: snapshot.revision });
  for (const value of [["https://example.org"], ["a.test", "A.TEST"], ["news.example.org"]]) {
    const result = await settings.scope.change(caller, {
      ...edit(), mode: "configured", inputId: "includeDomains", op: "set", value,
    });
    if (!result.ok) throw new Error(result.code);
    snapshot = result.snapshot;
    expect(snapshot.issues.length).toBe(value[0] === "news.example.org" ? 0 : 1);
  }
  expect(settings.current().includeDomains).toEqual(["docs.example.org"]);
  expect((await settings.scope.save(caller, edit())).ok).toBe(true);
  settings.dispose();
  const reopened = await openSettings(ctx);
  expect(reopened.current().includeDomains).toEqual(["news.example.org"]);
  const session = await reopened.scope.open(caller, proof);
  if (!session.ok) throw new Error(session.code);
  snapshot = session.snapshot;
  const changed = await reopened.scope.change(caller, {
    ...edit(), mode: "configured", inputId: "includeDomains", op: "clear",
  });
  if (!changed.ok) throw new Error(changed.code);
  snapshot = changed.snapshot;
  expect((await reopened.scope.save(caller, edit())).ok).toBe(true);
  expect(reopened.current().includeDomains).toEqual(["docs.example.org"]);
  reopened.dispose();
});

test("disabling crawling removes the tool and blocks direct calls before credential lookup", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-"));
  const ctx = context(tmp.path, "http://127.0.0.1:1");
  const events: unknown[] = [];
  Object.assign(ctx, {
    async emit(scope: string, event: string, data: unknown) {
      if (scope === "tools@1" && event === "ToolsChanged") events.push(data);
      return { cancelled: false, errors: [], cancels: [] };
    },
  });
  const settings = await openSettings(ctx);
  const runs = tools(ctx, settings);
  let lookups = 0;
  settings.key = async () => { lookups++; return "test"; };
  try {
    const opened = await settings.scope.open(caller, proof);
    if (!opened.ok) throw new Error(opened.code);
    let { snapshot } = opened;
    const change = async (inputId: string, value: boolean | number | string) => {
      const result = await settings.scope.change(caller, {
        ...proof, sessionId: snapshot.sessionId, revision: snapshot.revision, mode: "live", inputId, op: "set", value,
      });
      if (!result.ok) throw new Error(result.code);
      snapshot = result.snapshot;
    };
    await change("crawlEnabled", false);
    expect((await runs.scope.listTools(caller)).map(t => t.name)).toEqual(["web_search", "web_fetch"]);
    expect(await runs.scope.getTool(caller, extra.name)).toBeNull();
    const request = { name: extra.name, callId: "disabled", input: { url: "https://a.test" } };
    expect((await runs.scope.invokeTool(caller, request)).errorCode).toBe("TOOL_NOT_FOUND");
    expect(lookups).toBe(0);
    await change("crawlEnabled", true);
    expect(await runs.scope.getTool(caller, extra.name)).toMatchObject({ name: extra.name });
    expect(events).toEqual([
      { provider: name, reason: "removed", added: [], removed: [extra.name] },
      { provider: name, reason: "added", added: [extra.name], removed: [] },
    ]);
    await change("maxCrawlPages", 2);
    const spec = () => runs.scope.getTool(caller, extra.name);
    expect(await spec()).toMatchObject({ inputSchema: { properties: { limit: { default: 2, maximum: 2 } } } });
    await change("defaultCrawlPages", 1);
    expect(await spec()).toMatchObject({ inputSchema: { properties: { limit: { default: 1, maximum: 2 } } } });
    const oversized = { ...request, input: { ...request.input, limit: 3 } };
    expect((await runs.scope.invokeTool(caller, oversized)).errorCode).toBe("TOOL_INVALID_INPUT");
    expect(lookups).toBe(0);
  } finally {
    await runs.close();
    settings.dispose();
  }
});

test("managed keys verify before migration, stay pinned, rotate and clear", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "search-secret-"));
  const ctx = context(tmp.path, "http://127.0.0.1:1");
  const file = Bun.file(join(tmp.path, "settings.json"));
  const initial = await openSettings(ctx);
  await saveKey(initial, "local-fixture-token");
  const bad = vault();
  bad.failVerification();
  Object.assign(ctx, { scopes: bad.scopes });
  await expect(initial.migrateSecrets()).rejects.toThrow();
  expect(await initial.key()).toBe("local-fixture-token");
  expect(bad.values.size).toBe(0);
  const store = vault();
  Object.assign(ctx, { scopes: store.scopes });
  expect(await initial.migrateSecrets()).toBe(1);
  expect(await initial.migrateSecrets()).toBe(0);
  initial.dispose();
  expect(await file.text()).not.toContain("local-fixture-token");
  const settings = await openSettings(ctx);
  expect(await settings.key()).toBe("local-fixture-token");
  await saveKey(settings, "new-fixture-token");
  expect([...store.values.values()]).toEqual(["new-fixture-token"]);
  expect(await file.text()).not.toContain("new-fixture-token");
  store.providers.pop();
  await expect(settings.key()).rejects.toThrow();
  store.providers.push("vault");
  const opened = await settings.scope.open(caller, proof);
  if (!opened.ok) throw new Error(opened.code);
  const { sessionId, revision } = opened.snapshot;
  const result = await settings.scope.change(caller, {
    ...proof, sessionId, revision, inputId: "apiKey", mode: "live", op: "clear",
  });
  expect(result.ok).toBeTrue();
  expect(store.values.size).toBe(0);
  settings.dispose();
});
