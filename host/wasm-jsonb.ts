// JSONB Binary Codec & TypeScript Host Engine

// Περιλαμβάνει τον δυαδικό μεταγλωττιστή encodeJsonb, τον αποκωδικοποιητή
// decodeJsonb(ο οποίος μπορεί να αποκωδικοποιήσει και μεμονωμένο υποδέντρο
// από οποιοδήποτε offset), τον parser εκφράσεων μονοπατιού
// (π.χ. "departments[2].teams[-1].lead.email") και το WasmJsonbEngine:

import {
  memory,
  jsonbInitArena,
  jsonbResetArena,
  jsonbAllocAligned,
  jsonbExtractPath,
  jsonbFilterStringAndSumBatch,
} from "../build/release.js";

export const JSONB_NULL = 0;
export const JSONB_FALSE = 1;
export const JSONB_TRUE = 2;
export const JSONB_FLOAT64 = 3;
export const JSONB_STRING = 4;
export const JSONB_ARRAY = 5;
export const JSONB_OBJECT = 6;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export type PathSegment = string | number;

// =====================================================================
// 1. BINARY JSONB ENCODER & DECODER (Sorted Keys + Offset Tables)
// =====================================================================

class GrowableByteWriter {
  buf: Uint8Array;
  pos = 0;

