/**
 * What a put is given, as bytes: whole when it is small, in parts of a fixed size when it is large. A stream is read
 * once and front to back, and never held whole unless it turns out to fit one put.
 */

/**
 * The body as an async sequence of byte chunks, whatever form it came in.
 *
 * @param {import("../../application/ports/blob-store.js").BlobBody} body
 * @returns {AsyncIterable<Uint8Array>}
 */
export async function* bodyChunks(body) {
  if (body instanceof Uint8Array) {
    yield body;
  } else if (body instanceof ArrayBuffer) {
    yield new Uint8Array(body);
  } else if (typeof Blob !== "undefined" && body instanceof Blob) {
    const step = 8 * 1024 * 1024;
    for (let at = 0; at < body.size; at += step) yield new Uint8Array(await body.slice(at, Math.min(body.size, at + step)).arrayBuffer());
  } else if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        yield value instanceof Uint8Array ? value : new Uint8Array(value);
      }
    } finally {
      reader.releaseLock();
    }
  } else if (body && typeof body[Symbol.asyncIterator] === "function") {
    for await (const chunk of body) yield chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
  } else {
    throw new TypeError("a put takes bytes, a Blob, or a stream of bytes");
  }
}

/**
 * Regroups chunks into parts of exactly `size` bytes, the last one shorter (or the only one, possibly empty).
 *
 * @param {AsyncIterable<Uint8Array>} chunks
 * @param {number} size
 * @returns {AsyncIterable<Uint8Array>}
 */
export async function* fixedParts(chunks, size) {
  let part = new Uint8Array(size), filled = 0, any = false;
  for await (const chunk of chunks) {
    let at = 0;
    while (at < chunk.length) {
      const take = Math.min(size - filled, chunk.length - at);
      part.set(chunk.subarray(at, at + take), filled);
      filled += take;
      at += take;
      if (filled === size) {
        any = true;
        yield part;
        part = new Uint8Array(size);
        filled = 0;
      }
    }
  }
  if (filled > 0 || !any) yield part.subarray(0, filled);
}

/**
 * The first `limit + 1` bytes of a body, to decide between one put and a multipart one, and the rest still to come.
 *
 * @param {import("../../application/ports/blob-store.js").BlobBody} body
 * @param {number} limit
 * @returns {Promise<{ head: Uint8Array, rest: AsyncIterable<Uint8Array>, fits: boolean }>}
 */
export async function bodyHead(body, limit) {
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
    return { head: bytes, rest: (async function* () {})(), fits: bytes.length <= limit };
  }
  const it = bodyChunks(body)[Symbol.asyncIterator]();
  const taken = [];
  let total = 0;
  while (total <= limit) {
    const { done, value } = await it.next();
    if (done) break;
    taken.push(value);
    total += value.length;
  }
  const head = concatBytes(taken, total);
  const fits = total <= limit;
  const rest = { [Symbol.asyncIterator]: () => it };
  return { head, rest, fits };
}

/**
 * Joins byte arrays.
 *
 * @param {Uint8Array[]} parts
 * @param {number} [total]
 * @returns {Uint8Array}
 */
export function concatBytes(parts, total) {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total ?? parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * Runs `work` over a sequence with at most `limit` running at once, keeping results in sequence order. The sequence
 * is pulled only as workers free up, so a stream is never read far ahead of the uploads.
 *
 * @template T, R
 * @param {AsyncIterable<T>} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} work
 * @returns {Promise<R[]>}
 */
export async function mapLimited(items, limit, work) {
  const it = items[Symbol.asyncIterator]();
  const results = [];
  let index = 0, failed = null;
  const worker = async () => {
    for (;;) {
      if (failed) return;
      const { done, value } = await it.next();
      if (done || failed) return;
      const i = index++;
      try {
        results[i] = await work(value, i);
      } catch (e) {
        failed = failed || e;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, limit) }, worker));
  if (failed) throw failed;
  return results;
}
