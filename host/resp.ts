// Υποστηρίζει PING, ECHO, COMMAND / HELLO(για αυτόματο handshake με
// το redis - cli), SET, MSET, GET, MGET, DEL, EXISTS, DBSIZE, SCAN
// cursor[MATCH pattern][COUNT n] και RANGESCAN start end[LIMIT n]
// πάνω από το LSMTreeDB.Αν το τρέξεις απευθείας(node host / resp.ts),
// ξεκινάει live server στην πόρτα 6380:
// ```
//   # Terminal 1: Ξεκινάει τον TCP server στην πόρτα 6380
//   node host/resp.ts

//   # Terminal 2: Σύνδεση με redis-cli (ή nc 127.0.0.1 6380)
//   redis-cli -p 6380
//   127.0.0.1:6380> SET user:100 "Αχιλλέας"
//   OK
//   127.0.0.1:6380> GET user:100
//   "Αχιλλέας"
//   127.0.0.1:6380> SCAN 0 MATCH user:* COUNT 10
// ```

import net from "node:net";
import { fileURLToPath } from "node:url";
import { LSMTreeDB } from "./lsm.ts";

export interface RespStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  del?(key: string): Promise<void>;
  delete?(key: string): Promise<boolean | void>;
  scan(startKey: string, endKey: string): Promise<Array<[string, string]>>;
}

export type RespValue = string | number | null | Error | RespValue[];

// =====================================================================
// 1. RESP2 ENCODER (Binary-safe UTF-8)
// =====================================================================
export class RespEncoder {
  static simpleString(str: string): Buffer {
    return Buffer.from(`+${str}\r\n`, "utf8");
  }

  static error(msg: string): Buffer {
    return Buffer.from(`-${msg}\r\n`, "utf8");
  }

  static integer(num: number): Buffer {
    return Buffer.from(`:${Math.trunc(num)}\r\n`, "utf8");
  }

  static bulkString(val: string | null): Buffer {
    if (val === null) return Buffer.from("$-1\r\n", "ascii");
    const payload = Buffer.from(val, "utf8");
    const header = Buffer.from(`$${payload.length}\r\n`, "ascii");
    return Buffer.concat([header, payload, Buffer.from("\r\n", "ascii")]);
  }

  static array(items: Buffer[]): Buffer {
    const header = Buffer.from(`*${items.length}\r\n`, "ascii");
    return Buffer.concat([header, ...items]);
  }

  static encodeCommand(args: string[]): Buffer {
    return RespEncoder.array(args.map((a) => RespEncoder.bulkString(a)));
  }
}

// =====================================================================
// 2. STREAMING RESP2 COMMAND PARSER (Υποστηρίζει Fragmentation & Pipelining)
// =====================================================================
export class RespCommandParser {
  private buf: Buffer = Buffer.alloc(0);

  /**
   * Τροφοδοτείται με ακατέργαστα TCP chunks και επιστρέφει μόνο όσες
   * εντολές έχουν φτάσει ολοκληρωμένες (κρατώντας τα υπόλοιπα bytes στο buffer).
   */
  feed(chunk: Buffer): string[][] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const commands: string[][] = [];
    let offset = 0;

    while (offset < this.buf.length) {
      const firstByte = this.buf[offset];

      // Αγνόηση κενών CRLF γραμμών
      if (firstByte === 0x0d || firstByte === 0x0a) {
        offset++;
        continue;
      }

      // Τυπικό RESP Multi-Bulk Array: *<count>\r\n$<len>\r\n<bytes>\r\n...
      if (firstByte === 0x2a /* '*' */) {
        const lineEnd = this.buf.indexOf("\r\n", offset);
        if (lineEnd === -1) break; // Περιμένουμε επόμενο TCP πακέτο

        const argCount = parseInt(
          this.buf.subarray(offset + 1, lineEnd).toString("ascii"),
          10,
        );
        if (Number.isNaN(argCount) || argCount < 0) {
          throw new Error("ERR Protocol error: invalid multibulk length");
        }

        let cur = lineEnd + 2;
        const args: string[] = [];
        let complete = true;

        for (let i = 0; i < argCount; i++) {
          if (cur >= this.buf.length) {
            complete = false;
            break;
          }
          if (this.buf[cur] !== 0x24 /* '$' */) {
            throw new Error("ERR Protocol error: expected '$'");
          }

          const lenEnd = this.buf.indexOf("\r\n", cur);
          if (lenEnd === -1) {
            complete = false;
            break;
          }

          const byteLen = parseInt(
            this.buf.subarray(cur + 1, lenEnd).toString("ascii"),
            10,
          );
          if (Number.isNaN(byteLen) || byteLen < 0) {
            throw new Error("ERR Protocol error: invalid bulk length");
          }

          const payloadStart = lenEnd + 2;
          const payloadEnd = payloadStart + byteLen;

          // Πρέπει να υπάρχουν τόσο το payload όσο και το τελικό \r\n (2 bytes)
          if (payloadEnd + 2 > this.buf.length) {
            complete = false;
            break;
          }

          args.push(
            this.buf.subarray(payloadStart, payloadEnd).toString("utf8"),
          );
          cur = payloadEnd + 2;
        }

        if (!complete) break; // Ημιτελές frame -> δεν μετακινούμε το offset!

        commands.push(args);
        offset = cur;
      } else {
        // Inline εντολές (π.χ. μέσω `nc localhost 6380` ή `telnet`): "SET key val\r\n"
        const lineEnd = this.buf.indexOf("\r\n", offset);
        if (lineEnd === -1) break;

        const line = this.buf.subarray(offset, lineEnd).toString("utf8").trim();
        offset = lineEnd + 2;
        if (line.length > 0) {
          commands.push(line.split(/\s+/));
        }
      }
    }

