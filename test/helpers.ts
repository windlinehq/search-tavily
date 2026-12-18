import { makeHttp, ProviderError } from "../src/http";
import { catalog } from "../src/tools";
import { defaults, type Config } from "../src/settings";
import type { Http } from "../src/types";

interface Seen {
  path: string;
  method: string;
  body: Record<string, unknown>;
  headers: Headers;
}

export function fakeApi(reply: (path: string) => unknown, key = "k-123") {
  const seen: Seen[] = [];
  const client = makeHttp("https://api.test", key, async (input, init) => {
    const path = new URL(input).pathname;
    seen.push({
      path,
      method: init.method!,
      headers: new Headers(init.headers),
      body: init.body ? JSON.parse(String(init.body)) : {},
    });
    const r = reply(path);
    return r instanceof Response ? r : Response.json(r);
  });
  return { client, seen };
}

function tool(name: string) {
  const entry = catalog.get(name)!;
  return (http: Http, config: Partial<Config> = {}) => ({
    async invoke(input: unknown) {
      if (!entry.validate(input)) return { isError: true, text: "Invalid input" };
      try {
        return { text: await entry.execute(input, { ...defaults, ...config }, http, AbortSignal.timeout(3000)) };
      } catch (error) {
        if (error instanceof ProviderError) return { isError: true, text: error.message };
        throw error;
      }
    },
  });
}
export const searchTool = tool("web_search");
export const fetchTool = tool("web_fetch");
export const textOf = (result: { text: string }) => result.text;
