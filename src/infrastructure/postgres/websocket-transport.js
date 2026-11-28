/**
 * The page's transport: a WebSocket to the relay (relay/relay.mjs), which forwards bytes to one PostgreSQL server.
 * The first message is the relay's token, as text; after it every message is binary and carries protocol bytes.
 */

/**
 * The names of the close codes a relayed WebSocket ends with: the relay's own (src/server/relay.mjs RELAY_CLOSE, the
 * range RFC 6455 leaves to applications) and the protocol's that come up, so the trace says `4401 badToken` where the
 * number alone would send a person to the source.
 */
export const PG_RELAY_CLOSE_NAMES = Object.freeze({
  1000: "normal", 1001: "goingAway", 1005: "noStatus", 1006: "abnormal", 1011: "serverError",
  4400: "notPostgres", 4401: "badToken", 4403: "signedOut", 4408: "idle", 4413: "tooManyBytes", 4429: "tooManyConnections", 4502: "upstream",
});

/**
 * A close code with its name, `4401 badToken`, or the number alone for one without a name.
 * @param {number} code
 * @returns {string}
 */
export function pgCloseCodeText(code) {
  const name = /** @type {Record<number, string>} */ (PG_RELAY_CLOSE_NAMES)[code];
  return name ? code + " " + name : String(code);
}

/**
 * Opens a WebSocket to the relay and presents the token. Resolves once the socket is open; a wrong token shows up as
 * the socket closing with code 4401, which the connection reports.
 *
 * With `trace` (the page's `db` tracer), the close is one line with the code by name and the bytes moved: a `warn` for
 * the relay's own codes (4400 and up: it refused or ended the connection), an `info` otherwise. Never the token.
 *
 * @param {string} url ws://127.0.0.1:8787 or a wss:// address
 * @param {string} token the token the relay printed when it started
 * @param {{ timeoutMs?: number, WebSocket?: typeof WebSocket, trace?: { on: boolean, info: (...a: unknown[]) => void, warn: (...a: unknown[]) => void } }} [options]
 * @returns {Promise<import("./connection.js").PgTransport & { address: string }>}
 */
export function pgWebSocketTransport(url, token, options = {}) {
  const Socket = options.WebSocket ?? globalThis.WebSocket;
  const trace = options.trace;
  /* the address as the trace and the connect line print it: never a query string, which is where a secret would go */
  const address = String(url).split(/[?#]/)[0];
  return new Promise((resolve, reject) => {
    const ws = new Socket(url);
    ws.binaryType = "arraybuffer";
    /** @type {Uint8Array[]} */
    const early = [];
    let onData = null, onClose = null, closeInfo = null, opened = false, bytesIn = 0, bytesOut = 0;
    const timer = setTimeout(() => {
      if (opened) return;
      ws.close();
      reject(new Error("the relay at " + url + " did not answer within " + (options.timeoutMs ?? 10000) + " ms"));
    }, options.timeoutMs ?? 10000);
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") return;
      const chunk = new Uint8Array(ev.data);
      bytesIn += chunk.length;
      if (onData) onData(chunk);
      else early.push(chunk);
    };
    ws.onclose = (ev) => {
      clearTimeout(timer);
      closeInfo = { code: ev.code, reason: ev.reason };
      const refused = ev.code >= 4400 && ev.code < 4600;
      if (trace && opened && (refused || trace.on)) {
        const said = "relay " + address + " closed " + pgCloseCodeText(ev.code) + (ev.reason ? " (" + ev.reason + ")" : "") + ", " + bytesIn + " bytes in, " + bytesOut + " out";
        if (refused) trace.warn(said);
        else trace.info(said);
      }
      if (!opened) reject(new Error("could not reach the relay at " + url + " (is it running?)"));
      else onClose?.(closeInfo);
    };
    ws.onerror = () => {
      /* the close event follows with the code; an error event carries nothing more to say */
    };
    ws.onopen = () => {
      opened = true;
      clearTimeout(timer);
      ws.send(token);
      resolve({
        address,
        send(bytes) {
          if (ws.readyState !== 1) throw new Error("the relay connection is closed");
          bytesOut += bytes.length;
          ws.send(bytes);
        },
        /* what a COPY waits on between chunks: the socket's own buffer down to 4 MiB, so a load holds about a chunk */
        async drained() {
          while (ws.readyState === 1 && ws.bufferedAmount > 4 * 1024 * 1024) await new Promise((r) => setTimeout(r, 5));
        },
        onData(callback) {
          onData = callback;
          for (const chunk of early.splice(0)) callback(chunk);
        },
        onClose(callback) {
          onClose = callback;
          if (closeInfo) callback(closeInfo);
        },
        close() {
          if (ws.readyState <= 1) ws.close(1000);
        },
      });
    };
  });
}
