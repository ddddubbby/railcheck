// One sender's repeated shields of the same amount count once in the score.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  prepare, score, assess, plan, check, parseAmount, toStored, ETH_ASSET, USDT_ASSET,
} from "../lib/index.mjs";
import { amountScore, countSets, inspect } from "../lib/engine/index.mjs";
import { NO_GROUP } from "../lib/pool/index.mjs";

const now = 1_800_000_000;
const eth = (s) => parseAmount(s);
const stored = (wei) => Number(toStored(wei));
const no = { addressReuse: false, pastTransfer: false, restOfDeposit: false, swapGasPayer: "broadcaster" };
let seed = 20261224;
const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
// Shields of different senders at spread amounts, so the pool is not empty around the target.
const others = Array.from({ length: 300 }, (_, i) => ({
  id: i, amount: Math.floor(1e8 + rand() * 9e9), time: now - 90_000 - i * 600, group: i, kind: "public",
}));
const target = eth("3.1337");
const first = { id: 5000, amount: stored(target), time: now - 50_000, group: 5000, kind: "public" };
const copies = (count, { amount = stored(target), group = 6000, vary = () => 0 } = {}) =>
  Array.from({ length: count }, (_, i) => ({
    id: 6000 + i, amount: amount + vary(i), time: now - 40_000 + i, group: typeof group === "function" ? group(i) : group, kind: "public",
  }));
const ungroup = (deposits) => deposits.map(({ group, ...d }) => d);

for (const count of [18, 25])
  for (const [name, vary] of [["equal", () => 0], ["varied inside the tolerance", (i) => (i % 2 ? i : -i)], ["spread over the tolerance", (i) => Math.round((i / (count - 1) - 0.5) * 10000)]])
    test(`${count} ${name} shields of one sender do not lower the score of an amount`, () => {
      const deposits = [...others, first, ...copies(count, { vary })];
      const pool = prepare(deposits, { now });
      assert.ok(score(prepare(ungroup(deposits), { now }), target).score <= 5, "without groups each one counts");
      assert.ok(score(pool, target).score > 20);
      const { score: expected } = score(pool, target);
      const a = assess(pool, { action: "unshield", amount: target, context: no });
      assert.equal(a.status, "attention");
      assert.equal(a.score, expected);
      // Every other way to the score agrees, and the match table still has rows.
      assert.equal(amountScore(deposits, target).score, expected);
      assert.equal(check(deposits, target, "no", "no", "no", now).amountScore, expected);
      assert.equal(check(deposits, target, "no", "no", "no", now).score, expected);
      assert.equal(plan(pool, { action: "unshield", amount: target, context: no }).assessment.score, expected);
      const full = inspect(pool, target);
      assert.equal(full.score, expected);
      assert.ok(full.sets.length > 0 && full.points.length > 0);
      assert.ok(full.sets.every((s) => s.deposits.every((d) => deposits.some((x) => x.id === d.id))));
    });

test("equal shields of different senders still count one each", () => {
  const deposits = [...others, first, ...copies(25, { group: (i) => 6000 + i })];
  assert.equal(score(prepare(deposits, { now }), target).score, score(prepare(ungroup(deposits), { now }), target).score);
  assert.ok(score(prepare(deposits, { now }), target).score <= 5);
});

test("a planned amount is never one that a single sender repeated", () => {
  const input = eth("7.4"), credit = input - (input * 25n) / 10000n;
  const quiet = others.filter((d) => Math.abs(d.amount - stored(credit)) > 2e8);
  for (const vary of [() => 0, (i) => i]) {
    // One shield of 7.9, so that unshielding 7.9 stands out and a smaller amount is searched.
    const deposits = [...quiet, { ...first, amount: stored(eth("7.9")) }, ...copies(30, { amount: stored(credit), vary })];
    const shield = (list) =>
      plan(prepare(list, { now }), { action: "shield", amount: eth("7.3"), constraint: "flexible" }).alternatives;
    const unshield = (list) =>
      plan(prepare(list, { now }), { action: "unshield", amount: eth("7.9"), constraint: "flexible", context: no }).alternatives;
    if (vary(1) === 0) {
      assert.deepEqual(shield(ungroup(deposits)).map((a) => a.amounts.shieldInput), [input]);
      assert.deepEqual(unshield(ungroup(deposits)).map((a) => a.amounts.unshieldAmount), [credit]);
    }
    assert.deepEqual(shield(deposits), []);
    const repeated = (wei) => copies(30, { amount: stored(credit), vary }).some((d) => d.amount === stored(wei));
    assert.ok(unshield(deposits).every((a) => !repeated(a.amounts.unshieldAmount)));
  }
});

