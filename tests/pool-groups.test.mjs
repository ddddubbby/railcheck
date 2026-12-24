// Sender groups in the daily build, on a synthetic chain (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { decode } from "../lib/pool/index.mjs";
import { prepare, score, ASSETS } from "../lib/index.mjs";
import { WETH, SHIELD_TOPIC } from "../scripts/lib/reader.mjs";
import { parseCsv, writeCsv } from "../scripts/lib/data.mjs";
import { rowsToLookUp, setGroups } from "../scripts/lib/groups.mjs";
import { TOKENS, poolEntry } from "../scripts/lib/tokens.mjs";
import { updatePools } from "../scripts/lib/update.mjs";
import { validatePools } from "../scripts/lib/validate.mjs";
import { makeChain, makeLogs, nowOf, shield, ownSender, timeOf, HEAD1, HEAD2, USDT, USDC } from "./fixtures/chain.mjs";

const SENDER = "0x" + "c1".repeat(20), OTHER_SENDER = "0x" + "d2".repeat(20);
const MANIFEST = "public/data/manifest.json";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (dir, path) => readFileSync(join(dir, path));
const manifestOf = (dir) => JSON.parse(read(dir, MANIFEST));
const depositsOf = (dir, id) => {
  const entry = poolEntry(manifestOf(dir), id), bytes = read(dir, `public/data/${entry.file}`);
  return decode(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), entry);
};

// Added shields: [day run, token, amount, sender]. Day 1 is up to HEAD1, day 2 after it.
const senders = new Map(), added = [];
const BIG = 77n * 10n ** 18n, USD = 777_777_000n;
let n = 0;
for (const [day, token, amount, sender] of [
  ...Array.from({ length: 6 }, (_, i) => [1, WETH, BIG + BigInt(i) * 10n ** 9n, SENDER]),
  [1, WETH, BIG, OTHER_SENDER],
  [1, WETH, 3n * BIG, SENDER],
  [1, USDT, USD, SENDER],
  [1, USDT, USD + 1n, SENDER],
  [1, USDC, USD, SENDER],
  [1, USDC, USD, OTHER_SENDER],
  [2, WETH, BIG, SENDER],
  [2, WETH, 5n * BIG, SENDER],
  [2, USDT, USD, SENDER],
  [2, USDC, USD, OTHER_SENDER],
]) {
  const hash = "0x" + (0xf00d0000 + n).toString(16).padStart(64, "9");
  senders.set(hash, sender);
  added.push({ hash, token, amount, log: shield(hash, (day === 1 ? HEAD1 - 90_000 : HEAD1 + 500) + 41 * n++, [[token, amount]]) });
}
const logs = [...makeLogs(), ...added.map((a) => a.log)];
const senderOf = (hash) => senders.get(hash) ?? ownSender(hash);

async function inTemp(work) {
  const dirs = [];
  const temp = () => (dirs.push(mkdtempSync(join(tmpdir(), "railcheck-groups-"))), dirs.at(-1));
  try {
    await work(temp);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
}
async function run(dir, rawHead, { calls = [], change = (r) => r, tokens = TOKENS, log = () => {}, warn = () => {} } = {}) {
  const chain = makeChain({ rawHead, logs, calls, senderOf });
  return updatePools({
    rpc: async (method, params) => change(await chain(method, params), method, params),
    dir, tokens, now: () => nowOf(rawHead), log, warn,
  });
}
// The files as they were before groups were kept.
function removeGroups(dir) {
  const manifest = manifestOf(dir);
  for (const t of TOKENS) {
    const entry = poolEntry(manifest, t.id), bytes = read(dir, `public/data/${t.file}`);
    bytes.fill(0xff, 16 + entry.count * 12, 16 + entry.count * 16);
    writeFileSync(join(dir, `public/data/${t.file}`), bytes);
    Object.assign(entry, { sha256: sha(bytes), grouping: "none" });
    writeFileSync(join(dir, t.depositsCsv), writeCsv(parseCsv(read(dir, t.depositsCsv).toString()).map(({ group, ...d }) => d)));
  }
  writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest));
}
const snapshot = (dir) =>
  Object.fromEntries([...TOKENS.flatMap((t) => [t.depositsCsv, t.reshieldsCsv, `public/data/${t.file}`]), MANIFEST].map((p) => [p, read(dir, p).toString("hex")]));