    if (offset > 0) {
      this.buf = this.buf.subarray(offset);
    }
    return commands;
  }
}

// =====================================================================
// 3. TCP RESP SERVER ΠΑΝΩ ΑΠΟ LSMTreeDB
// =====================================================================
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexStr = "^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$";
  return new RegExp(regexStr);
}

export class RespServer {
  private readonly store: RespStore;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();

  constructor(store: RespStore) {
    this.store = store;
  }

  async listen(port = 6380, host = "127.0.0.1"): Promise<number> {
    this.server = net.createServer((socket) => this.handleConnection(socket));

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, host, () => resolve());
    });

    const addr = this.server.address();
    return typeof addr === "object" && addr ? addr.port : port;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.setNoDelay(true); // Απενεργοποίηση Nagle's algorithm για χαμηλό latency

    const parser = new RespCommandParser();
    // Σειριακή ουρά ανά socket ώστε το TCP pipelining να τηρεί 100% τη σειρά εντολών
    let queue = Promise.resolve();

    socket.on("data", (chunk: Buffer) => {
      let commands: string[][];
      try {
        commands = parser.feed(chunk);
      } catch (err: any) {
        socket.write(RespEncoder.error(err?.message ?? "ERR Protocol error"));
        return;
      }

      if (commands.length === 0) return;

      queue = queue.then(async () => {
        const replies: Buffer[] = [];
        let shouldClose = false;

        for (const args of commands) {
          if (args.length === 0) continue;
          const cmd = args[0].toUpperCase();
          if (cmd === "QUIT") {
            replies.push(RespEncoder.simpleString("OK"));
            shouldClose = true;
            break;
          }
          replies.push(await this.executeCommand(cmd, args));
        }

        if (!socket.destroyed && replies.length > 0) {
          // Μία ενιαία εγγραφή στο socket για όλο το pipelined batch!
          socket.write(Buffer.concat(replies));
        }
        if (shouldClose && !socket.destroyed) {
          socket.end();
        }
      });
    });

    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => this.sockets.delete(socket));
  }

  private async deleteKey(key: string): Promise<void> {
    if (typeof this.store.del === "function") {
      await this.store.del(key);
    } else if (typeof this.store.delete === "function") {
      await this.store.delete(key);
    } else {
      throw new Error("Το storage δεν υποστηρίζει διαγραφή (del/delete)");
    }
  }

  private async executeCommand(cmd: string, args: string[]): Promise<Buffer> {
    try {
      switch (cmd) {
        case "PING":
          return args[1]
            ? RespEncoder.bulkString(args[1])
            : RespEncoder.simpleString("PONG");

        case "ECHO":
          if (args.length < 2)
            return RespEncoder.error(
              "ERR wrong number of arguments for 'echo'",
            );
          return RespEncoder.bulkString(args[1]);

        // Handshake συμβατότητα με σύγχρονα redis-cli (v6/v7+)
        case "COMMAND":
          return RespEncoder.array([]);

        case "HELLO": {
          const proto = args[1] ? parseInt(args[1], 10) : 2;
          if (proto > 2) {
            return RespEncoder.error(
              "NOPROTO sorry, this protocol version is not supported",
            );
          }
          return RespEncoder.array([
            RespEncoder.bulkString("server"),
            RespEncoder.bulkString("wasm-lsm-db"),
            RespEncoder.bulkString("proto"),
            RespEncoder.integer(2),
          ]);
        }

        case "SET": {
          if (args.length < 3)
            return RespEncoder.error("ERR wrong number of arguments for 'set'");
          await this.store.set(args[1], args[2]);
          return RespEncoder.simpleString("OK");
        }

        case "MSET": {
          if (args.length < 3 || (args.length - 1) % 2 !== 0) {
            return RespEncoder.error(
              "ERR wrong number of arguments for 'mset'",
            );
          }
          for (let i = 1; i < args.length; i += 2) {
            await this.store.set(args[i], args[i + 1]);
          }
          return RespEncoder.simpleString("OK");
        }

        case "GET": {
          if (args.length !== 2)
            return RespEncoder.error("ERR wrong number of arguments for 'get'");
          const val = await this.store.get(args[1]);
          return RespEncoder.bulkString(val);
        }

        case "MGET": {
          if (args.length < 2)
            return RespEncoder.error(
              "ERR wrong number of arguments for 'mget'",
            );
          const items: Buffer[] = [];
          for (let i = 1; i < args.length; i++) {
            items.push(RespEncoder.bulkString(await this.store.get(args[i])));
          }
          return RespEncoder.array(items);
        }

        case "EXISTS": {
          if (args.length < 2)
            return RespEncoder.error(
              "ERR wrong number of arguments for 'exists'",
            );
          let count = 0;
          for (let i = 1; i < args.length; i++) {
            if ((await this.store.get(args[i])) !== null) count++;
          }
          return RespEncoder.integer(count);
        }

        case "DEL": {
          if (args.length < 2)
            return RespEncoder.error("ERR wrong number of arguments for 'del'");
          let removed = 0;
          for (let i = 1; i < args.length; i++) {
            const exists = (await this.store.get(args[i])) !== null;
            if (exists) {
              await this.deleteKey(args[i]);
              removed++;
            }
          }
          return RespEncoder.integer(removed);
        }

        case "DBSIZE": {
          const all = await this.store.scan("", "\uffff");
          return RespEncoder.integer(all.length);
        }

        // Τυπικό Redis SCAN: SCAN cursor [MATCH pattern] [COUNT count]
        case "SCAN": {
          if (args.length < 2)
            return RespEncoder.error(
              "ERR wrong number of arguments for 'scan'",
            );
          const cursor = Math.max(0, parseInt(args[1], 10) || 0);
          let pattern = "*";
          let count = 10;

          for (let i = 2; i < args.length; i += 2) {
            const opt = args[i]?.toUpperCase();
            const val = args[i + 1];
            if (opt === "MATCH" && val !== undefined) pattern = val;
            else if (opt === "COUNT" && val !== undefined)
              count = Math.max(1, parseInt(val, 10) || 10);
          }

          // Βελτιστοποίηση LSM-Tree: αν το pattern έχει σταθερό prefix (π.χ. "users:*"),
          // σαρώνουμε μόνο το αντίστοιχο εύρος κλειδιών αντί για ολόκληρη τη βάση!
          const starIdx = Math.min(
            pattern.indexOf("*") === -1 ? Infinity : pattern.indexOf("*"),
            pattern.indexOf("?") === -1 ? Infinity : pattern.indexOf("?"),
          );
          const prefix =
            starIdx === Infinity ? pattern : pattern.slice(0, starIdx);
          const startKey = prefix;
          const endKey = prefix.length > 0 ? prefix + "\uffff" : "\uffff";

          const entries = await this.store.scan(startKey, endKey);
          const regex = pattern === "*" ? null : globToRegExp(pattern);
          const matchedKeys = entries
            .map(([k]) => k)
            .filter((k) => (regex ? regex.test(k) : true));

          const page = matchedKeys.slice(cursor, cursor + count);
          const nextCursor =
            cursor + count >= matchedKeys.length ? "0" : String(cursor + count);

          return RespEncoder.array([
            RespEncoder.bulkString(nextCursor),
            RespEncoder.array(page.map((k) => RespEncoder.bulkString(k))),
          ]);
        }

        // Extra LSM εντολή: RANGESCAN startKey endKey [LIMIT n]
        case "RANGESCAN": {
          if (args.length < 3) {
            return RespEncoder.error(
              "ERR usage: RANGESCAN startKey endKey [LIMIT n]",
            );
          }
          const limit =
            args[3]?.toUpperCase() === "LIMIT" && args[4]
              ? Math.max(1, parseInt(args[4], 10))
              : Infinity;

          const entries = await this.store.scan(args[1], args[2]);
          const sliced = entries.slice(0, limit);
          const flat: Buffer[] = [];
          for (const [k, v] of sliced) {
            flat.push(RespEncoder.bulkString(k), RespEncoder.bulkString(v));
          }
          return RespEncoder.array(flat);
        }

        default:
          return RespEncoder.error(`ERR unknown command '${cmd}'`);
      }
    } catch (err: any) {
      return RespEncoder.error(`ERR ${err?.message ?? String(err)}`);
    }
  }
}

