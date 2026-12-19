import { ProviderError } from "./http";
import Ajv2020 from "ajv/dist/2020.js";
import type { ToolResult, ToolSpec } from "@windline/sdk";
import { provider } from "./provider";
import { formatHits } from "./format";
import { extra } from "./extra";
import type { Config } from "./settings";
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

const ajv = new Ajv2020({ ownProperties: true });
export const catalog = new Map(
  definitions.map((def) => {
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
        properties: {
          ...def.properties,
          maxCharacters: {
            type: "integer",
            minimum: 100,
            maximum: 50000,
            description: "Character limit per result.",
          },
        },
      },
    };
    return [spec.name, { spec, validate: ajv.compile<Input>(spec.inputSchema), execute: def.execute }] as const;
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
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}
