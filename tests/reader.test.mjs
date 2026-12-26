import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  decodeShield,
  foldShieldLogs,
  readDeposits,
  RAILGUN_PROXY,
  WETH,
  SHIELD_TOPIC,
  NULLIFIED_TOPIC,
  makeRpc,
} from "../scripts/lib/reader.mjs";
import { parseCsv, encodePool } from "../scripts/lib/data.mjs";
import { decode } from "../lib/pool/index.mjs";
const fixture = JSON.parse(
  readFileSync("tests/fixtures/ethereum-logs.json", "utf8"),
);
test("recorded Ethereum logs keep an internal reshield transaction", () => {
  const result = foldShieldLogs(fixture.logs);
  assert.equal(result.removedInternal, 1);
  assert.equal(result.kept.length, 2);
  const publicRow = result.kept.find((r) => r.hash === fixture.externalTransaction);
  const reshieldRow = result.kept.find((r) => r.hash === fixture.internalTransaction);
  assert.equal(publicRow.amountWei, BigInt(fixture.expectedExternalWei));
  assert.equal(publicRow.kind, "public");
  assert.equal(reshieldRow.amountWei, BigInt(fixture.expectedInternalWei));
  assert.equal(reshieldRow.kind, "reshield");
});
test("duplicate RPC logs cannot double the deposit value", () => {
  const single = foldShieldLogs(fixture.logs),
    duplicate = foldShieldLogs([...fixture.logs, ...fixture.logs]);
  assert.deepEqual(duplicate, single);
});
test("malformed event offsets and missing transaction identifiers fail closed", () => {
  assert.throws(() => decodeShield("0x"));
  const log = fixture.logs.find((l) => l.topics[0] === SHIELD_TOPIC);
  assert.throws(() => foldShieldLogs([{ ...log, transactionHash: undefined }]));
  // A log from another contract names that address, cut to 42 characters.
  const other = "0x" + "ab".repeat(20);
  assert.throws(
    () => foldShieldLogs([{ ...log, address: other + "f".repeat(5000) }]),
    (error) =>
      error.message === `RPC returned a log from another contract (${other}, not ${RAILGUN_PROXY}).`,
  );
  const words = log.data.slice(2).match(/.{64}/g);
  words[2] = "1".padStart(64, "0");
  assert.throws(() => decodeShield("0x" + words.join("")));
});
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
function event(commitments) {
  return (
    "0x" +
    [
      word(0),
      word(0),
      word(160),
      word(192 + 160 * commitments.length),
      word(224 + 160 * commitments.length),
      word(commitments.length),
      ...commitments.flatMap((c) => [
        word(1),
        word(c.type),
        word(c.address),
        word(0),
        word(c.value),
      ]),
      word(0),
      word(0),
    ].join("")
  );
}
test("reader sums WETH notes for public shields and keeps reshield notes separate", () => {
  const data = event([
    { type: 0, address: WETH, value: 1n * 10n ** 18n },
    { type: 0, address: WETH, value: 2n * 10n ** 18n },
    { type: 0, address: "0x01", value: 10n ** 18n },
    { type: 1, address: WETH, value: 1n },
  ]);
  const log = {
    address: RAILGUN_PROXY,
    transactionHash: "0x" + "ab".repeat(32),
    blockNumber: "0x1",
    logIndex: "0x0",
    topics: [SHIELD_TOPIC],
    data,
  };
  const publicOnly = foldShieldLogs([log]);
  assert.equal(publicOnly.kept[0].amountWei, 3n * 10n ** 18n);
  assert.equal(publicOnly.kept[0].kind, "public");
  assert.equal(publicOnly.removedInternal, 0);
  const reshield = foldShieldLogs([
    { ...log, topics: [NULLIFIED_TOPIC], logIndex: "0x1" },
    log,
  ]);
  assert.equal(reshield.removedInternal, 2);
  assert.deepEqual(
    reshield.kept.map((r) => r.amountWei),
    [1n * 10n ** 18n, 2n * 10n ** 18n],
  );
  assert.ok(reshield.kept.every((r) => r.kind === "reshield"));
});
test("reader splits provider-limited ranges and falls back to block timestamps", async () => {
  const calls = [];
  const log = {
    ...fixture.logs.find(
      (l) => l.transactionHash === fixture.externalTransaction,
    ),
    blockNumber: "0x2",
    logIndex: "0x0",
  };
  delete log.blockTimestamp;
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === "eth_getLogs") {
      const { fromBlock, toBlock } = params[0];
      if (Number(toBlock) - Number(fromBlock) > 1) throw Error("range limit");
      return Number(fromBlock) <= 2 && Number(toBlock) >= 2 ? [log] : [];
    }
    if (method === "eth_getBlockByNumber") return { timestamp: "0x64" };
    throw Error("Unexpected method");
  };
  const result = await readDeposits(rpc, 1, 4, undefined, { minRange: 1 });
  assert.equal(result.deposits.length, 1);
  assert.equal(result.deposits[0].time, 100);
  assert.ok(calls.filter((c) => c[0] === "eth_getLogs").length > 1);
});
test("RPC errors never include access keys", async () => {
  const rpc = makeRpc({
    urls: ["https://rpc.invalid/secret-key"],
    retries: 0,
    fetchImpl: async () => {
      throw Error("secret-key");
    },
  });
  await assert.rejects(
    rpc("eth_chainId"),
    (e) =>
      e.message.includes("eth_chainId") && !e.message.includes("secret-key"),
  );
});
// Two endpoints: "busy" is over its rate limit for the first `busyFor` requests, and
// "small" refuses every request, as a free plan does for a long block range.
function publicRpcs(busyFor, limited) {
  const asked = { busy: 0, small: 0 }, waits = [];
  const rpc = makeRpc({
    urls: ["busy", "small"],
    wait: async (ms) => waits.push(ms),
    fetchImpl: async (url, { body }) => {
      const request = JSON.parse(body);
      asked[url]++;
      if (url === "small")
        return { ok: false, status: 400, json: async () => ({ error: { code: 35, message: "ranges over 100 blocks are not supported" } }) };
      if (asked.busy <= busyFor) return limited(request);
      const one = ({ id }) => ({ id, result: "0x1" });
      return { ok: true, status: 200, json: async () => (Array.isArray(request) ? request.map(one) : one(request)) };
    },
  });
  return { rpc, asked, waits };
}
const http429 = () => ({ ok: false, status: 429, json: async () => { throw Error("not JSON"); } });
test("a rate limit is waited out, and an endpoint that refused is not asked again", async () => {
  const { rpc, asked, waits } = publicRpcs(6, http429);
  assert.equal(await rpc("eth_getLogs", [{}]), "0x1");
  assert.deepEqual(asked, { busy: 7, small: 1 });
  assert.equal(waits.length, 6);
  assert.ok(waits.reduce((a, b) => a + b) > 10_000 && waits.every((ms) => ms <= 25_000));
  // A limit that never ends still stops the call.
  const stuck = publicRpcs(Infinity, http429);
  await assert.rejects(stuck.rpc("eth_getLogs", [{}]), /Ethereum RPC failed for eth_getLogs/);
  assert.deepEqual(stuck.asked, { busy: 8, small: 1 });
});
test("a batch waits out a rate limit reported inside a 200 response", async () => {
  const error = { code: -32005, message: "rate limit exceeded" };
  for (const reply of [(r) => r.map(({ id }) => ({ id, error })), () => ({ id: null, error })]) {
    const { rpc, asked } = publicRpcs(4, (r) => ({ ok: true, status: 200, json: async () => reply(r) }));
    assert.deepEqual(await rpc.batch([["eth_blockNumber", []], ["eth_blockNumber", []]]), ["0x1", "0x1"]);
    assert.deepEqual(asked, { busy: 5, small: 1 });
  }
});
test("a call that every endpoint refuses fails at once, so the reader can split the range", async () => {
  const { rpc, asked, waits } = publicRpcs(Infinity, () => ({
    ok: true, status: 200, json: async () => ({ error: { code: -32602, message: "Block range too large" } }),
  }));
  await assert.rejects(rpc("eth_getLogs", [{}]), /Ethereum RPC failed/);
  assert.deepEqual(asked, { busy: 1, small: 1 });
  assert.deepEqual(waits, []);
});
test("pool encoding retains dust, preserves exact CSV wei and rejects bad rows", () => {
  const rows = parseCsv(
    "block,time,amount_wei\n1,100,1\n2,101,1000000000000000000\n",
  );
  assert.equal(rows[0].amountWei, 1n);
  const { bytes, manifest } = encodePool(rows, {
    dataTime: 102,
    lastBlock: 2,
    firstBlock: 1,
    lastBlockHash: "0x" + "00".repeat(32),
  });
  const pool = decode(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    manifest,
  );
  assert.equal(pool[0].amount, 0);
  assert.equal(pool[1].amount, 1e9);
  assert.throws(() => parseCsv("block,time,amount_wei\n2,100,1\n1,101,2\n"));
});