  constructor(initialCapacity = 512) {
    this.buf = new Uint8Array(initialCapacity);
  }

  ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let nextCap = this.buf.length << 1;
    while (nextCap < this.pos + extra) nextCap <<= 1;
    const grown = new Uint8Array(nextCap);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
  }

  writeU8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeU32At(offset: number, v: number): void {
    const dv = new DataView(
      this.buf.buffer,
      this.buf.byteOffset,
      this.buf.byteLength,
    );
    dv.setUint32(offset, v >>> 0, true);
  }

  writeF64(v: number): void {
    this.ensure(8);
    const dv = new DataView(
      this.buf.buffer,
      this.buf.byteOffset,
      this.buf.byteLength,
    );
    dv.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  reserve(byteCount: number): number {
    this.ensure(byteCount);
    const start = this.pos;
    this.buf.fill(0, start, start + byteCount);
    this.pos += byteCount;
    return start;
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

function compareLengthThenUtf8(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return a.length - b.length;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function writeJsonbNode(writer: GrowableByteWriter, val: unknown): void {
  if (val === null || val === undefined) {
    writer.writeU8(JSONB_NULL);
    return;
  }

  if (typeof val === "boolean") {
    writer.writeU8(val ? JSONB_TRUE : JSONB_FALSE);
    return;
  }

  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      writer.writeU8(JSONB_NULL);
      return;
    }
    writer.writeU8(JSONB_FLOAT64);
    writer.writeF64(val);
    return;
  }

  if (typeof val === "string") {
    const strBytes = utf8Encoder.encode(val);
    writer.writeU8(JSONB_STRING);
    const lenOff = writer.reserve(4);
    writer.writeU32At(lenOff, strBytes.length);
    writer.writeBytes(strBytes);
    return;
  }

  if (Array.isArray(val)) {
    const arrStart = writer.pos;
    const count = val.length;
    // Header: [tag: 1B][pad: 3B][count: u32][offsets: count * 4B]
    const headerOff = writer.reserve(8 + count * 4);
    writer.buf[headerOff] = JSONB_ARRAY;
    writer.writeU32At(headerOff + 4, count);

    for (let i = 0; i < count; i++) {
      const elemRelOff = writer.pos - arrStart;
      writer.writeU32At(headerOff + 8 + i * 4, elemRelOff);
      writeJsonbNode(writer, val[i]);
    }
    return;
  }

  if (typeof val === "object") {
    const rawEntries = Object.entries(val as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );

    const prepared = rawEntries.map(([k, v]) => ({
      keyBytes: utf8Encoder.encode(k),
      value: v,
    }));

    // Ταξινόμηση (keyLen ASC, utf8Bytes ASC) όπως στο PostgreSQL JSONB!
    prepared.sort((a, b) => compareLengthThenUtf8(a.keyBytes, b.keyBytes));

    const objStart = writer.pos;
    const keyCount = prepared.length;
    // Header: [tag: 1B][pad: 3B][keyCount: u32][directory: keyCount * 12B]
    const headerOff = writer.reserve(8 + keyCount * 12);
    writer.buf[headerOff] = JSONB_OBJECT;
    writer.writeU32At(headerOff + 4, keyCount);

    // 1. Αποθήκευση όλων των UTF-8 κλειδιών συνεχόμενα (άριστο CPU cache locality στο binary search!)
    const keyRelOffsets = new Uint32Array(keyCount);
    for (let i = 0; i < keyCount; i++) {
      keyRelOffsets[i] = writer.pos - objStart;
      writer.writeBytes(prepared[i].keyBytes);
    }

    // 2. Αναδρομική αποθήκευση των τιμών & συμπλήρωση του 12-byte directory
    for (let i = 0; i < keyCount; i++) {
      const valRelOff = writer.pos - objStart;
      const entryOff = headerOff + 8 + i * 12;
      writer.writeU32At(entryOff, keyRelOffsets[i]);
      writer.writeU32At(entryOff + 4, prepared[i].keyBytes.length);
      writer.writeU32At(entryOff + 8, valRelOff);
      writeJsonbNode(writer, prepared[i].value);
    }
    return;
  }

  writer.writeU8(JSONB_NULL);
}

/** Μετατρέπει οποιοδήποτε JavaScript αντικείμενο σε δυαδικό buffer JSONB */
export function encodeJsonb(value: unknown): Uint8Array {
  const writer = new GrowableByteWriter(512);
  writeJsonbNode(writer, value);
  return writer.toUint8Array();
}

/** Αποκωδικοποιεί δυαδικό JSONB (ή οποιοδήποτε εσωτερικό offset υποδέντρου!) σε τιμή JS */
export function decodeJsonb(buf: Uint8Array, startOffset = 0): unknown {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = buf[startOffset];

  switch (tag) {
    case JSONB_NULL:
      return null;
    case JSONB_FALSE:
      return false;
    case JSONB_TRUE:
      return true;
    case JSONB_FLOAT64:
      return dv.getFloat64(startOffset + 1, true);
    case JSONB_STRING: {
      const byteLen = dv.getUint32(startOffset + 1, true);
      return utf8Decoder.decode(
        buf.subarray(startOffset + 5, startOffset + 5 + byteLen),
      );
    }
    case JSONB_ARRAY: {
      const count = dv.getUint32(startOffset + 4, true);
      const arr = new Array(count);
      for (let i = 0; i < count; i++) {
        const elemOff = dv.getUint32(startOffset + 8 + i * 4, true);
        arr[i] = decodeJsonb(buf, startOffset + elemOff);
      }
      return arr;
    }
    case JSONB_OBJECT: {
      const count = dv.getUint32(startOffset + 4, true);
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < count; i++) {
        const entryOff = startOffset + 8 + i * 12;
        const kOff = dv.getUint32(entryOff, true);
        const kLen = dv.getUint32(entryOff + 4, true);
        const vOff = dv.getUint32(entryOff + 8, true);

        const key = utf8Decoder.decode(
          buf.subarray(startOffset + kOff, startOffset + kOff + kLen),
        );
        obj[key] = decodeJsonb(buf, startOffset + vOff);
      }
      return obj;
    }
    default:
      throw new Error(`Άγνωστο JSONB tag (${tag}) στο offset ${startOffset}`);
  }
}

/**
 * Μετατρέπει string διαδρομή π.χ. `"departments[2].teams[-1].lead.email"` σε πίνακα βημάτων.
 */