// The groups of the shields of about `amount` (stored units), and every other group.
const groupsAt = (deposits, low, high = low) => {
  const at = (d) => d.amount >= low && d.amount <= high;
  return [deposits.filter(at).map((d) => d.group), deposits.filter((d) => !at(d) && d.kind === "public").map((d) => d.group)];
};
const distinct = (list) => new Set(list).size;

test("repeats of one sender share a group; every other public shield has its own", () =>
  inTemp(async (temp) => {
    const dir = temp();
    const manifest = await run(dir, HEAD1);
    for (const t of TOKENS) {
      assert.equal(poolEntry(manifest, t.id).grouping, "tx-sender");
      const deposits = depositsOf(dir, t.id);
      assert.ok(deposits.every((d) => (d.kind === "reshield") === (d.group === undefined)));
    }
    // Six WETH shields of one sender, 1 nano-ETH apart, and one of another sender. The
    // first sender's 231 ETH shield is not linked to them.
    const [weth, rest] = groupsAt(depositsOf(dir, "weth"), 77e9, 77e9 + 10);
    assert.equal(weth.length, 7);
    assert.equal(distinct(weth), 2);
    assert.equal(distinct(rest), rest.length);
    assert.ok(rest.every((g) => !weth.includes(g)));
    // USDT and USDC: exact equality. One base unit apart is another amount.
    assert.equal(distinct(groupsAt(depositsOf(dir, "usdt"), Number(USD), Number(USD) + 1)[0]), 2);
    assert.equal(distinct(groupsAt(depositsOf(dir, "usdc"), Number(USD))[0]), 2);
    // The score counts two shields, not seven.
    const pool = prepare(depositsOf(dir, "weth"), { now: manifest.dataTime + 1, asset: ASSETS[0] });
    assert.ok(score(pool, BIG).score > 20);
    assert.deepEqual(Object.keys(validatePools(dir).pools), ["weth", "usdt", "usdc"]);
  }));

test("a repeat of a stored shield is found in the next daily run", () =>
  inTemp(async (temp) => {
    const dir = temp(), fresh = temp(), calls = [];
    const first = await run(dir, HEAD1);
    const before = parseCsv(read(dir, "data/deposits.csv").toString());
    const second = await run(dir, HEAD2, { calls });
    await run(fresh, HEAD2);
    const [weth, rest] = groupsAt(depositsOf(dir, "weth"), 77e9, 77e9 + 10);
    assert.equal(weth.length, 8);
    assert.equal(distinct(weth), 2);
    assert.equal(distinct(rest), rest.length);
    assert.equal(distinct(groupsAt(depositsOf(dir, "usdt"), Number(USD))[0]), 1);
    assert.equal(distinct(groupsAt(depositsOf(dir, "usdc"), Number(USD))[0]), 2);
    for (const t of TOKENS)
      assert.deepEqual(depositsOf(dir, t.id), depositsOf(fresh, t.id), "the same pool as a full build");
    // Only the blocks and senders of near-equal shields are read again. Stored rows keep their group.
    const old = calls.filter(([m, [p]]) => m === "eth_getLogs" && p.topics[0].includes(SHIELD_TOPIC) && Number(p.toBlock) <= first.lastBlock);
    assert.ok(old.length > 0 && old.reduce((sum, [, [p]]) => sum + Number(p.toBlock) - Number(p.fromBlock) + 1, 0) < 20_000);
    const asked = calls.filter(([m]) => m === "eth_getTransactionByHash").length;
    assert.ok(asked >= 13 && asked < 25, `${asked} senders`);
    assert.deepEqual(parseCsv(read(dir, "data/deposits.csv").toString()).slice(0, before.length), before);
    assert.equal(second.lastBlock, manifestOf(dir).lastBlock);
    validatePools(dir);
  }));