// =====================================================================
// 4. PROMISE-BASED TCP RESP CLIENT (Με υποστήριξη Pipelining)
// =====================================================================
function parseRespReply(
  buf: Buffer,
  offset: number,
): { value: RespValue; nextOffset: number } | null {
  if (offset >= buf.length) return null;
  const lineEnd = buf.indexOf("\r\n", offset);
  if (lineEnd === -1) return null;

  const prefix = buf[offset];
  const header = buf.subarray(offset + 1, lineEnd).toString("utf8");

  switch (prefix) {
    case 0x2b /* '+' Simple String */:
      return { value: header, nextOffset: lineEnd + 2 };

    case 0x2d /* '-' Error */:
      return { value: new Error(header), nextOffset: lineEnd + 2 };

    case 0x3a /* ':' Integer */:
      return { value: parseInt(header, 10), nextOffset: lineEnd + 2 };

    case 0x24 /* '$' Bulk String */: {
      const byteLen = parseInt(header, 10);
      if (byteLen === -1) return { value: null, nextOffset: lineEnd + 2 };
      const start = lineEnd + 2;
      const end = start + byteLen;
      if (end + 2 > buf.length) return null;
      return {
        value: buf.subarray(start, end).toString("utf8"),
        nextOffset: end + 2,
      };
    }

    case 0x2a /* '*' Array */: {
      const count = parseInt(header, 10);
      if (count === -1) return { value: null, nextOffset: lineEnd + 2 };
      let cur = lineEnd + 2;
      const arr: RespValue[] = [];
      for (let i = 0; i < count; i++) {
        const elem = parseRespReply(buf, cur);
        if (!elem) return null;
        arr.push(elem.value);
        cur = elem.nextOffset;
      }
      return { value: arr, nextOffset: cur };
    }

    default:
      throw new Error(`Άγνωστο RESP prefix byte: 0x${prefix.toString(16)}`);
  }
}

