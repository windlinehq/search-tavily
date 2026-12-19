import { createSettingsProvider, type PluginContext, type SettingsIssue } from "@windline/sdk";
import { readFile, rename, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { provider } from "./provider";
import { extra } from "./extra";

export interface Config {
  mode: string;
  includeDomains: string[];
  excludeDomains: string[];
  crawlEnabled: boolean;
  defaultCrawlPages: number;
  maxCrawlPages: number;
  numResults: number;
  maxCharacters: number;
  timeoutMs: number;
  extendedTimeoutMs: number;
}

export const defaults: Config = {
  mode: provider.defaultMode,
  includeDomains: [],
  excludeDomains: [],
  crawlEnabled: true,
  defaultCrawlPages: 5,
  maxCrawlPages: 10,
  numResults: 8,
  maxCharacters: 2000,
  timeoutMs: 30000,
  extendedTimeoutMs: 120000,
};

const bounds = {
  defaultCrawlPages: [1, 10],
  maxCrawlPages: [1, 10],
  numResults: [1, provider.maxResults],
  maxCharacters: [100, 50000],
  timeoutMs: [1000, 300000],
  extendedTimeoutMs: [1000, 300000],
} as const;

function validDomains(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 100) return false;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  return value.every(host => typeof host === "string" && host.length <= 255 &&
    host.split(".").every((part) => label.test(part))) &&
    new Set(value.map(host => host.toLowerCase())).size === value.length;
}

function validate(patch: Readonly<Record<string, unknown>>): SettingsIssue[] {
  const issues: SettingsIssue[] = [];
  for (const [inputId, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (inputId === "apiKey") {
      if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value))
        issues.push({ inputId, message: "Enter a nonempty API key on one line." });
    } else if (inputId === "mode") {
      if (typeof value !== "string" || !provider.modes.includes(value))
        issues.push({ inputId, message: "Choose a supported search mode." });
    } else if (inputId === "includeDomains" || inputId === "excludeDomains") {
      if (!validDomains(value))
        issues.push({ inputId, message: "Use up to 100 unique hostnames such as example.org, without URLs or paths." });
    } else if (inputId === "crawlEnabled") {
      if (typeof value !== "boolean") issues.push({ inputId, message: "Choose on or off." });
    } else if (Object.hasOwn(bounds, inputId)) {
      const [min, max] = bounds[inputId as keyof typeof bounds];
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
        issues.push({ inputId, message: `Enter an integer from ${min} to ${max}.` });
    } else issues.push({ inputId, message: "Unknown setting." });
  }
  return issues;
}

