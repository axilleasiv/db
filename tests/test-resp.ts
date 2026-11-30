//   Ελέγχει:
// - Τις βασικές εντολές(PING, SET, GET, MSET, MGET, DEL, EXISTS)
//   με πολυ - byte ελληνικά UTF - 8 strings.
// - Το cursor-based SCAN 0 MATCH users:* COUNT 2 και το RANGESCAN.
// - TCP Packet Fragmentation(ένα SET σπασμένο σε 3 ξεχωριστά TCP
//   chunks) και Inline εντολές.
// - Benchmark Sequential vs TCP Pipelining σε 500 εντολές.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { LSMTreeDB } from "../host/lsm.ts";
import { RespServer, RespClient, RespEncoder } from "../host/resp.ts";

const TEST_DIR = "resp-test-data";

async function runTests() {
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log(
    "🚀 Έναρξη δοκιμών TCP Wire Protocol (Redis RESP2 Server πάνω από LSMTreeDB)...\n",
  );

  const db = new LSMTreeDB(TEST_DIR, 128);
  await db.init();

  const server = new RespServer(db);
  const port = await server.listen(0); // Τυχαία ελεύθερη πόρτα OS

  const client = new RespClient();
  await client.connect(port);

  // ==================================================================
  // 1. Βασικές εντολές + Binary-safe Ελληνικά UTF-8 Strings
  // ==================================================================
  assert.equal(await client.call("PING"), "PONG");
  assert.equal(await client.call("PING", "Καλησπέρα!"), "Καλησπέρα!");
  assert.deepEqual(await client.call("COMMAND"), []);

  assert.equal(await client.call("SET", "city:1", "Αθήνα"), "OK");
  assert.equal(await client.call("SET", "city:2", "Θεσσαλονίκη"), "OK");
  assert.equal(await client.call("GET", "city:1"), "Αθήνα");
  assert.equal(await client.call("GET", "city:missing"), null);

  assert.equal(
    await client.call(
      "MSET",
      "users:1",
      "Ελένη",
      "users:2",
      "Νίκος",
      "users:3",
      "Μαρία",
      "users:4",
      "Γιώργος",
    ),
    "OK",
  );
  assert.deepEqual(
    await client.call("MGET", "users:1", "users:3", "users:99"),
    ["Ελένη", "Μαρία", null],
  );

  assert.equal(await client.call("EXISTS", "city:1", "city:2", "city:99"), 2);
  assert.equal(await client.call("DEL", "city:2", "city:99"), 1);
  assert.equal(await client.call("GET", "city:2"), null);
  console.log(
    "✅ 1. PING / SET / GET / MSET / MGET / EXISTS / DEL (UTF-8 Binary-safe): OK",
  );

  // ==================================================================
  // 2. Cursor-based SCAN (MATCH + COUNT) & LSM RANGESCAN
  // ==================================================================
  const collectedUsers: string[] = [];
  let cursor = "0";
  do {
    const res = (await client.call(
      "SCAN",
      cursor,
      "MATCH",
      "users:*",
      "COUNT",
      "2",
    )) as [string, string[]];
    cursor = res[0];
    collectedUsers.push(...res[1]);
  } while (cursor !== "0");

  assert.deepEqual(collectedUsers, [
    "users:1",
    "users:2",
    "users:3",
    "users:4",
  ]);

  const rangeRes = await client.call("RANGESCAN", "users:2", "users:3");
  assert.deepEqual(rangeRes, ["users:2", "Νίκος", "users:3", "Μαρία"]);
  console.log(
    "✅ 2. Cursor-based SCAN (MATCH users:* COUNT 2) & RANGESCAN: OK",
  );

  // ==================================================================
  // 3. Αντοχή σε TCP Fragmentation & Inline Commands (telnet/nc style)
  // ==================================================================
  const fullFrame = RespEncoder.encodeCommand([
    "SET",
    "frag:key",
    "Κομμένο-Πακέτο-TCP",
  ]);
  const pFrag = client.expectNextReply();

  // Σπάμε το frame σε 3 τμήματα στη μέση των headers και των ελληνικών UTF-8 bytes!
  client.writeRaw(fullFrame.subarray(0, 7));
  await new Promise((r) => setTimeout(r, 10));
  client.writeRaw(fullFrame.subarray(7, 23));
  await new Promise((r) => setTimeout(r, 10));
  client.writeRaw(fullFrame.subarray(23));

  assert.equal(await pFrag, "OK");
  assert.equal(await client.call("GET", "frag:key"), "Κομμένο-Πακέτο-TCP");

  // Inline command (όπως στέλνει το netcat)
  const pInline = client.expectNextReply();
  client.writeRaw("GET users:1\r\n");
  assert.equal(await pInline, "Ελένη");
  console.log(
    "✅ 3. TCP Packet Fragmentation & Inline Commands (nc/telnet): OK",
  );

  // ==================================================================
  // 4. Benchmark: 400 Sequential Round-Trips vs 400 Pipelined Commands
  // ==================================================================
  const COUNT = 400;

  const tSeq0 = performance.now();
  for (let i = 0; i < COUNT; i++) {
    await client.call("SET", `bench:${i}`, `val-${i}`);
  }
  const seqMs = performance.now() - tSeq0;

  const pipeCmds = Array.from({ length: COUNT }, (_, i) => [
    "GET",
    `bench:${i}`,
  ]);
  const tPipe0 = performance.now();
  const pipeReplies = await client.pipeline(pipeCmds);
  const pipeMs = performance.now() - tPipe0;

  assert.equal(pipeReplies.length, COUNT);
  assert.equal(pipeReplies[0], "val-0");
  assert.equal(pipeReplies[COUNT - 1], `val-${COUNT - 1}`);

  console.log(
    `\n⚡ Benchmark TCP Round-Trips vs RESP Pipelining (${COUNT} εντολές):`,
  );
  console.table([
    {
      Mode: "Sequential (1 εντολή ανά TCP round-trip)",
      "Χρόνος (ms)": Number(seqMs.toFixed(2)),
      "Throughput (ops/sec)": Math.round(
        (COUNT / seqMs) * 1000,
      ).toLocaleString(),
      Speedup: "1.0x",
    },
    {
      Mode: "RESP Pipelined (1 ενιαίο TCP batch)",
      "Χρόνος (ms)": Number(pipeMs.toFixed(2)),
      "Throughput (ops/sec)": Math.round(
        (COUNT / pipeMs) * 1000,
      ).toLocaleString(),
      Speedup: `${(seqMs / pipeMs).toFixed(1)}x`,
    },
  ]);

  await client.close();
  await server.close();
  await db.close();
  await rm(TEST_DIR, { recursive: true, force: true });
  console.log("\n🎉 Όλες οι δοκιμές του RESP TCP Server πέρασαν επιτυχώς!");
}

runTests().catch((err) => {
  console.error("\n❌ Αποτυχία δοκιμής:", err);
  process.exit(1);
});