test("CSV files without groups are accepted, and the next run adds the groups", () =>
  inTemp(async (temp) => {
    const dir = temp(), expected = temp();
    await run(dir, HEAD1);
    removeGroups(dir);
    // A stored row from before the window, as the real files have.
    const csv = join(dir, "data/deposits.csv"), old = 24_000_000;
    writeFileSync(csv, writeCsv([{ block: old, time: timeOf(old), amountWei: BIG }, ...parseCsv(readFileSync(csv, "utf8"))]));
    assert.match(read(dir, "data/deposits.csv").toString(), /^block,time,amount_wei\n/);
    validatePools(dir);
    await run(dir, HEAD2);
    await run(expected, HEAD1);
    await run(expected, HEAD2);
    assert.match(read(dir, "data/deposits.csv").toString(), /^block,time,amount_wei,group\n/);
    for (const t of TOKENS) assert.deepEqual(depositsOf(dir, t.id), depositsOf(expected, t.id));
    // Rows that left the window before the change have no group, and stay in the file.
    const cutoff = manifestOf(dir).windowStart;
    const rows = parseCsv(read(dir, "data/deposits.csv").toString());
    assert.equal(rows[0].block, old);
    for (const d of rows) assert.equal(d.group === undefined, d.time < cutoff);
    validatePools(dir);
  }));

test("a wrong or missing sender stops the run, and no file changes", () =>
  inTemp(async (temp) => {
    const dir = temp();
    await run(dir, HEAD1);
    const target = added.find((a) => a.token === USDT && a.log.blockNumber > "0x" + (HEAD1).toString(16)).hash;
    for (const legacy of [false, true]) {
      if (legacy) removeGroups(dir);
      const files = snapshot(dir);
      for (const reply of [null, {}, { hash: target }, { hash: added[0].hash, from: SENDER }, { from: SENDER }, { hash: target, from: "0x1" }])
        await assert.rejects(
          run(dir, HEAD2, { change: (r, m, p) => (m === "eth_getTransactionByHash" && p[0] === target ? reply : r) }),
          (e) => /^Missing transaction sender\.$/.test(e.message),
        );
      // A stored shield that the second log read does not return.
      const gone = added.find((a) => a.token === USDT).hash;
      await assert.rejects(
        run(dir, HEAD2, { change: (r, m) => (m === "eth_getLogs" ? r.filter((l) => l.transactionHash !== gone) : r) }),
        /do not match the stored deposits/,
      );
      assert.deepEqual(snapshot(dir), files);
      assert.ok(!readdirSync(join(dir, "data")).some((f) => f.endsWith(".tmp")));
    }
  }));

test("a new pool without its senders is left out, and WETH is still published", () =>
  inTemp(async (temp) => {
    const dir = temp(), warnings = [];
    await run(dir, HEAD1 - 300, { tokens: [TOKENS[0]] });
    const usdc = new Set(added.filter((a) => a.token === USDC).map((a) => a.hash));
    const manifest = await run(dir, HEAD1, {
      warn: (m) => warnings.push(m),
      change: (r, m, p) => (m === "eth_getTransactionByHash" && usdc.has(p[0]) ? null : r),
    });
    assert.deepEqual(Object.keys(manifest.pools), ["usdt"]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^USDC pool left out of this run: .*Missing transaction sender/);
  }));

test("no sender address or transaction hash in any file or message", () =>
  inTemp(async (temp) => {
    const dir = temp(), messages = [];
    const options = { log: (m) => messages.push(m), warn: (m) => messages.push(m) };
    await run(dir, HEAD1, options);
    await run(dir, HEAD2, options);
    const files = [...["data", "public/data"].flatMap((d) => readdirSync(join(dir, d)).map((f) => `${d}/${f}`))];
    assert.equal(files.length, 10);
    const secrets = [...logs.map((l) => l.transactionHash), SENDER, OTHER_SENDER].map((x) => x.slice(2));
    for (const bytes of [...files.map((f) => read(dir, f)), Buffer.from(messages.join("\n"))]) {
      const text = bytes.toString("latin1"), hex = bytes.toString("hex");
      for (const s of secrets) assert.ok(!text.includes(s) && !hex.includes(s));
    }
  }));

