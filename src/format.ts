import type { Hit } from "./types";

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3).trimEnd()}...` : s);
const squash = (s: string) => s.replace(/\n{3,}/g, "\n\n").trim();

export function formatHits(hits: Hit[], max: number): string {
  if (hits.length === 0) return "No results.";
  return hits
    .map((h, i) => {
      const meta = [h.date?.replace(/^(\d{4}-\d{2}-\d{2})T.*/, "$1"), h.author].filter(Boolean).join(" · ");
      const text = h.text ? clip(squash(h.text), max) : "";
      return [`[${i + 1}] ${h.title || h.url}`, h.title && h.url, meta, text].filter(Boolean).join("\n");
    })
    .join("\n\n");
}