export async function openSettings(context: PluginContext) {
  const file = join(context.dataDir, "settings.json");
  let values: Partial<Config> & { apiKey?: string } = {};
  try {
    values = JSON.parse(await readFile(file, "utf8"));
    if (!values || typeof values !== "object" || Array.isArray(values) || validate(values).length)
      throw new Error("Invalid saved search settings.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error("Could not read saved search settings.");
  }
  const { apiKeyEnv, apiKeySecret, baseUrl, ...configured } = context.config;
  const startup = { ...defaults, ...configured } as Config;
  if (validate(configured).length) throw new Error("Invalid search configuration.");
  const env = String(apiKeyEnv ?? provider.keyEnv);
  const endpoint = String(baseUrl ?? provider.baseUrl).replace(/\/+$/, "");
  const url = new URL(endpoint);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("Expected an HTTP(S) API base URL without credentials, query, or fragment.");
  const live = { kind: "input", mode: "live" } as const;
  const override = (key: keyof Config) => (values[key] === undefined ? {} : { value: values[key] });
  const settings = createSettingsProvider(context, {
    title: provider.label + " Search",
    items: () => [
      {
        ...live,
        id: "apiKey",
        label: "API key",
        type: "secret",
        isSet: !!values.apiKey,
        description: apiKeySecret ? "Clear to use the configured Windline secret." : `Clear to use ${env}.`,
      },
      {
        ...live,
        id: "mode",
        label: "Search mode",
        type: "select",
        default: startup.mode,
        ...override("mode"),
        options: provider.modes.map((value) => ({ value, label: value })),
      },
      {
        ...live,
        id: "numResults",
        label: "Default search results",
        type: "number",
        step: 1,
        min: 1,
        max: provider.maxResults,
        default: startup.numResults,
        ...override("numResults"),
      },
      ...(["includeDomains", "excludeDomains"] as const).map((id) => ({
        kind: "input" as const, mode: "configured" as const,
        id, label: id === "includeDomains" ? "Domains to include" : "Domains to exclude",
        description: "Each host is a default for web_search. An explicit filter replaces both lists.",
        type: "list" as const, items: { type: "text" as const, maxLength: 255 }, maxItems: 100,
        default: startup[id],
        ...override(id),
      })),
      {
        ...live,
        id: "crawlEnabled",
        label: "Enable web crawling",
        description: "Turn off to hide web_crawl and reject new calls. Active requests continue.",
        type: "boolean",
        default: startup.crawlEnabled,
        ...override("crawlEnabled"),
      },
      ...(["defaultCrawlPages", "maxCrawlPages"] as const).map((id) => ({
        ...live, id,
        label: id === "defaultCrawlPages" ? "Default crawl pages" : "Maximum crawl pages",
        description: id === "defaultCrawlPages"
          ? "Used when a call omits its page count, up to the maximum."
          : "Reject calls that explicitly request more pages.",
        type: "number" as const, step: 1, min: 1, max: 10, unit: "pages",
        default: startup[id],
        ...override(id),
      })),
      {
        ...live,
        id: "maxCharacters",
        label: "Characters per excerpt",
        type: "number",
        step: 1,
        min: 100,
        max: 50000,
        description: "Fetched and crawled pages default to four times this size, up to 50,000 characters.",
        default: startup.maxCharacters,
        ...override("maxCharacters"),
      },
      ...(["timeoutMs", "extendedTimeoutMs"] as const).map((id) => ({
        ...live,
        id,
        label: id === "timeoutMs" ? "Search and fetch timeout" : "Crawl timeout",
        type: "duration" as const,
        minMs: 1000,
        maxMs: 300000,
        default: startup[id],
        ...override(id),
      })),
    ],
    validate,
    async commit(patch) {
      const next = { ...values, ...patch };
      const temp = file + "." + crypto.randomUUID();
      try {
        await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
        await rename(temp, file);
      } finally {
        await unlink(temp).catch(() => {});
      }
      const wasEnabled = values.crawlEnabled ?? startup.crawlEnabled;
      values = next;
      const enabled = values.crawlEnabled ?? startup.crawlEnabled;
      const changed = enabled !== wasEnabled;
      if (changed || "defaultCrawlPages" in patch || "maxCrawlPages" in patch) {
        await context.emit("tools@1", "ToolsChanged", {
          provider: context.name,
          reason: changed ? (enabled ? "added" : "removed") : "updated",
          added: changed && enabled ? [extra.name] : [],
          removed: changed && !enabled ? [extra.name] : [],
        }, undefined, { editableFields: [] }).catch(() => {});
      }
    },
  });
  return {
    ...settings,
    endpoint,
    current(): Config {
      const result = { ...startup };
      for (const key of Object.keys(defaults) as (keyof Config)[]) {
        if (values[key] !== undefined) Object.assign(result, { [key]: values[key] });
      }
      result.defaultCrawlPages = Math.min(result.defaultCrawlPages, result.maxCrawlPages);
      return result;
    },
    async key() {
      if (values.apiKey) return values.apiKey.trim();
      if (!apiKeySecret) return process.env[env]?.trim();
      const providers = context.scopes.providers("secret@1");
      const ref = /^secret:([^:]+)(?::([^:]+))?$/.exec(String(apiKeySecret));
      if (!ref?.[2] && providers.length !== 1) throw new Error("Select a secret provider.");
      const name = ref?.[2] ?? providers[0];
      if (!providers.includes(name)) throw new Error("Secret provider unavailable.");
      const id = ref?.[1] ?? apiKeySecret;
      const secret = (await context.scopes.call("secret@1", name, "get", { id })) as { value?: unknown };
      if (typeof secret.value !== "string" || !secret.value.trim()) throw new Error("Missing secret.");
      return secret.value.trim();
    },
  };
}