test("the validator rejects changed groups", () =>
  inTemp(async (temp) => {
    const dir = temp();
    await run(dir, HEAD1);
    const files = Object.fromEntries(["data/deposits.csv", "public/data/railgun-eth.bin", MANIFEST].map((p) => [p, read(dir, p)]));
    const rejects = (change) => {
      change();
      assert.throws(() => validatePools(dir), /WETH pool: CSV does not reproduce the pool groups/);
      for (const [p, bytes] of Object.entries(files)) writeFileSync(join(dir, p), bytes);
      validatePools(dir);
    };
    // A split group in the pool file, with a correct hash.
    rejects(() => {
      const bytes = read(dir, "public/data/railgun-eth.bin"), manifest = manifestOf(dir);
      const index = depositsOf(dir, "weth").findLastIndex((d) => d.amount >= 77e9 && d.amount <= 77e9 + 5);
      bytes.writeUInt32LE(99_999, 16 + manifest.count * 12 + index * 4);
      writeFileSync(join(dir, "public/data/railgun-eth.bin"), bytes);
      writeFileSync(join(dir, MANIFEST), JSON.stringify({ ...manifest, sha256: sha(bytes) }));
    });
    const csv = (change) => () =>
      writeFileSync(join(dir, "data/deposits.csv"), writeCsv(change(parseCsv(files["data/deposits.csv"].toString()))));
    rejects(csv((rows) => rows.with(-1, { ...rows.at(-1), group: rows.at(-2).group })));
    rejects(csv((rows) => rows.map(({ group, ...d }) => d)));
    rejects(csv((rows) => rows.with(-1, { ...rows.at(-1), group: undefined })));
    rejects(() => writeFileSync(join(dir, MANIFEST), JSON.stringify({ ...manifestOf(dir), grouping: "none" })));
  }));

test("CSV group column: read back as written, and bad rows are refused", () => {
  const rows = [
    { block: 1, time: 100, amountWei: 1n },
    { block: 2, time: 101, amountWei: 2n, group: 1 },
    { block: 3, time: 102, amountWei: 2n, group: 1 },
  ];
  assert.equal(writeCsv(rows), "block,time,amount_wei,group\n1,100,1,\n2,101,2,1\n3,102,2,1\n");
  assert.deepEqual(parseCsv(writeCsv(rows)), rows);
  assert.throws(() => parseCsv("block,time,amount_wei,group\n1,100,1\n"), /row/);
  assert.throws(() => parseCsv("block,time,amount_wei,group\n1,100,1,x\n"), /row/);
  assert.throws(() => parseCsv("block,time,amount_wei\n1,100,1,0\n"), /row/);
  assert.throws(() => parseCsv("block,time,amount_wei,sender\n1,100,1,0\n"), /columns/);
});

test("lookups in steps give the same groups as one lookup of every sender", () => {
  let seed = 11;
  const random = (k) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % k;
  for (let round = 0; round < 200; round++) {
    const make = () => ({ units: random(30) * 2500, who: "s" + random(4) });
    const rows = [], all = Array.from({ length: 40 }, make);
    for (let day = 0; day < 4; day++) {
      rows.push(...all.slice(day * 10, day * 10 + 10).map((r) => ({ ...r })));
      const lookups = rowsToLookUp(rows, 5000);
      for (const row of rows) delete row.sender;
      for (const row of lookups) row.sender = row.who;
      setGroups(rows, rows, 5000);
    }
    const once = all.map((r) => ({ ...r }));
    for (const row of rowsToLookUp(once, 5000)) row.sender = row.who;
    setGroups(once, once, 5000);
    assert.deepEqual(rows.map((r) => r.group), once.map((r) => r.group));
    rows.forEach((a, i) =>
      rows.forEach((b, j) => {
        if (i !== j && a.who === b.who && Math.abs(a.units - b.units) <= 5000) assert.equal(a.group, b.group);
        if (a.who !== b.who) assert.notEqual(a.group, b.group);
      }),
    );
  }
});
