// Groups pool deposits by the address that sent each shield transaction.
// Addresses stay in memory: only group numbers are written to the pool file.

/** Sender of each transaction hash, with batched JSON-RPC and a slow fallback. */
export async function sendersOf(hashes, { rpc, size = 100 }) {
  const from = new Map();
  const add = (hash, tx) => {
    // A reply for another transaction would give a wrong sender.
    if (tx?.hash?.toLowerCase() !== hash.toLowerCase() || !/^0x[0-9a-f]{40}$/i.test(tx.from || ""))
      throw Error("Missing transaction sender.");
    from.set(hash, tx.from.toLowerCase());
  };
  for (let i = 0; i < hashes.length; i += size) {
    const chunk = hashes.slice(i, i + size),
      call = (hash) => ["eth_getTransactionByHash", [hash]];
    try {
      const txs = await rpc.batch(chunk.map(call));
      chunk.forEach((hash, n) => add(hash, txs[n]));
    } catch {
      for (const hash of chunk) add(hash, await rpc(...call(hash)));
    }
  }
  return from;
}

/** Group number per row: the order in which each sender first appears. */
export function assignGroups(rows, from) {
  const ids = new Map();
  return rows.map((row) => {
    const sender = from.get(row.hash);
    if (!sender) throw Error("Missing transaction sender.");
    if (!ids.has(sender)) ids.set(sender, ids.size);
    return ids.get(sender);
  });
}

/**
 * Gives each stored window row the hash of its shield transaction. The fresh list
 * may hold extra internal reshields; every stored row must find its transaction.
 */
export function matchHashes(windowRows, fresh) {
  const queue = new Map();
  for (const tx of fresh) {
    const key = `${tx.block}:${tx.amountWei}`;
    if (!queue.has(key)) queue.set(key, []);
    queue.get(key).push(tx.hash);
  }
  return windowRows.map((row) => {
    const hash = queue.get(`${row.block}:${row.amountWei}`)?.shift();
    if (!hash)
      throw Error("Depositor groups do not match the stored deposits. Rebuild the pool.");
    return { ...row, hash };
  });
}

/**
 * The rows whose sender decides a group: `units` within `tolerance` of another row,
 * where at least one of the two has no group yet.
 */
export function rowsToLookUp(rows, tolerance) {
  const wanted = new Set(),
    near = (a, b) => b && Math.abs(a.units - b.units) <= tolerance,
    sorted = rows.slice().sort((a, b) => a.units - b.units);
  for (const list of [sorted, sorted.toReversed()]) {
    let previous, open;
    for (const row of list) {
      if (near(row, open) || (row.group === undefined && near(row, previous))) wanted.add(row);
      if (row.group === undefined) open = row;
      previous = row;
    }
  }
  return rows.filter((row) => wanted.has(row));
}

/**
 * Gives every row a group. Rows of one sender (`sender`, set on the rows of
 * rowsToLookUp) within `tolerance` of each other share a group, and groups that rows
 * already have stay together. Any other row is alone in its group, so nothing shows
 * that one sender made shields of different amounts. A group is the number in `all`
 * (every row of the CSV file) of its first row.
 */
export function setGroups(all, rows, tolerance) {
  const parent = new Map(),
    root = (g) => (parent.has(g) ? root(parent.get(g)) : g),
    groupOf = (row) => root(row.group ?? row);
  const sorted = rows
    .filter((row) => row.sender)
    .sort((a, b) => (a.sender < b.sender ? -1 : a.sender > b.sender ? 1 : a.units - b.units));
  sorted.forEach((row, i) => {
    const last = sorted[i - 1];
    if (last?.sender !== row.sender || row.units - last.units > tolerance) return;
    const [a, b] = [groupOf(last), groupOf(row)];
    if (a !== b) parent.set(b, a);
  });
  const inWindow = new Set(rows),
    numbers = new Map();
  all.forEach((row, i) => {
    if (row.group === undefined && !inWindow.has(row)) return;
    const group = groupOf(row);
    if (!numbers.has(group)) numbers.set(group, i);
    row.group = numbers.get(group);
  });
}
