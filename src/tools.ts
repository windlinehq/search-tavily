import { ProviderError } from "./http";
import type { ToolResult, ToolSpec } from "@windline/sdk";
import { provider } from "./provider";
import { formatHits } from "./format";
import { extra } from "./extra";
import type { Config } from "./config";
import type { Http, Recency } from "./types";

// Each definition requires its own fields in the schema checked before dispatch.
export interface Input extends Record<string, unknown> {
  query?: string;
  urls?: string[];
  url?: string;
  limit?: number;
  numResults?: number;
  includeDomains?: string[];
  excludeDomains?: string[];
  recency?: Recency;
  maxCharacters?: number;
}

export interface Definition {
  name: string;
  tags: string[];
  description: string;
  properties: Record<string, unknown>;
  required: string[];
  execute(input: Input, config: Config, http: Http, signal: AbortSignal): Promise<string>;
}

const phrase = { type: "string", pattern: "\\S", maxLength: 8192 };
const domains = { type: "array", items: { ...phrase, maxLength: 255 }, minItems: 1, maxItems: 100 };
const webUrl = { type: "string", pattern: "^[Hh][Tt][Tt][Pp][Ss]?://[^\\s]+$", maxLength: 8192 };
const definitions: Definition[] = [
  {
    name: "web_search",
    tags: ["search", "internet", "sources", "news"],
    description: `Search the web with ${provider.label} for sources, URLs, dates and excerpts. Use web_fetch to read pages.`,
    properties: {
      query: phrase,
      numResults: { type: "integer", minimum: 1, maximum: provider.maxResults },
      includeDomains: domains,
      excludeDomains: domains,
      recency: { type: "string", enum: ["day", "week", "month", "year"] },
      ...provider.searchProps,
    },
    required: ["query"],
    async execute(input, config, http, signal) {
      const {
        query,
        numResults = config.numResults,
        recency,
        maxCharacters = config.maxCharacters,
      } = input;
      // An explicit filter replaces both defaults so the opposite list cannot override it.
      const filters = input.includeDomains || input.excludeDomains ? input : config;
      const result = await provider.search(
        {
          query: query!,
          numResults,
          includeDomains: filters.includeDomains?.length ? filters.includeDomains : undefined,
          excludeDomains: filters.excludeDomains?.length ? filters.excludeDomains : undefined,
          recency,
          maxCharacters,
          mode: config.mode,
          input,
          signal,
        },
        http,
      );
      return formatHits(result.hits.slice(0, numResults), maxCharacters);
    },
  },
  {
    name: "web_fetch",
    tags: ["fetch", "extract", "scrape", "read", "url", "markdown"],
    description: `Read up to 10 known web URLs through ${provider.label}. Returns page text and per-URL failures.`,
    properties: { urls: { type: "array", items: webUrl, minItems: 1, maxItems: 10 } },
    required: ["urls"],
    async execute(input, config, http, signal) {
      const maxCharacters = input.maxCharacters ?? Math.min(50000, config.maxCharacters * 4);
      const { hits, failed } = await provider.fetch({ urls: input.urls!, maxCharacters, signal }, http);
      const note = failed.length ? "Could not fetch:\n" + failed.join("\n") : "";
      if (!hits.length) throw new ProviderError(note || "No content returned.");
      return [formatHits(hits.slice(0, input.urls!.length), maxCharacters), note].filter(Boolean).join("\n\n");
    },
  },
  extra,
];

type SchemaNode = {
  type?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  enum?: readonly unknown[];
  minItems?: number;
  maxItems?: number;
  items?: SchemaNode;
};

type ValueCheck = (value: unknown) => boolean;

function codePointCount(s: string, limit: number): number {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    if (++count > limit) return count;
  }
  return count;
}

function compileValue(node: SchemaNode): ValueCheck {
  if (node.type === "string") {
    const allowed = node.enum ? new Set(node.enum) : undefined;
    const regex = node.pattern !== undefined ? new RegExp(node.pattern, "u") : undefined;
    const minLen = node.minLength;
    const maxLen = node.maxLength;
    return (value) => {
      if (typeof value !== "string") return false;
      if (allowed && !allowed.has(value)) return false;
      if (maxLen !== undefined && value.length > maxLen && (value.length > maxLen * 2 || codePointCount(value, maxLen) > maxLen))
        return false;
      if (minLen !== undefined && (value.length < minLen || (value.length < minLen * 2 && codePointCount(value, minLen) < minLen)))
        return false;
      if (regex && !regex.test(value)) return false;
      return true;
    };
  }
  if (node.type === "integer") {
    const min = node.minimum;
    const max = node.maximum;
    return (value) =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      (min === undefined || value >= min) &&
      (max === undefined || value <= max);
  }
  if (node.type === "boolean") {
    return (value) => typeof value === "boolean";
  }
  if (node.type === "array") {
    const minItems = node.minItems;
    const maxItems = node.maxItems;
    const checkItem = node.items ? compileValue(node.items) : undefined;
    return (value) => {
      if (!Array.isArray(value)) return false;
      if (minItems !== undefined && value.length < minItems) return false;
      if (maxItems !== undefined && value.length > maxItems) return false;
      if (checkItem) {
        for (let i = 0; i < value.length; i++) {
          if (!checkItem(value[i])) return false;
        }
      }
      return true;
    };
  }
  throw new Error(`Unsupported schema type: ${String(node.type)}`);
}

function compileObject(
  properties: Record<string, unknown>,
  required: readonly string[],
): (data: unknown) => data is Input {
  const checks = new Map<string, ValueCheck>();
  for (const [key, schema] of Object.entries(properties)) {
    checks.set(key, compileValue(schema as SchemaNode));
  }
  return (data: unknown): data is Input => {
    if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
    const obj = data as Record<string, unknown>;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const check = checks.get(key);
      if (!check) return false;
      const value = obj[key];
      if (value !== undefined && !check(value)) return false;
    }
    for (let i = 0; i < required.length; i++) {
      const req = required[i]!;
      if (
        !Object.hasOwn(obj, req) ||
        obj[req] === undefined ||
        (!Object.prototype.propertyIsEnumerable.call(obj, req) && !checks.get(req)!(obj[req]))
      )
        return false;
    }
    return true;
  };
}

export const catalog = new Map(
  definitions.map((def) => {
    const properties = {
      ...def.properties,
      maxCharacters: {
        type: "integer",
        minimum: 100,
        maximum: 50000,
        description: "Character limit per result.",
      },
    };
    const spec: ToolSpec = {
      name: def.name,
      provider: "windline-search-" + provider.id,
      description: def.description,
      deferred: true,
      tags: [provider.id, "web", ...def.tags],
      idempotency: def === extra ? "non_idempotent" : "read_only",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: def.required,
        properties,
      },
    };
    return [spec.name, { spec, validate: compileObject(properties, def.required), execute: def.execute }] as const;
  }),
);

export function failure(
  errorCode: NonNullable<ToolResult["errorCode"]>,
  text: string,
  cancelled = false,
): ToolResult {
  return { content: [{ type: "text", text }], isError: true, errorCode, ...(cancelled && { cancelled }) };
}

export function validUrl(value: string) {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
}
