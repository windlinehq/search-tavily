import type { Definition } from "./tools";
import { formatHits } from "./format";
import { ProviderError } from "./http";

export const extra: Definition = {
  name: "web_crawl",
  tags: ["crawl", "website", "links", "documentation", "markdown"],
  description:
    "Crawl linked pages on one website using Tavily. Each page may consume credits.",
  required: ["url"],
  properties: {
    url: { type: "string", pattern: "^https?://[^\\s]+$", maxLength: 8192 },
    limit: { type: "integer", minimum: 1, maximum: 10 },
    instructions: { type: "string", pattern: "\\S", maxLength: 2000 },
  },
  async execute({ url, limit: requested, instructions, maxCharacters }, config, http, signal) {
    const limit = requested ?? config.defaultCrawlPages;
    const res = (await http.post(
      "/crawl",
      {
        url,
        limit,
        instructions,
        allow_external: false,
        max_depth: 2,
        format: "markdown",
      },
      signal,
    )) as { results: { url: string; title?: string; raw_content?: string }[] };
    const hits = res.results
      .slice(0, limit)
      .map((page) => ({ url: page.url, title: page.title, text: page.raw_content }));
    if (!hits.length) throw new ProviderError("Tavily returned no pages.");
    return formatHits(hits, maxCharacters ?? Math.min(50000, config.maxCharacters * 4));
  },
};
