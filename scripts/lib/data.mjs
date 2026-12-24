import { createHash } from "node:crypto";
import { poolSize, NO_GROUP } from "../../lib/pool/index.mjs";
import { TOKENS, toUnits } from "./tokens.mjs";
const isReshield = (d) => d.kind === "reshield";
export const WINDOW_SECONDS = 180 * 86400;
const COLUMNS = "block,time,amount_wei";
// Public shields may have a fourth column, the group (scripts/lib/groups.mjs). It is
// empty for rows that left the window before groups were kept. Older files lack it.
export function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/),
    header = lines.shift(),
    pattern = header === `${COLUMNS},group` ? /^\d+,\d+,\d+,\d*$/ : /^\d+,\d+,\d+$/;
  if (![COLUMNS, `${COLUMNS},group`].includes(header))
    throw Error("Unexpected deposit CSV columns.");
  let previous = -1;
  return lines.filter(Boolean).map((line) => {
    if (!pattern.test(line)) throw Error("Invalid deposit CSV row.");
    const [block, time, amount, group] = line.split(",");
    const row = {
      block: Number(block),
      time: Number(time),
      amountWei: BigInt(amount),
    };
    if (group) row.group = Number(group);
    if (
      !Number.isSafeInteger(row.block) ||
      row.block < previous ||
      !Number.isSafeInteger(row.time) ||
      row.time <= 0 ||
      row.amountWei <= 0n
    )
      throw Error("Invalid or unsorted deposit CSV.");
    previous = row.block;
    return row;
  });
}
export function writeCsv(rows) {
  const grouped = rows.some((d) => d.group !== undefined);
  return (
    (grouped ? `${COLUMNS},group\n` : `${COLUMNS}\n`) +
    rows
      .map((d) => `${d.block},${d.time},${d.amountWei}` + (grouped ? `,${d.group ?? ""}` : ""))
      .join("\n") +
    "\n"
  );
}
/**
 * The group column of a pool file: numbers in order of first appearance, NO_GROUP for
 * reshields. Null when a public shield has no group: the pool then has none.
 */
export function poolGroups(rows) {
  if (!rows.every((d) => isReshield(d) || Number.isSafeInteger(d.group))) return null;
  const numbers = new Map();
  return rows.map((d) => {
    if (isReshield(d)) return NO_GROUP;
    if (!numbers.has(d.group)) numbers.set(d.group, numbers.size);
    return numbers.get(d.group);
  });
}
export function encodePool(
  rows,
  {
    dataTime,
    lastBlock,
    firstBlock,
    lastBlockHash,
    builtAt = new Date().toISOString(),
    asset = TOKENS[0],
  },
) {
  // Public shields before reshields at the same time, so a reader that merges
  // the two CSV files in that order reproduces the pool.
  const recent = rows
    .filter((d) => d.time >= dataTime - WINDOW_SECONDS && d.time <= dataTime)
    .sort((a, b) => a.time - b.time || isReshield(a) - isReshield(b));
  if (!recent.length)
    throw Error("No eligible deposits in the 180-day window.");
  const reshieldCount = recent.filter(isReshield).length;
  // Version 2 adds one depositor group number per deposit (never an address).
  // Version 3 adds the kind (public shield or reshield) and allows no group.
  const groups = poolGroups(recent);
  const version = reshieldCount ? 3 : groups ? 2 : 1;
  const n = recent.length;
  const bytes = Buffer.alloc(poolSize(version, n));
  bytes.write("EXCK");
  bytes.writeUInt32LE(version, 4);
  bytes.writeUInt32LE(n, 8);
  recent.forEach((d, i) => {
    // Stored unit: 10^-unitDecimals tokens (nano-ETH for WETH, 1e-6 for USDT and USDC).
    const units = toUnits(d.amountWei, asset);
    if (units > BigInt(Number.MAX_SAFE_INTEGER) || units < 0n)
      throw Error("Deposit exceeds the EXCK v1 amount range.");
    bytes.writeDoubleLE(Number(units), 16 + i * 8);
    bytes.writeUInt32LE(d.time, 16 + n * 8 + i * 4);
    if (version >= 2) bytes.writeUInt32LE(groups?.[i] ?? NO_GROUP, 16 + n * 12 + i * 4);
    if (version === 3) bytes.writeUInt8(isReshield(d) ? 1 : 0, 16 + n * 16 + i);
  });
  const manifest = {
    version,
    pool: asset.pool,
    token: asset.contract,
    chainId: 1,
    file: asset.file,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    count: n,
    publicCount: n - reshieldCount,
    reshieldCount,
    firstDepositTime: recent[0].time,
    lastDepositTime: recent.at(-1).time,
    dataTime,
    firstBlock,
    lastBlock,
    lastBlockHash,
    confirmations: 64,
    buildTime: builtAt,
    source: reshieldCount
      ? `Ethereum mainnet RAILGUN Shield events, ${asset.symbol} only; reshields (swap outputs: transactions with Nullified events) are marked and can raise a score, never lower it.`
      : `Ethereum mainnet RAILGUN Shield events, ${asset.symbol} only; excludes transactions with Nullified events.`,
  };
  // The data contract: the window and the grouping rule travel with the pool.
  manifest.windowStart = dataTime - WINDOW_SECONDS;
  manifest.windowEnd = dataTime;
  manifest.grouping = groups ? "tx-sender" : "none";
  return { bytes, manifest };
}
