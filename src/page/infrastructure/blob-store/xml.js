/**
 * A minimal XML reader, enough for what S3 and Azure Blob answer with (ListObjectsV2, List Blobs, multipart results,
 * errors): elements, attributes, text, CDATA, the five named entities and numeric references. Comments, processing
 * instructions and the XML declaration are skipped; a DOCTYPE is refused, so no entity can be declared.
 */

/**
 * @typedef {{ name: string, attrs: Record<string, string>, children: XmlElement[], text: string }} XmlElement
 *   `name` is the local name (any namespace prefix dropped); `text` is the element's own character data.
 */

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Replaces entity and character references.
 *
 * @param {string} s
 * @returns {string}
 */
export function xmlDecode(s) {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, ref) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!(code >= 0 && code <= 0x10ffff)) throw new Error("bad character reference " + whole);
      return String.fromCodePoint(code);
    }
    if (!Object.hasOwn(NAMED, ref)) throw new Error("unknown entity " + whole);
    return NAMED[ref];
  });
}

/**
 * Escapes text for an element's content or an attribute value.
 *
 * @param {string} s
 * @returns {string}
 */
export function xmlEscape(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
}

const localName = (qname) => qname.slice(qname.indexOf(":") + 1);

/**
 * Parses a document and returns its root element.
 *
 * @param {string} text
 * @returns {XmlElement}
 */
export function parseXml(text) {
  let i = 0;
  const n = text.length;
  /** @type {XmlElement[]} */
  const stack = [];
  let root = null;
  const fail = (what) => {
    throw new Error("XML: " + what + " at offset " + i);
  };
  while (i < n) {
    const lt = text.indexOf("<", i);
    const chunk = lt < 0 ? text.slice(i) : text.slice(i, lt);
    if (chunk) {
      if (stack.length) stack[stack.length - 1].text += xmlDecode(chunk);
      else if (chunk.trim() && chunk.trim() !== "﻿") fail("text outside the root element");
    }
    if (lt < 0) break;
    i = lt;
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) fail("unterminated comment");
      i = end + 3;
    } else if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      if (end < 0) fail("unterminated CDATA");
      if (!stack.length) fail("CDATA outside the root element");
      stack[stack.length - 1].text += text.slice(i + 9, end);
      i = end + 3;
    } else if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end < 0) fail("unterminated processing instruction");
      i = end + 2;
    } else if (text.startsWith("<!", i)) {
      fail("DOCTYPE and declarations are not accepted");
    } else if (text.startsWith("</", i)) {
      const end = text.indexOf(">", i);
      if (end < 0) fail("unterminated end tag");
      const name = localName(text.slice(i + 2, end).trim());
      const open = stack.pop();
      if (!open || open.name !== name) fail("end tag </" + name + "> does not match");
      i = end + 1;
    } else {
      const m = /^<([A-Za-z_][\w.:-]*)/.exec(text.slice(i, i + 256));
      if (!m) fail("bad tag");
      /** @type {XmlElement} */
      const el = { name: localName(m[1]), attrs: {}, children: [], text: "" };
      i += m[0].length;
      const attr = /\s*([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')|\s*(\/?>)/y;
      let closed = false, selfClosing = false;
      while (!closed) {
        attr.lastIndex = i;
        const a = attr.exec(text);
        if (!a) fail("bad attribute");
        i = attr.lastIndex;
        if (a[5]) {
          closed = true;
          selfClosing = a[5] === "/>";
        } else {
          el.attrs[localName(a[1])] = xmlDecode(a[3] ?? a[4]);
        }
      }
      if (stack.length) stack[stack.length - 1].children.push(el);
      else if (root) fail("a second root element");
      else root = el;
      if (!selfClosing) stack.push(el);
    }
  }
  if (stack.length) fail("unclosed <" + stack[stack.length - 1].name + ">");
  if (!root) fail("no root element");
  return root;
}

/**
 * The first child element with a local name, or null.
 *
 * @param {XmlElement | null | undefined} el
 * @param {string} name
 * @returns {XmlElement | null}
 */
export function xmlChild(el, name) {
  return el ? el.children.find((c) => c.name === name) || null : null;
}

/**
 * Every child element with a local name.
 *
 * @param {XmlElement | null | undefined} el
 * @param {string} name
 * @returns {XmlElement[]}
 */
export function xmlChildren(el, name) {
  return el ? el.children.filter((c) => c.name === name) : [];
}

/**
 * The text of the element at a path of child names, or null when any step is missing.
 *
 * @param {XmlElement | null | undefined} el
 * @param {...string} path
 * @returns {string | null}
 */
export function xmlText(el, ...path) {
  let at = el;
  for (const p of path) at = xmlChild(at, p);
  return at ? at.text : null;
}
