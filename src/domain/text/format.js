// How a value reads in a message or on screen: a count with its thousands separated, a byte size in its unit, and text
// made safe to put in HTML. Pure: the same input always reads the same, so the engine's notes and the page agree.

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);
export const num = (n) => (n == null ? "-" : Number(n).toLocaleString("en-US"));
export function bytesHuman(n) {
  if (n == null) return "-";
  if (n < 1024) return n + " B";
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v)) + " " + u[i];
}
