import type {
  ConfigAction,
  ConfigDetails,
  ConfigExtension,
  ConfigRecord,
  PluginContext,
  SecretMetadata,
} from "@windline/sdk";
import { SECRET_MAX_VALUE_BYTES, secretPermissions } from "@windline/sdk";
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

export interface RuntimeConfig extends Config {
  baseUrl: string;
  apiKeyEnv: string;
  apiKeySecret?: string;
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

const defaultBaseUrl = provider.baseUrl;
const defaultApiKeyEnv = provider.keyEnv;
const managedSecretName = "tavily-api-key";
const managedSecretScope = (context: PluginContext) => ({ kind: "plugin" as const, plugin: context.name });

type ManagedSecret = { provider: string; metadata: SecretMetadata };

let activeContext: PluginContext | undefined;

function validDomains(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > 100) return false;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  return value.every((host) => typeof host === "string" && host.length <= 255 &&
    host.split(".").every((part) => label.test(part))) &&
    new Set(value.map((host) => host.toLowerCase())).size === value.length;
}

function validBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function validateConfig(values: ConfigRecord): void {
  if (values.baseUrl !== undefined && (typeof values.baseUrl !== "string" || !validBaseUrl(values.baseUrl))) {
    throw new Error("Expected an HTTP(S) API base URL without credentials, query, or fragment.");
  }
  if (values.apiKeyEnv !== undefined &&
      (typeof values.apiKeyEnv !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(values.apiKeyEnv))) {
    throw new Error("Use a valid environment variable name for the API key.");
  }
  if (values.apiKeySecret !== undefined &&
      (typeof values.apiKeySecret !== "string" || !/^secret:[^:]+(?::[^:]+)?$/.test(values.apiKeySecret))) {
    throw new Error("Use a secret reference in the form secret:<id> or secret:<id>:<provider>.");
  }
  if (values.mode !== undefined && (typeof values.mode !== "string" || !provider.modes.includes(values.mode))) {
    throw new Error("Choose a supported search mode.");
  }
  if (values.includeDomains !== undefined && !validDomains(values.includeDomains)) {
    throw new Error("Use up to 100 unique hostnames such as example.org, without URLs or paths.");
  }
  if (values.excludeDomains !== undefined && !validDomains(values.excludeDomains)) {
    throw new Error("Use up to 100 unique hostnames such as example.org, without URLs or paths.");
  }
}