export function parseJsonPath(expr: string | PathSegment[]): PathSegment[] {
  if (Array.isArray(expr)) return expr;
  const segments: PathSegment[] = [];
  const tokenRegex = /([^.[\]]+)|\[(-?\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(expr)) !== null) {
    if (match[2] !== undefined) {
      segments.push(Number(match[2]));
    } else if (match[1] !== undefined) {
      segments.push(match[1]);
    }
  }
  return segments;
}

// =====================================================================
// 2. WASM JSONB QUERY ENGINE (Compiled Paths + Zero-Copy Column Scans)
// =====================================================================

export interface CompiledJsonbPath {
  readonly ptr: number;
  readonly segments: PathSegment[];
}

export class WasmJsonbEngine {
  private readonly metaOutPtr: number;
  private readonly sumOutPtr: number;
  private readonly strExpectPtr: number;
  private readonly singleDocStagePtr: number;
  private readonly maxDocBytes: number;

  constructor(arenaBytes = 48 * 1024 * 1024, maxSingleDocBytes = 256 * 1024) {
    jsonbInitArena(arenaBytes);
    jsonbResetArena();

    this.maxDocBytes = maxSingleDocBytes;
    this.metaOutPtr = jsonbAllocAligned(32);
    this.sumOutPtr = jsonbAllocAligned(16);
    this.strExpectPtr = jsonbAllocAligned(1024);
    this.singleDocStagePtr = jsonbAllocAligned(maxSingleDocBytes);
  }

  /**
   * Προ-μεταγλωττίζει μια διαδρομή JSON στη γραμμική μνήμη του Wasm,
   * ώστε να εκτελείται επανειλημμένα με μηδενικό κόστος parsing!
   */
  compilePath(pathExpr: string | PathSegment[]): CompiledJsonbPath {
    const segments = parseJsonPath(pathExpr);
    const encodedKeys: Array<Uint8Array | null> = segments.map((s) =>
      typeof s === "string" ? utf8Encoder.encode(s) : null,
    );

    const headerAndStepsBytes = 4 + segments.length * 12;
    let keyPoolBytes = 0;
    for (const kb of encodedKeys) {
      if (kb) keyPoolBytes += kb.length;
    }

    const progPtr = jsonbAllocAligned(headerAndStepsBytes + keyPoolBytes);
    const dv = new DataView(memory.buffer);
    const u8 = new Uint8Array(memory.buffer);

    dv.setInt32(progPtr, segments.length, true);
    let keyCursor = headerAndStepsBytes;

    for (let i = 0; i < segments.length; i++) {
      const stepOff = progPtr + 4 + i * 12;
      const seg = segments[i];
      if (typeof seg === "string") {
        const kb = encodedKeys[i]!;
        dv.setInt32(stepOff, 0, true); // STEP_OBJECT_KEY
        dv.setInt32(stepOff + 4, keyCursor, true);
        dv.setInt32(stepOff + 8, kb.length, true);
        u8.set(kb, progPtr + keyCursor);
        keyCursor += kb.length;
      } else {
        dv.setInt32(stepOff, 1, true); // STEP_ARRAY_INDEX
        dv.setInt32(stepOff + 4, seg | 0, true);
        dv.setInt32(stepOff + 8, 0, true);
      }
    }

    return { ptr: progPtr, segments };
  }

  /** Φορτώνει ένα έγγραφο JSONB μόνιμα στη μνήμη του Wasm και επιστρέφει τον δείκτη του */
  loadDocument(jsonbBytes: Uint8Array): number {
    const ptr = jsonbAllocAligned(jsonbBytes.length);
    new Uint8Array(memory.buffer, ptr, jsonbBytes.length).set(jsonbBytes);
    return ptr;
  }

