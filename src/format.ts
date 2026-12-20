import type { Hit } from "./types";

const NON_WS = /\S/g;
const TRIPLE_NL = "\n\n\n";
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}T/;

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3).trimEnd()}...` : s);

function squashAndClip(s: string, max: number): string {
  if (max < 3) return clip(s.replace(/\n{3,}/g, "\n\n").trim(), max);
  NON_WS.lastIndex = 0;
  const first = NON_WS.exec(s);
  if (!first) return "";

  let pos = first.index;
  const len = s.length;
  let out = "";
  let remaining = max;

  while (pos < len && remaining > 0) {
    const windowEnd = Math.min(len, pos + remaining + 2);
    const rel = s.slice(pos, windowEnd).indexOf(TRIPLE_NL);
    if (rel === -1) {
      const end = Math.min(len, pos + remaining);
      out += s.slice(pos, end);
      pos = end;
      break;
    }
    const nl = pos + rel;
    if (nl > pos) {
      out += s.slice(pos, nl);
      remaining -= rel;
    }
    let runEnd = nl + 3;
    while (runEnd < len && s.charCodeAt(runEnd) === 10) runEnd++;
    if (remaining >= 2) {
      out += "\n\n";
      remaining -= 2;
      pos = runEnd;
    } else {
      out += "\n";
      remaining = 0;
      pos = runEnd;
    }
  }

  if (pos < len) {
    NON_WS.lastIndex = pos;
    if (NON_WS.test(s)) {
      return `${out.slice(0, max - 3).trimEnd()}...`;
    }
  }

  return out.trimEnd();
}

export function formatHits(hits: Hit[], max: number): string {
  if (hits.length === 0) return "No results.";
  return hits
    .map((h, i) => {
      const date = h.date && ISO_DATE_PREFIX.test(h.date) ? h.date.slice(0, 10) : h.date;
      const meta = [date, h.author].filter(Boolean).join(" · ");
      const text = h.text ? squashAndClip(h.text, max) : "";
      return [`[${i + 1}] ${h.title || h.url}`, h.title && h.url, meta, text].filter(Boolean).join("\n");
    })
    .join("\n\n");
}
