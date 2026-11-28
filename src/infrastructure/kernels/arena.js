// One kernel instance's arena as JS sees it: allocation that answers 0 instead of throwing, marks to give a call's
// memory back, and typed-array views over linear memory that are rebuilt whenever the memory has grown (growing
// detaches the old ArrayBuffer, so a view taken before a call may be dead after it).

import { traceFor } from "../../application/ports/index.js";

/* the kernels' producer: an arena that grew says so, from the views' rebuild, which only a grow causes; the
   memory never shrinks while the instance lives */
const ARENA_TRACE = traceFor("kernels");
const arenaMB = (bytes) => (bytes / 1048576).toLocaleString("en-US", { maximumFractionDigits: 1 }) + " MB";

/** A kernel instance's exports and its bump arena (paris-kernels src/arena). */
export class KernelArena {
  /** @param {WebAssembly.Exports} exports the instance's exports, `memory` among them */
  constructor(exports) {
    this.exports = exports;
    this.memory = /** @type {WebAssembly.Memory} */ (exports.memory);
    this.buffer = null;
    this.bufferBytes = 0;
    this.u8view = null;
    this.i32view = null;
    this.u32view = null;
  }

  /**
   * Sizes the arena: `initial` bytes now, never more than `ceiling`.
   * @param {number} initial
   * @param {number} ceiling
   * @returns {boolean} false when the engine would not give even `initial`
   */
  init(initial, ceiling) { return this.exports.arena_init(initial >>> 0, ceiling >>> 0) === 0; }

  /**
   * Room for `n` bytes at `align`, or 0 when the arena cannot hold them.
   * @param {number} n
   * @param {number} [align]
   * @returns {number} a byte offset into linear memory, or 0
   */
  alloc(n, align = 16) {
    if (!(n >= 0 && n <= 0xffffffff)) return 0;
    return this.exports.arena_alloc(n >>> 0, align) >>> 0;
  }

  /** @returns {number} the arena's top, to hand back to release() */
  mark() { return this.exports.arena_mark() >>> 0; }

  /** @param {number} mark a value mark() returned; everything allocated since is free again */
  release(mark) { this.exports.arena_release(mark); }

  /** Frees everything in the arena. */
  reset() { this.exports.arena_reset(); }

  /** @returns {number} bytes in use */
  used() { return this.exports.arena_used() >>> 0; }

  /** @returns {number} the most the arena may ever hold */
  capacity() { return this.exports.arena_capacity() >>> 0; }

  fresh() {
    const buf = this.memory.buffer;
    if (buf !== this.buffer) {
      /* the old buffer is detached by the grow, its length 0 now: the size it had is kept beside it */
      if (this.buffer && ARENA_TRACE.on) ARENA_TRACE.debug("arena grew from " + arenaMB(this.bufferBytes) + " to " + arenaMB(buf.byteLength) + " (of at most " + arenaMB(this.capacity()) + ")");
      this.buffer = buf;
      this.bufferBytes = buf.byteLength;
      this.u8view = new Uint8Array(buf);
      this.i32view = new Int32Array(buf);
      this.u32view = new Uint32Array(buf);
    }
  }

  /** @returns {Uint8Array} all of linear memory, valid until the next call that may grow it */
  u8() { this.fresh(); return this.u8view; }

  /** @returns {Int32Array} all of linear memory as int32 */
  i32() { this.fresh(); return this.i32view; }

  /** @returns {Uint32Array} all of linear memory as uint32 */
  u32() { this.fresh(); return this.u32view; }

  /**
   * Copies a typed array into the arena.
   * @param {ArrayBufferView} src
   * @param {number} [align]
   * @returns {number} where it now starts, or 0 when it does not fit
   */
  copyIn(src, align = 16) {
    const ptr = this.alloc(src.byteLength, align);
    if (ptr) this.u8().set(new Uint8Array(src.buffer, src.byteOffset, src.byteLength), ptr);
    return ptr;
  }

  /**
   * Copies `count` elements starting at byte `ptr` out of the arena into a new array of `Type`.
   * @template {Int32ArrayConstructor | Uint32ArrayConstructor | Float64ArrayConstructor | BigInt64ArrayConstructor | Uint8ArrayConstructor} T
   * @param {T} Type
   * @param {number} ptr
   * @param {number} count
   * @returns {InstanceType<T>}
   */
  copyOut(Type, ptr, count) {
    this.fresh();
    const out = new Type(count);
    out.set(new Type(this.buffer, ptr, count));
    return /** @type {InstanceType<T>} */ (out);
  }
}