  /**
   * Εξάγει την τιμή στη διαδρομή `path` από προ-φορτωμένο `docPtr` στη μνήμη Wasm.
   * Αν ο κόμβος είναι OBJECT ή ARRAY, αποκωδικοποιεί ΜΟΝΟ εκείνο το υποδέντρο!
   */
  extractFromPtr(
    docPtr: number,
    docByteLen: number,
    path: CompiledJsonbPath,
  ): unknown {
    const relOff = jsonbExtractPath(docPtr, path.ptr, this.metaOutPtr);
    if (relOff < 0) return undefined;

    const dv = new DataView(memory.buffer);
    const tag = dv.getInt32(this.metaOutPtr, true);

    switch (tag) {
      case JSONB_NULL:
        return null;
      case JSONB_FALSE:
        return false;
      case JSONB_TRUE:
        return true;
      case JSONB_FLOAT64:
        return dv.getFloat64(this.metaOutPtr + 8, true);
      case JSONB_STRING: {
        const byteLen = dv.getInt32(this.metaOutPtr + 4, true);
        const payloadPtr = dv.getUint32(this.metaOutPtr + 16, true);
        return utf8Decoder.decode(
          new Uint8Array(memory.buffer, payloadPtr, byteLen),
        );
      }
      case JSONB_ARRAY:
      case JSONB_OBJECT: {
        const docView = new Uint8Array(memory.buffer, docPtr, docByteLen);
        return decodeJsonb(docView, relOff);
      }
      default:
        return undefined;
    }
  }

  /** Εξάγει τιμή από εξωτερικό `Uint8Array` (αντιγράφοντάς το στο scratch buffer) */
  extract(jsonbBytes: Uint8Array, path: CompiledJsonbPath | string): unknown {
    if (jsonbBytes.length > this.maxDocBytes) {
      throw new Error("Το έγγραφο υπερβαίνει το maxSingleDocBytes.");
    }
    const compiled = typeof path === "string" ? this.compilePath(path) : path;
    new Uint8Array(
      memory.buffer,
      this.singleDocStagePtr,
      jsonbBytes.length,
    ).set(jsonbBytes);
    return this.extractFromPtr(
      this.singleDocStagePtr,
      jsonbBytes.length,
      compiled,
    );
  }

  /**
   * Φορτώνει μια ολόκληρη στήλη `N` εγγράφων JSONB στη γραμμική μνήμη του Wasm
   * σε packed μορφή `[docLen: u32][jsonbBytes...]` για αναλυτικά scans.
   */
  loadColumn(docs: Uint8Array[]): {
    streamPtr: number;
    count: number;
    totalBytes: number;
  } {
    let totalBytes = 0;
    for (const d of docs) totalBytes += 4 + d.length;

    const streamPtr = jsonbAllocAligned(totalBytes);
    const dv = new DataView(memory.buffer);
    const u8 = new Uint8Array(memory.buffer);

    let cursor = streamPtr;
    for (const d of docs) {
      dv.setUint32(cursor, d.length, true);
      u8.set(d, cursor + 4);
      cursor += 4 + d.length;
    }

    return { streamPtr, count: docs.length, totalBytes };
  }

  /**
   * Εκτελεί Zero-Allocation Columnar Scan (`WHERE filterPath = expectedValue` -> `COUNT, SUM(metricPath)`).
   */
  filterAndSumColumn(
    col: { streamPtr: number; count: number },
    filterPath: CompiledJsonbPath,
    expectedString: string,
    metricPath: CompiledJsonbPath,
  ): { count: number; sum: number } {
    const expBytes = utf8Encoder.encode(expectedString);
    new Uint8Array(memory.buffer, this.strExpectPtr, expBytes.length).set(
      expBytes,
    );

    const count = jsonbFilterStringAndSumBatch(
      col.streamPtr,
      col.count,
      filterPath.ptr,
      this.strExpectPtr,
      expBytes.length,
      metricPath.ptr,
      this.sumOutPtr,
    );

    const sum = new DataView(memory.buffer).getFloat64(this.sumOutPtr, true);
    return { count, sum };
  }
}