function numberValue(values: ConfigRecord, key: keyof Config, fallback: number): number {
  const value = values[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function domainValue(values: ConfigRecord, key: "includeDomains" | "excludeDomains"): string[] {
  const value = values[key];
  return Array.isArray(value) && value.every((host) => typeof host === "string") ? [...value] : [];
}

export function effectiveConfig(values: ConfigRecord): RuntimeConfig {
  const maxCrawlPages = numberValue(values, "maxCrawlPages", defaults.maxCrawlPages);
  const defaultCrawlPages = Math.min(numberValue(values, "defaultCrawlPages", defaults.defaultCrawlPages), maxCrawlPages);
  const mode = typeof values.mode === "string" && provider.modes.includes(values.mode) ? values.mode : defaults.mode;
  const configuredBaseUrl = typeof values.baseUrl === "string" && validBaseUrl(values.baseUrl)
    ? values.baseUrl
    : defaultBaseUrl;
  return {
    mode,
    includeDomains: domainValue(values, "includeDomains"),
    excludeDomains: domainValue(values, "excludeDomains"),
    crawlEnabled: typeof values.crawlEnabled === "boolean" ? values.crawlEnabled : defaults.crawlEnabled,
    defaultCrawlPages,
    maxCrawlPages,
    numResults: numberValue(values, "numResults", defaults.numResults),
    maxCharacters: numberValue(values, "maxCharacters", defaults.maxCharacters),
    timeoutMs: numberValue(values, "timeoutMs", defaults.timeoutMs),
    extendedTimeoutMs: numberValue(values, "extendedTimeoutMs", defaults.extendedTimeoutMs),
    baseUrl: configuredBaseUrl.replace(/\/+$/, ""),
    apiKeyEnv: typeof values.apiKeyEnv === "string" ? values.apiKeyEnv : defaultApiKeyEnv,
    ...(typeof values.apiKeySecret === "string" && { apiKeySecret: values.apiKeySecret }),
  };
}

function hasSecretPermission(context: PluginContext, operation: "read" | "list" | "write" | "delete"): boolean {
  return context.permissions.check({
    principal: `plugin:${context.name}`,
    permission: secretPermissions.plugin(context.name, operation),
  }).allowed;
}

function secretProviders(context: PluginContext): string[] {
  return context.scopes.providers("secret@1");
}

async function secretCall<T>(context: PluginContext, providerName: string, method: string, input: unknown): Promise<T> {
  return await context.scopes.call("secret@1", providerName, method, input) as T;
}

async function findManagedSecrets(context: PluginContext): Promise<ManagedSecret[]> {
  if (!hasSecretPermission(context, "list")) return [];
  const found: ManagedSecret[] = [];
  for (const providerName of secretProviders(context)) {
    const metadata = await secretCall<SecretMetadata | null>(context, providerName, "getMetadata", {
      name: managedSecretName,
      scope: managedSecretScope(context),
    });
    if (metadata) found.push({ provider: providerName, metadata });
  }
  return found;
}

async function writableProviders(context: PluginContext): Promise<string[]> {
  if (!hasSecretPermission(context, "list") || !hasSecretPermission(context, "read") ||
      !hasSecretPermission(context, "write")) return [];
  const writable: string[] = [];
  for (const providerName of secretProviders(context)) {
    try {
      const info = await secretCall<{ readOnly?: boolean }>(context, providerName, "describe", undefined);
      if (info?.readOnly !== true) writable.push(providerName);
    } catch {
      // Providers without a writable description are not safe targets for an action.
    }
  }
  return writable;
}

async function targetForWrite(context: PluginContext): Promise<string> {
  const existing = await findManagedSecrets(context);
  if (existing.length > 1) throw new Error("Multiple saved Tavily API keys need cleanup before replacing one.");
  const choices = await writableProviders(context);
  if (existing.length === 1) {
    if (!choices.includes(existing[0]!.provider)) throw new Error("The saved credential provider is not writable.");
    return existing[0]!.provider;
  }
  if (choices.includes("windline-localsecret")) return "windline-localsecret";
  if (choices.length === 1) return choices[0]!;
  throw new Error("Configure one writable secret provider before saving a Tavily API key.");
}

const setKeyAction: ConfigAction = {
  id: "set-api-key",
  title: "Set API key",
  description: "Store or replace the API key in a secret provider. The key is never written to config.toml.",
  group: "credentials",
  confirmation: "Save or replace the stored Tavily API key?",
  input: {
    type: "object",
    additionalProperties: false,
    required: ["apiKey"],
    properties: {
      apiKey: {
        type: "string",
        minLength: 1,
        maxLength: SECRET_MAX_VALUE_BYTES,
        pattern: "^[^\\r\\n]+$",
        title: "Tavily API key",
        writeOnly: true,
      },
    },
  },
};

const clearKeyAction: ConfigAction = {
  id: "clear-api-key",
  title: "Clear saved API key",
  description: "Remove the plugin-managed key and use apiKeySecret or apiKeyEnv if configured.",
  group: "credentials",
  confirmation: "Remove the saved Tavily API key?",
};

async function describeConfig(): Promise<ConfigDetails> {
  const context = activeContext;
  if (!context) return {};
  if (!hasSecretPermission(context, "list")) {
    return {
      displays: [{
        title: "API key",
        text: "Saved key status is unavailable. Grant the plugin access to list its secret namespace.",
        group: "credentials",
        tone: "warning",
      }],
    };
  }
  let entries: ManagedSecret[];
  try {
    entries = await findManagedSecrets(context);
  } catch {
    return {
      displays: [{ title: "API key", text: "Saved key status is unavailable.", group: "credentials", tone: "warning" }],
    };
  }

  const actions: ConfigAction[] = [];
  if (entries.length <= 1) {
    try {
      await targetForWrite(context);
      actions.push(setKeyAction);
    } catch {
      // No unambiguous permitted storage target is available.
    }
  }
  if (entries.length && hasSecretPermission(context, "delete")) actions.push(clearKeyAction);

  const values = context.config.get();
  const cannotRead = entries.length > 0 && !hasSecretPermission(context, "read");
  const text = cannotRead
    ? "A saved key is present, but plugin access to read it is missing."
    : entries.length
      ? "A key is saved in a secret provider and takes priority over configured fallbacks."
    : values.apiKeySecret !== undefined
      ? "No saved override. Uses the configured Windline secret."
      : `No saved override. Uses ${effectiveConfig(values).apiKeyEnv} if set.`;
  return {
    ...(actions.length && { actions }),
    displays: [{
      title: "API key",
      text,
      group: "credentials",
      tone: cannotRead ? "warning" : entries.length ? "success" : "neutral",
    }],
  };
}

async function runConfigAction(id: string, input: ConfigRecord): Promise<void> {
  const context = activeContext;
  if (!context) throw new Error("Search configuration is not ready.");
  if (id === "set-api-key") {
    const value = input.apiKey;
    if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value) || Object.keys(input).some((key) => key !== "apiKey")) {
      throw new Error("Enter a nonempty API key on one line.");
    }
    const normalized = value.trim();
    if (new TextEncoder().encode(normalized).byteLength > SECRET_MAX_VALUE_BYTES) {
      throw new Error("The API key exceeds the secret provider's size limit.");
    }
    const providerName = await targetForWrite(context);
    await secretCall(context, providerName, "put", {
      name: managedSecretName,
      scope: managedSecretScope(context),
      value: normalized,
      description: "Tavily API key for windline-search-tavily",
    });
    return;
  }
  if (id === "clear-api-key") {
    if (Object.keys(input).length) throw new Error("This action does not accept input.");
    const entries = await findManagedSecrets(context);
    if (!entries.length || !hasSecretPermission(context, "delete")) throw new Error("No saved Tavily API key can be cleared.");
    for (const { provider: providerName, metadata } of entries) {
      if (!secretProviders(context).includes(providerName)) throw new Error("The saved credential provider is unavailable.");
      await secretCall(context, providerName, "delete", { id: metadata.id });
    }
    return;
  }
  throw new Error("Unknown configuration action.");
}