export class RespClient {
  private socket!: net.Socket;
  private buf: Buffer = Buffer.alloc(0);
  private pending: Array<{
    resolve: (val: RespValue) => void;
    reject: (err: Error) => void;
  }> = [];

  async connect(port: number, host = "127.0.0.1"): Promise<void> {
    this.socket = net.createConnection({ port, host });
    this.socket.setNoDelay(true);

    this.socket.on("data", (chunk: Buffer) => {
      this.buf =
        this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
      let offset = 0;

      while (this.pending.length > 0) {
        const parsed = parseRespReply(this.buf, offset);
        if (!parsed) break;
        offset = parsed.nextOffset;
        const waiter = this.pending.shift()!;
        if (parsed.value instanceof Error) {
          waiter.reject(parsed.value);
        } else {
          waiter.resolve(parsed.value);
        }
      }

      if (offset > 0) {
        this.buf = this.buf.subarray(offset);
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.socket.once("connect", () => resolve());
      this.socket.once("error", reject);
    });
  }

  /** Εκτέλεση μίας εντολής */
  call(...args: string[]): Promise<RespValue> {
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.socket.write(RespEncoder.encodeCommand(args));
    });
  }

  /** Εκτέλεση πολλών εντολών σε 1 TCP πακέτο (Pipelining!) */
  pipeline(commands: string[][]): Promise<RespValue[]> {
    const promises = commands.map(
      () =>
        new Promise<RespValue>((resolve, reject) => {
          this.pending.push({ resolve, reject });
        }),
    );
    const combined = Buffer.concat(
      commands.map((c) => RespEncoder.encodeCommand(c)),
    );
    this.socket.write(combined);
    return Promise.all(promises);
  }

  /** Χαμηλού επιπέδου αποστολή raw bytes (για δοκιμές TCP fragmentation) */
  writeRaw(chunk: Buffer | string): void {
    this.socket.write(chunk);
  }

  expectNextReply(): Promise<RespValue> {
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
    });
  }

  async close(): Promise<void> {
    if (!this.socket || this.socket.destroyed) return;
    await new Promise<void>((resolve) => this.socket.end(() => resolve()));
  }
}

// =====================================================================
// 5. STANDALONE CLI ENTRYPOINT (για σύνδεση με `redis-cli -p 6380`)
// =====================================================================
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.RESP_PORT ?? 6380);
  const db = new LSMTreeDB("resp-server-data", 64);
  await db.init();

  const server = new RespServer(db);
  const boundPort = await server.listen(port);
  console.log(
    `🚀 Wasm/LSM RESP Server ενεργός στο tcp://127.0.0.1:${boundPort}`,
  );
  console.log(
    `👉 Συνδέσου με: redis-cli -p ${boundPort}  (ή: nc 127.0.0.1 ${boundPort})`,
  );

  process.on("SIGINT", async () => {
    console.log("\n🛑 Κλείσιμο RESP Server & LSM-Tree...");
    await server.close();
    await db.close();
    process.exit(0);
  });
}