test("two equal shields of one sender, unshielded together, are still found", () => {
  const half = eth("5.1234"), both = 2n * half;
  const deposits = [...others, ...copies(2, { amount: stored(half) })];
  const before = score(prepare(ungroup(deposits), { now }), both).score;
  assert.ok(before > 5);
  assert.ok(score(prepare(deposits, { now }), both).score >= before);
  assert.ok(inspect(prepare(deposits, { now }), both).sets.some((s) => s.deposits.length === 2));
});

test("USDT and USDC: only exactly equal shields of one sender are repeats", () => {
  const amount = 3_133_700_000, options = { now, asset: USDT_ASSET };
  const pool = (vary) => prepare([...others, { ...first, amount }, ...copies(25, { amount, vary })], options);
  assert.ok(score(pool(() => 0), BigInt(amount)).score > 20);
  assert.equal(pool((i) => i + 1).once, undefined, "one base unit apart is another amount");
});

test("reshields and shields with no group are never merged", () => {
  for (const extra of [{ kind: "reshield", group: NO_GROUP }, { kind: "reshield" }, { kind: "public", group: NO_GROUP }, { kind: "public" }]) {
    const same = copies(25).map(({ group, kind, ...d }) => ({ ...d, ...extra }));
    const pool = prepare([...others, first, ...same], { now });
    assert.equal(pool.once, undefined);
    assert.equal(pool.unified?.once, undefined);
  }
});

test("random pools: the score is never lower than with every shield counted, and equal without repeats", () => {
  let raised = 0;
  for (let round = 0; round < 300; round++) {
    const senders = 1 + Math.floor(rand() * 12), step = [1, 2500, 5000, 1e6][round % 4];
    const deposits = Array.from({ length: 5 + Math.floor(rand() * 60) }, (_, id) => {
      const kind = round % 3 === 0 && rand() < 0.2 ? "reshield" : "public";
      return {
        id, kind, amount: 1e8 + Math.floor(rand() * 12) * step, time: now - 1 - Math.floor(rand() * 1e6),
        group: kind === "reshield" ? NO_GROUP : Math.floor(rand() * senders),
      };
    });
    const grouped = prepare(deposits, { now }), plain = prepare(ungroup(deposits), { now }),
      unique = prepare(deposits.map((d) => ({ ...d, group: d.kind === "reshield" ? NO_GROUP : d.id })), { now });
    for (let i = 0; i < 6; i++) {
      const sum = Array.from({ length: 1 + (i % 3) }, () => deposits[Math.floor(rand() * deposits.length)].amount).reduce((a, b) => a + b);
      const wei = BigInt(sum) * 10n ** 9n, got = score(grouped, wei), old = score(plain, wei);
      assert.ok(got.score >= old.score, `${got.score} < ${old.score}`);
      if (got.score > old.score) raised++;
      if (got.fromSwapOutputs) {
        const publicOnly = prepare(deposits.filter((d) => d.kind === "public"), { now });
        assert.ok(got.score > score(publicOnly, wei).score);
      }
      assert.deepEqual(score(unique, wei), old);
      if (!grouped.once && !grouped.unified?.once) assert.deepEqual(got, old);
    }
    // One pass over all shields counts the same sets as a pass without the repeats.
    if (grouped.once) {
      const wei = BigInt(2 * deposits[0].amount) * 10n ** 9n;
      assert.deepEqual(countSets(grouped.amounts, wei, 5000, 10n ** 9n, grouped.before).once, countSets(grouped.once.amounts, wei));
    }
  }
  assert.ok(raised > 50);
});