async function configuredSecret(context: PluginContext, reference: string): Promise<string> {
  const match = /^secret:([^:]+)(?::([^:]+))?$/.exec(reference);
  if (!match) throw new Error("Invalid configured secret reference.");
  const names = secretProviders(context);
  if (!hasSecretPermission(context, "read")) throw new Error("Could not read the configured API key.");
  if (!match[2] && names.length !== 1) throw new Error("Select a secret provider for the configured API key.");
  const providerName = match[2] ?? names[0]!;
  if (!names.includes(providerName)) throw new Error("The configured secret provider is unavailable.");
  try {
    const result = await secretCall<{ value?: unknown }>(context, providerName, "get", { id: match[1] });
    if (typeof result.value === "string" && result.value.trim()) return result.value.trim();
  } catch {
    // Secret providers can include sensitive context in their error messages.
  }
  throw new Error("Could not read the configured API key.");
}

export async function apiKey(context: PluginContext, values: ConfigRecord): Promise<string> {
  if (hasSecretPermission(context, "list")) {
    let entries: ManagedSecret[];
    try {
      entries = await findManagedSecrets(context);
    } catch {
      throw new Error("Could not check the saved API key.");
    }
    if (entries.length > 1) throw new Error("Multiple saved Tavily API keys need cleanup.");
    if (entries.length === 1) {
      if (!hasSecretPermission(context, "read")) throw new Error("Could not read the saved API key.");
      try {
        const result = await secretCall<{ value?: unknown }>(context, entries[0]!.provider, "get", {
          id: entries[0]!.metadata.id,
        });
        if (typeof result.value === "string" && result.value.trim()) return result.value.trim();
      } catch {
        // Do not expose a provider's error text or fall through to a different key source.
      }
      throw new Error("Could not read the saved API key.");
    }
  }
  const config = effectiveConfig(values);
  if (config.apiKeySecret) return configuredSecret(context, config.apiKeySecret);
  const key = process.env[config.apiKeyEnv]?.trim();
  if (key) return key;
  throw new Error("No API key is configured.");
}

export function startConfig(context: PluginContext): () => void {
  activeContext = context;
  const unsubscribe = context.config.onChange(async (next, previous) => {
    const before = effectiveConfig(previous);
    const after = effectiveConfig(next);
    const crawlChanged = before.crawlEnabled !== after.crawlEnabled;
    const limitsChanged = before.defaultCrawlPages !== after.defaultCrawlPages ||
      before.maxCrawlPages !== after.maxCrawlPages;
    if (!crawlChanged && !limitsChanged) return;
    await context.emit("tools@1", "ToolsChanged", {
      provider: context.name,
      reason: crawlChanged ? (after.crawlEnabled ? "added" : "removed") : "updated",
      added: crawlChanged && after.crawlEnabled ? [extra.name] : [],
      removed: crawlChanged && !after.crawlEnabled ? [extra.name] : [],
    }, undefined, { editableFields: [] }).catch(() => {});
  });
  return () => {
    unsubscribe();
    if (activeContext === context) activeContext = undefined;
  };
}

export const configExtension: ConfigExtension = {
  validate: validateConfig,
  describe: describeConfig,
  action: ({ id, input }) => runConfigAction(id, input),
};
