import { provider } from "./provider";
import type { Http } from "./types";

export class ProviderError extends Error {}

const hints: Record<number, string> = {
  401: "the API key was rejected",
  402: "the account is out of credits",
  403: "access denied",
  429: "rate limited, try again later",
};

export function makeHttp(
  baseUrl: string,
  key?: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Http {
  const baseHeaders: Record<string, string> = key ? provider.headers(key, "") : {};
  const jsonHeaders: Record<string, string> = { "content-type": "application/json", ...baseHeaders };

  async function send(method: string, path: string, body: unknown, signal: AbortSignal) {
    if (!key) throw new ProviderError(`Configure the ${provider.label} API key in Windline.`);
    let res: Response;
    try {
      res = await request(baseUrl + path, {
        method,
        signal,
        redirect: "error",
        headers: body === undefined ? baseHeaders : jsonHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ProviderError(`Could not reach ${provider.label}.`);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const hint = hints[res.status];
      throw new ProviderError(`${provider.label} ${res.status}: ${hint ?? "request failed"}`);
    }
    const result = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!result || typeof result !== "object" || Array.isArray(result) || result.success === false)
      throw new ProviderError(`${provider.label} did not return a successful result.`);
    return result;
  }
  return {
    post: (path, body, signal) => send("POST", path, body, signal),
  };
}
