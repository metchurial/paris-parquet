// Fails when a comment is drawn as a banner or divider (a run of dashes, equals signs, stars, hashes, tildes or
// underscores opening or closing it). The owner bans that form; a section that needs a title is a module of its own.
// `--fix` rewrites each banner as a plain comment that keeps its words, and deletes one that has none.
//
// JavaScript, HTML and CSS comments (// and /* */) are checked everywhere below ROOTS. The deployment files' comments
// (# in Dockerfiles, YAML, shell and ignore files, -- in SQL) are checked under deploy/, which holds only files written
// for this repository; elsewhere those extensions are fixtures and generated scenarios, not ours to restyle.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

const ROOTS = ["src", "tests", "tools", "deploy"];
const RUN = "[-=*#~_]";

/** How a comment opens, and when a line is a banner, for each comment syntax. */
const SLASH = {
  comment: /^\s*(\/\/|\/\*)/,
  opens: new RegExp(`^(\\s*)(//|/\\*+)\\s*${RUN}{3,}`),
  closes: new RegExp(`${RUN}{4,}\\s*(\\*/)?\\s*$`),
};
const HASH = { comment: /^\s*#/, opens: new RegExp(`^\\s*#\\s*${RUN}{3,}`), closes: new RegExp(`${RUN}{4,}\\s*$`), marker: "#" };
const DASHES = { comment: /^\s*--/, opens: new RegExp(`^\\s*--\\s*${RUN}{3,}`), closes: new RegExp(`${RUN}{4,}\\s*$`), marker: "--" };

const SLASH_EXTENSIONS = new Set([".js", ".mjs", ".html", ".css"]);
const HASH_EXTENSIONS = new Set([".yaml", ".yml", ".sh", ".dockerignore"]);
const HASH_NAMES = new Set([".dockerignore", ".gitignore"]);

/** The comment syntax of a file, or null when it is not checked. */
function styleOf(path, root) {
  const name = basename(path), ext = extname(name);
  if (SLASH_EXTENSIONS.has(ext)) return name.startsWith(".") ? null : SLASH;
  if (root !== "deploy") return null;
  if (HASH_EXTENSIONS.has(ext) || HASH_NAMES.has(name) || name.startsWith("Dockerfile")) return HASH;
  if (ext === ".sql") return DASHES;
  return null;
}

const fix = process.argv.includes("--fix");

function* files(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!name.startsWith(".")) yield* files(path);
    } else yield path;
  }
}

const isBanner = (line, style) => style.comment.test(line) && (style.opens.test(line) || style.closes.test(line));

/** The banner's words as a plain comment, or null when it has none. */
function plain(line, path, style) {
  const indent = line.match(/^\s*/)[0];
  if (style !== SLASH) {
    const words = line.trim().slice(style.marker.length).replace(new RegExp(`^\\s*${RUN}+`), "").replace(new RegExp(`${RUN}+\\s*$`), "").trim();
    return words ? `${indent}${style.marker} ${words}` : null;
  }
  const closed = /\*\/\s*$/.test(line);
  const words = line
    .replace(/^\s*(\/\/|\/\*+)/, "")
    .replace(/\*\/\s*$/, "")
    .replace(new RegExp(`^\\s*${RUN}+`), "")
    .replace(new RegExp(`${RUN}+\\s*$`), "")
    .trim();
  const opener = line.trimStart().startsWith("//") ? "//" : "/*";
  if (opener === "/*" && !closed) return `${indent}/* ${words}`;
  if (!words) return null;
  const css = path.endsWith(".html") || path.endsWith(".css");
  return opener === "//" || !css ? `${indent}// ${words}` : `${indent}/* ${words} */`;
}

const found = [];
for (const root of ROOTS) {
  for (const path of files(root)) {
    const style = styleOf(path, root);
    if (!style) continue;
    const lines = readFileSync(path, "utf8").split("\n");
    let changed = false;
    const out = [];
    for (const [i, line] of lines.entries()) {
      if (!isBanner(line, style)) {
        out.push(line);
        continue;
      }
      found.push(`${path}:${i + 1}: ${line.trim()}`);
      if (!fix) {
        out.push(line);
        continue;
      }
      changed = true;
      const replacement = plain(line, path, style);
      if (replacement !== null) out.push(replacement);
    }
    if (changed) writeFileSync(path, out.join("\n"));
  }
}

if (fix) {
  console.log(`rewrote ${found.length} banner comment(s)`);
} else if (found.length) {
  console.error(`${found.length} banner comment(s); run node tools/build/check-comments.mjs --fix\n${found.join("\n")}`);
  process.exit(1);
}
