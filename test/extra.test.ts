import { expect, test } from "bun:test";
import { extra } from "../src/extra";
import { defaults } from "../src/settings";
import { fakeApi } from "./helpers";

test("crawl restricts links to the site and caps the page count", async () => {
  const { seen, client } = fakeApi(() => ({
    results: [
      { url: "https://a.test", raw_content: "Hello" },
      { url: "https://a.test/b", raw_content: "More" },
    ],
  }));
  const result = await extra.execute(
    { url: "https://a.test", limit: 1, instructions: "Docs" },
    defaults,
    client,
    AbortSignal.timeout(500),
  );
  expect(seen[0]).toMatchObject({
    path: "/crawl",
    body: { limit: 1, allow_external: false, instructions: "Docs" },
  });
  expect(result).toBe("[1] https://a.test\nHello");
});

test("crawl sends the configured page default when omitted", async () => {
  const { client, seen } = fakeApi(() => ({
    results: [{ url: "https://a.test", raw_content: "Hello" }],
  }));
  await extra.execute({ url: "https://a.test" }, { ...defaults, defaultCrawlPages: 3 }, client, AbortSignal.timeout(500));
  expect(seen[0]?.body.limit).toBe(3);
});