test("Unshield decoder counts WETH transactions once, sums outputs and keeps received amount separate from fees", async () => {
  const { foldUnshieldLogs, UNSHIELD_TOPIC } = await import(
    "../scripts/lib/reader.mjs"
  );
  const log = {
    address: RAILGUN_PROXY,
    transactionHash: "0x" + "ab".repeat(32),
    blockNumber: "0x2",
    logIndex: "0x1",
    topics: [UNSHIELD_TOPIC],
    data: "0x" + [1, 0, WETH, 0, 9975, 25].map(word).join(""),
  };
  const next = { ...log, logIndex: "0x2" };
  assert.deepEqual(foldUnshieldLogs([log, next, log]).kept, [
    { block: 2, amountWei: 19950n },
  ]);
  assert.equal(
    foldUnshieldLogs([
      { ...log, data: "0x" + [1, 0, 1, 0, 9975, 25].map(word).join("") },
    ]).kept.length,
    0,
  );
  // token null: every ERC-20, one row per transaction and token, with the token.
  const other = { ...log, logIndex: "0x3", data: "0x" + [1, 0, 7, 0, 5, 0].map(word).join("") };
  assert.deepEqual(foldUnshieldLogs([log, other], { token: null }).kept, [
    { block: 2, amountWei: 9975n, token: WETH },
    { block: 2, amountWei: 5n, token: "0x" + "7".padStart(40, "0") },
  ]);
  for (const change of [
    { removed: true },
    { address: WETH },
    { data: "0x" },
    { transactionHash: undefined },
    { topics: [NULLIFIED_TOPIC] },
  ])
    assert.throws(() => foldUnshieldLogs([{ ...log, ...change }]));
});
test("withdrawal reader splits ranges, uses real block timestamps, and rejects out-of-range logs", async () => {
  const { readWithdrawals, UNSHIELD_TOPIC } = await import(
    "../scripts/lib/reader.mjs"
  );
  const log = {
    address: RAILGUN_PROXY,
    transactionHash: "0x" + "aa".repeat(32),
    blockNumber: "0x2",
    logIndex: "0x1",
    topics: [UNSHIELD_TOPIC],
    data: "0x" + [1, 0, WETH, 0, 100, 1].map(word).join(""),
  };
  const rpc = async (method, [p]) => {
    if (method === "eth_getBlockByNumber") return { timestamp: "0x64" };
    assert.deepEqual(p.topics, [[UNSHIELD_TOPIC]]);
    if (Number(p.toBlock) - Number(p.fromBlock) > 1) throw Error("limit");
    return Number(p.fromBlock) <= 2 && Number(p.toBlock) >= 2 ? [log] : [];
  };
  assert.deepEqual(await readWithdrawals(rpc, 1, 4, undefined, { minRange: 1 }), [
    { block: 2, amountWei: 100n, time: 100 },
  ]);
  await assert.rejects(
    readWithdrawals(async () => [log], 3, 4),
    /RPC returned a log from block 2, outside the requested range 3–4\./,
  );
});
