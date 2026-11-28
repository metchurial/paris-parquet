// People as a text names them, pure: the initials a person's circle shows, and a text cut into its plain stretches and
// its @mentions. The SQL box draws an @name in a comment as a link to its person, the lists draw people's
// circles, and live co-editing's comments draw mentions as chips (domain/collab).

/**
 * Returns the initials for a person's circle: the first letters of up to two words of the name.
 * @param {string} name
 * @returns {string}
 */
export function personInitials(name) {
  const words = String(name).split(/[\s._-]+/).filter(Boolean);
  return ((words[0] || "?")[0] + (words.length > 1 ? words[1][0] : (words[0] || "").slice(1, 2))).toUpperCase();
}

/*
 * A mention is `@` and a name as names are written (letters, digits and . _ @ + -, 64 at most), after the start or a
 * character no name holds, so an address (ann@corp.com) mentions nobody. A name's trailing dots are the sentence's.
 * `@paris::…`, the page's own commands (an embedded result), mentions nobody.
 */
const PEOPLE_MENTION = /(^|[^A-Za-z0-9._@+-])@([A-Za-z0-9][A-Za-z0-9._@+-]{0,63})(?![A-Za-z0-9._@+-]|::)/g;
const peopleTrimName = (name) => name.replace(/\.+$/, "");

/**
 * Returns the text cut into its plain stretches and its mentions, in order: `{ text }` and `{ mention, text }` (`text`
 * the `@name` as written), so a view escapes the one and draws the other as a chip or a link.
 * @param {string} text
 * @returns {({ text: string } | { mention: string, text: string })[]}
 */
export function mentionParts(text) {
  const s = String(text ?? ""), out = [];
  let at = 0;
  for (const m of s.matchAll(PEOPLE_MENTION)) {
    const name = peopleTrimName(m[2]);
    if (!name) continue;
    const from = m.index + m[1].length;
    if (from > at) out.push({ text: s.slice(at, from) });
    out.push({ mention: name, text: "@" + name });
    at = from + 1 + name.length;
  }
  if (at < s.length) out.push({ text: s.slice(at) });
  return out;
}
