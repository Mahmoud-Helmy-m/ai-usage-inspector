// A minimal protobuf reader for the Antigravity CLI's stored metadata. Zero dependencies.
//
// agy keeps each model call's metadata as a serialized protobuf message with no schema on
// disk; the field numbers this provider reads were taken from the descriptors compiled into
// agy itself (see docs/internals.md). The reader knows nothing about message types: it walks
// fields by number, skips everything it is not asked for — of any wire type, so a field a
// later agy adds never breaks it — and refuses input that is not well formed rather than
// guessing at it.

const MAX_DEPTH = 16;

export class ProtobufError extends Error {}

function fail(why) {
  throw new ProtobufError(why);
}

// A varint as a Number. Token counts and timestamps fit in 53 bits; anything wider is
// clamped rather than silently wrapped.
function varint(buf, i) {
  let n = 0;
  let scale = 1;
  for (let k = 0; k < 10; k++) {
    if (i >= buf.length) fail("truncated varint");
    const b = buf[i++];
    n += (b & 0x7f) * scale;
    if (!(b & 0x80)) return [Math.min(n, Number.MAX_SAFE_INTEGER), i];
    scale *= 128;
  }
  fail("varint too long");
}

/**
 * The top-level fields of one message, in order: [{ field, wire, value }]. A varint's value
 * is a Number; a length-delimited field's is a Buffer (a nested message, a string or packed
 * numbers — the caller knows which); fixed-width fields carry their raw bytes. Throws
 * ProtobufError on malformed input.
 */
export function fields(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let key;
    [key, i] = varint(buf, i);
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field < 1) fail("field number 0");
    if (wire === 0) {
      let v;
      [v, i] = varint(buf, i);
      out.push({ field, wire, value: v });
    } else if (wire === 2) {
      let len;
      [len, i] = varint(buf, i);
      if (i + len > buf.length) fail("length past end");
      out.push({ field, wire, value: buf.subarray(i, i + len) });
      i += len;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (i + size > buf.length) fail("fixed field past end");
      out.push({ field, wire, value: buf.subarray(i, i + size) });
      i += size;
    } else {
      // Groups (3, 4) are deprecated and agy does not write them; anything else is not protobuf.
      fail(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

const asBuffer = (b) => (Buffer.isBuffer(b) ? b : Buffer.from(b));

/**
 * Every value at a field path ("1.4.2" or [1, 4, 2]): the nested messages are walked, and
 * repeated fields yield one value each. Missing fields yield [].
 */
export function getAll(buf, pathSpec) {
  const steps = Array.isArray(pathSpec) ? pathSpec : String(pathSpec).split(".").map(Number);
  if (steps.length > MAX_DEPTH) fail("path too deep");
  let current = [asBuffer(buf)];
  for (let s = 0; s < steps.length; s++) {
    const last = s === steps.length - 1;
    const next = [];
    for (const msg of current) {
      for (const f of fields(msg)) {
        if (f.field !== steps[s]) continue;
        if (!last && f.wire !== 2) continue;
        next.push(f.value);
      }
    }
    current = next;
  }
  return current;
}

/** The first value at a path, or null. */
export function get(buf, pathSpec) {
  const all = getAll(buf, pathSpec);
  return all.length ? all[0] : null;
}

/** A field read as an integer: a varint, or null when absent or of another type. */
export function int(buf, pathSpec) {
  const v = get(buf, pathSpec);
  return typeof v === "number" ? v : null;
}

/** A field read as UTF-8 text, or null. */
export function str(buf, pathSpec) {
  const v = get(buf, pathSpec);
  return Buffer.isBuffer(v) ? v.toString("utf8") : null;
}

/**
 * A repeated integer field, written packed (one length-delimited run) or one varint per
 * entry — protobuf allows either, so both are read.
 */
export function ints(buf, pathSpec) {
  const out = [];
  for (const v of getAll(buf, pathSpec)) {
    if (typeof v === "number") out.push(v);
    else if (Buffer.isBuffer(v)) {
      let i = 0;
      while (i < v.length) {
        let n;
        [n, i] = varint(v, i);
        out.push(n);
      }
    }
  }
  return out;
}

/** A google.protobuf.Timestamp at a path as epoch milliseconds, or null. */
export function timestampMs(buf, pathSpec) {
  const ts = get(buf, pathSpec);
  if (!Buffer.isBuffer(ts)) return null;
  const seconds = int(ts, [1]);
  if (seconds == null || seconds <= 0) return null;
  const nanos = int(ts, [2]) || 0;
  const ms = seconds * 1000 + Math.floor(nanos / 1e6);
  // Past what a Date can hold: malformed, so missing.
  return ms <= 8.64e15 ? ms : null;
}
