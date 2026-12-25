// One flow for shield and unshield: assess, optionally adjust, review.
// Amounts and answers stay in memory: no storage, no URL, no network after load.
import { parseAmount, formatWei, afterUnshieldFee, beforeUnshieldFee, ETH_ASSET, USDT_ASSET, USDC_ASSET } from "./lib/engine/index.mjs";

// Token chips: the one source for the chip row. Adding a token is a one-line
// change here. `covered: false` dashes the outline and turns the form off. A token
// with `pool: true` starts as not covered and turns covered when the worker
// reports its pool loaded, verified and complete (a full 180-day window). The
// first entry is the default.
export const TOKENS = [
  { id: "weth", label: "WETH", asset: ETH_ASSET, covered: true },
  { id: "usdt", label: "USDT", asset: USDT_ASSET, covered: false, pool: true },
  { id: "usdc", label: "USDC", asset: USDC_ASSET, covered: false, pool: true },
  { id: "other", label: "Other", covered: false },
];
// Per page load: which tokens are covered (stable pools after "ready") and the
// shields in each pool file.
const covered = Object.fromEntries(TOKENS.map((t) => [t.id, t.covered])),
  counts = {};

const $ = (id) => document.getElementById(id),
  form = $("flow-form"),
  panel = $("result"),
  canvas = $("crowd"),
  ctx = canvas.getContext("2d"),
  reduced = matchMedia("(prefers-reduced-motion: reduce)");
let worker,
  ready = false,
  // The "pools" message (or a load error) has come: until then a stable chip
  // says its pool is still loading.
  settled = false,
  request = 0,
  last = null,
  pool = 0,
  start = 0,
  frame,
  lastSets = [],
  lastLit = [],
  // What a typed unshield amount is in the user's wallet: "balance" (it leaves the
  // private balance) or "recipient" (they get it). Unknown until the user picks; then
  // kept for this page only.
  means,
  // A suggested amount the user took before picking: it is what leaves the balance.
  taken = null;
// The links panel (UI-5): four optional toggles, "?" (unsure) by default. Each
// name is the engine context field; "?" is undefined, never "no".
const LINKS = {
  addressReuse: { yes: true, no: false },
  pastTransfer: { yes: true, no: false },
  restOfDeposit: { yes: true, no: false },
  swapGasPayer: { yes: "public-wallet", no: "broadcaster" },
};
// The asset of the form: the last token picked that has one. Amounts are typed,
// parsed and shown in its decimals, with its word (ETH for WETH, else the symbol).
let asset = ETH_ASSET;
const unit = () => asset.unit ?? asset.symbol;
const eth = (wei) => `${formatWei(BigInt(wei), undefined, asset)} ${unit()}`;
const date = (t) =>
  new Date(t * 1000).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
const el = (tag, content, cls) => {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (cls) node.className = cls;
  return node;
};
const action = () => form.querySelector("input[name=action]:checked")?.value || "unshield";
const value = (name) => form.querySelector(`input[name=${name}]:checked`)?.value;

function notice(message) {
  $("notice").hidden = !message;
  $("notice").textContent = message || "";
}
function load() {
  $("progress").hidden = false;
  worker = new Worker("/worker.mjs", { type: "module" });
  worker.onmessage = ({ data }) => {
    if (data.type === "ready") {
      ready = true;
      $("progress").hidden = true;
      $("data-date").textContent = "Data updated " + date(data.manifest.dataTime);
      // File rows, swap outputs included: lit ids are positions in the file.
      pool = data.manifest.count;
      Object.assign(counts, data.counts);
      notice();
    }
    // The stable pools, after WETH: each is covered only when it loaded,
    // verified and complete.
    if (data.type === "pools") {
      Object.assign(counts, data.counts);
      for (const t of TOKENS) if (t.pool) covered[t.id] = !!data.covered?.[t.id];
      settled = true;
      chips(true);
      coverage();
    }
    if (data.type === "error" && data.id === undefined) {
      settled = true;
      chips(true);
      return notice(data.message);
    }
    if (data.id !== request) return;
    // Never one token's result under another token's chip.
    if (data.token && data.token !== token().id) return;
    if (data.type === "plan" || data.type === "ask") {
      // Keep the scan on screen briefly so the result does not flash.
      // aria-busy stays true until render puts the result on the page.
      const wait = reduced.matches ? 0 : Math.max(0, 600 - (performance.now() - start));
      setTimeout(() => {
        if (data.id !== request) return;
        if (data.type === "ask") ask(data);
        else render(data);
        stop();
      }, wait);
    }
    if (data.type === "error") {
      stop();
      panel.hidden = true;
      notice(data.message);
    }
  };
  worker.onerror = () => {
    settled = true;
    chips(true);
    notice("Couldn't load pool data. Check your connection and try again.");
  };
  worker.postMessage({ type: "load" });
}

// One radio per token. Built before the form shows. When the pools load, the
// chips are updated in place.
function chips(update = false) {
  if (update) {
    for (const chip of $("token-chips").children) face(chip, TOKENS.find((t) => t.id === chip.querySelector("input").value));
    return;
  }
  $("token-chips").replaceChildren(
    ...TOKENS.map((token, i) => {
      const chip = el("label", undefined, "chip"),
        input = el("input");
      Object.assign(input, { type: "radio", name: "token", value: token.id });
      if (!i) input.setAttribute("checked", "");
      chip.append(input, el("span"));
      face(chip, token);
      return chip;
    }),
  );
}
function face(chip, token) {
  const input = chip.querySelector("input"),
    on = covered[token.id];
  chip.dataset.covered = on;
  if (on) input.removeAttribute("aria-describedby");
  else
    input.setAttribute("aria-describedby", !token.pool ? "token-not-covered" : settled ? "token-incomplete" : "token-loading");
  chip.querySelector("span").textContent = token.label;
}
const token = () => TOKENS.find((t) => t.id === value("token")) || TOKENS[0];
// Fail early: a token that is not covered turns the form off before any typing.
// The typed amount stays, so switching back to a covered token goes on from it.
function coverage() {
  const t = token(),
    off = !covered[t.id];
  form.dataset.covered = !off;
  $("amount").disabled = off;
  $("check-button").disabled = off;
  for (const step of form.querySelectorAll(".step")) step.toggleAttribute("inert", off);
  if (t.asset && t.asset !== asset) {
    asset = t.asset;
    for (const span of form.querySelectorAll(".amount-wrap > span")) span.textContent = unit();
    reparse();
  }
}
// A new token has other decimals: the typed amounts are read again. An amount
// the new token cannot take shows its error at once, without moving focus.
function reparse() {
  for (const id of ["amount", "balance"]) {
    const input = $(id),
      error = $(id + "-error"),
      text = input.value.trim();
    try {
      if (text) parseAmount(text, asset);
      error.hidden = true;
      input.removeAttribute("aria-invalid");
    } catch (e) {
      error.textContent = e.message;
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
    }
  }
}
// The form follows the action: shield has no address questions.
function sync() {
  const shield = action() === "shield";
  $("amount-label").textContent = shield ? "Amount to shield" : "Amount to unshield";
  $("constraint-legend").textContent = "Flexible amount?";
  $("flexible-label").textContent = shield ? "Yes, within 10%" : "Yes, down to 70%";
  $("unshield-options").hidden = shield;
  $("check-button").textContent = shield ? "Check shield amount" : "Check unshield amount";
  // The old message names the old action, so clear it when the action changes.
  for (const id of ["amount", "balance"]) {
    $(id + "-error").hidden = true;
    $(id).removeAttribute("aria-invalid");
  }
}
// Reads an amount field: its text, "" when optional and empty, or null when invalid.
function field(id, optional = false, emptyMessage = "Enter an amount.") {
  const input = $(id),
    error = $(id + "-error"),
    text = input.value.trim();
  try {
    if (!(optional && !text)) {
      if (!text) throw Error(emptyMessage);
      parseAmount(text, asset);
    }
    error.hidden = true;
    input.removeAttribute("aria-invalid");
    return text;
  } catch (e) {
    error.textContent = e.message;
    error.hidden = false;
    input.setAttribute("aria-invalid", "true");
    input.focus();
    return null;
  }
}
// A re-run from the links panel is quiet: focus and scroll stay in the panel.
let quiet = false;
function submit(event, options = {}) {
  event?.preventDefault();
  quiet = !!options.quiet;
  if (!covered[token().id]) return;
  const verb = action() === "shield" ? "shield" : "unshield",
    amount = field("amount", false, `Enter an amount to ${verb}.`);
  if (amount === null) return;
  const message = { type: "plan", token: token().id, action: action(), amount, constraint: value("constraint") };
  if (message.action === "unshield") {
    const balance = field("balance", true);
    if (balance === null) return;
    message.means = means ?? (amount === taken ? "balance" : undefined);
    const typed = parseAmount(amount, asset),
      leaves = message.means === "recipient" ? beforeUnshieldFee(typed)[0] : typed;
    if (balance && parseAmount(balance, asset) < leaves) {
      const input = $("balance"),
        error = $("balance-error");
      error.textContent = "Balance is less than that amount.";
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.focus();
      return;
    }
    message.context = Object.fromEntries(
      Object.entries(LINKS).map(([q, map]) => [q, map[value(q)]]),
    );
    message.balance = balance;
  }
  if (!ready)
    return notice("Couldn't load pool data. Check your connection and try again.");
  request++;
  last = message;
  // The crowd of the picked pool: lit ids are positions in its file.
  pool = counts[message.token] ?? pool;
  $("check-button").setAttribute("aria-busy", "true");
  start = performance.now();
  panel.hidden = false;
  panel.setAttribute("aria-busy", "true");
  $("readout").hidden = true;
  $("band").textContent = "";
  $("result-copy").replaceChildren();
  $("verdict").replaceChildren();
  $("pips").hidden = true;
  $("reading").hidden = true;
  canvas.hidden = false;
  matches([]);
  $("scan-label").hidden = false;
  if (!reduced.matches) animate();
  else draw([]);
  worker.postMessage({ ...message, id: request });
}
// The pixel crowd: each cell is a group of deposits; lit cells match the amount.
function draw(ids, scan = 0) {
  const width = canvas.clientWidth,
    height = 64,
    dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = height * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const count = pool || 1,
    group = Math.ceil(count / 600),
    cells = Math.ceil(count / group),
    columns = Math.max(1, Math.floor(width / 7)),
    rows = Math.ceil(cells / columns),
    stepY = height / Math.max(rows, 1),
    stepX = width / columns,
    lit = new Set(ids.map((id) => Math.floor(id / group))),
    color = getComputedStyle(panel).getPropertyValue("--band").trim();
  for (let i = 0; i < cells; i++) {
    const x = i % columns,
      y = Math.floor(i / columns);
    ctx.fillStyle = lit.has(i)
      ? color
      : scan && Math.abs(x / columns - scan) < 0.07
        ? "rgba(174,188,229,.6)"
        : "rgba(255,255,255,.10)";
    ctx.fillRect(x * stepX, y * stepY, Math.max(1, stepX - 2), Math.max(1, stepY - 2));
  }
}
// One scan loop at a time: a second submit (double click, double Enter) cancels
// the frame the first one queued, so stop() always ends the only loop.
function animate() {
  draw([], ((performance.now() - start) % 600) / 600);
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(animate);
}
function stop() {
  cancelAnimationFrame(frame);
  $("check-button").removeAttribute("aria-busy");
  panel.setAttribute("aria-busy", "false");
}
function readout(score, band) {
  $("readout").hidden = false;
  $("scan-label").hidden = true;
  const meter = $("meter");
  meter.setAttribute("aria-valuenow", score);
  meter.setAttribute("aria-valuetext", `${score} out of 100. ${band}.`);
  [...meter.children].forEach((cell, i) => cell.classList.toggle("on", i < Math.ceil(score / 10)));
  if (reduced.matches) return ($("score").textContent = score);
  const begin = performance.now();
  const decode = () => {
    if (performance.now() - begin >= 280) return ($("score").textContent = score);
    $("score").textContent = String(Math.floor(Math.random() * 100)).padStart(2, "0");
    requestAnimationFrame(decode);
  };
  decode();
}

const QUESTION = {
  addressReuse: "same address",
  pastTransfer: "past transfers",
  restOfDeposit: "rest of shield",
  swapGasPayer: "swap gas from a public wallet",
};
// The three state pips (UI-3), read from the v2 parts of the result. "filled": a
// problem was found, in the band colour. "unknown": shown as "?", in amber.
// "empty": nothing found, a neutral outline. null: the pip does not apply and is
// not shown (Links for a shield, Amount when nothing was scored). No state uses
// the green of a Low band (UI-R7).
// The rest-of-shield answer is a link too: its question is in the links panel,
// which the Links pip opens. So a rest-of-deposit finding fills the Links pip, and
// every attention result has at least one filled pip.
export function pipStates(a) {
  const exposure = a.amountExposure,
    rest = a.findings?.some((f) => f.code === "rest-of-deposit"),
    links = rest && a.addressLinks ? "found" : a.addressLinks?.state,
    coverage = a.coverage?.state;
  return {
    amount: exposure ? (exposure.band === "Low" ? "empty" : "filled") : null,
    links: { found: "filled", unknown: "unknown", "none-reported": "empty" }[links] ?? null,
    coverage: { limited: "unknown", complete: "empty" }[coverage] ?? null,
  };
}
const PIP = {
  amount: { label: "Amount", says: { filled: "stands out", empty: "blends in" } },
  links: { label: "Links", says: { filled: "found", unknown: "unknown", empty: "none reported" } },
  coverage: { label: "Coverage", says: { unknown: "limited", empty: "complete" } },
};
// One pip per part: a one-word label and a cue. The state is in the accessible
// name only ("Links: unknown"). Links opens the links panel in place (UI-5);
// Coverage does too when the missing part is the rest-of-shield answer.
function pips(a) {
  const states = pipStates(a),
    answers = a.action === "unshield";
  $("pips").replaceChildren(
    ...Object.entries(states)
      .filter(([, state]) => state)
      .map(([name, state]) => {
        const { label, says } = PIP[name],
          opens = answers && (name === "links" || (name === "coverage" && a.coverage.missing.includes("rest-of-deposit"))),
          pip = el(opens ? "button" : "span", undefined, "pip"),
          cue = el("span", state === "unknown" ? "?" : undefined, "pip-cue");
        cue.setAttribute("aria-hidden", "true");
        pip.dataset.pip = name;
        pip.dataset.state = state;
        pip.append(label, el("span", `: ${says[state]}`, "sr-only"), cue);
        if (opens) {
          pip.type = "button";
          pip.setAttribute("aria-controls", "links");
          pip.onclick = () => openLinks();
        }
        const item = el("li");
        item.append(pip);
        return item;
      }),
  );
  $("pips").hidden = false;
}
// The verdict: the most important finding first, in 10 words or fewer. The pips
// already show what is unknown, so the verdict does not repeat it (UI-R3).
function headline(a) {
  const codes = a.findings.map((f) => f.code),
    link = a.findings.find((f) => f.code === "address-link");
  if (a.action === "shield")
    return a.status === "attention"
      ? "Unusual amount: a full unshield matches easily."
      : a.status === "clear"
        ? "This shield blends in."
        : "Amount blends in; other checks are incomplete.";
  if (link)
    return {
      "address-reuse": "Same address as the shield. Use another.",
      "past-transfer": "Past transfer links these addresses. Use another.",
      // A new address does not help when the swap gas already links the funds.
      "swap-gas-payer": "A public wallet paid the swap gas.",
    }[link.reason];
  if (codes.includes("rest-of-deposit")) return "Combined unshields match your shield.";
  if (codes.includes("amount-stands-out")) return "Amount stands out.";
  if (a.status === "incomplete") return "Amount blends in; other checks are incomplete.";
  return "Blends in, with no links found.";
}
// The two sides of an unshield: what leaves the private balance and what the
// recipient gets, with the fee on the arrow. `typed` marks the side the user typed.
const SIDE = {
  balance: { label: "Balance", sign: "\u2212", path: "M6 1 10.5 2.8V6c0 2.6-1.9 4.4-4.5 5C3.4 10.4 1.5 8.6 1.5 6V2.8Z" },
  recipient: { label: "Recipient", sign: "+", path: "M6 6a2.2 2.2 0 1 0 0-4.4A2.2 2.2 0 0 0 6 6ZM1.8 11c.3-2.2 2-3.4 4.2-3.4s3.9 1.2 4.2 3.4" },
};
// `exact` shows every decimal, for an amount to copy; else the picture stays short
// (the spoken form is always exact).
// `named: false` leaves the icons and signs to say which side is which: for a second
// picture, under one with names.
function feeFlow(leaves, typed, { exact = false, named = true } = {}) {
  const box = el("span", undefined, named ? "fee-flow" : "fee-flow plain"),
    amounts = { balance: BigInt(leaves), recipient: afterUnshieldFee(BigInt(leaves)) };
  for (const [side, { label, sign, path }] of Object.entries(SIDE)) {
    const cell = el("span", undefined, "fee-side"),
      name = el("span", undefined, "fee-name");
    cell.dataset.side = side;
    if (side === typed) cell.dataset.typed = "";
    name.append(icon(path));
    if (named) name.append(label);
    cell.append(name, el("span", sign + formatWei(amounts[side], exact ? undefined : Math.min(side === typed ? 9 : 6, asset.decimals), asset), "fee-amount"));
    if (side === "recipient") {
      const arrow = el("span", undefined, "fee-arrow"),
        rate = el("span", "0.25%", "fee-rate");
      if (named) arrow.append(el("span", "Fee"));
      else rate.append(el("span", " fee", "fee-word"));
      arrow.append(rate);
      box.append(arrow);
    }
    box.append(cell);
  }
  return box;
}
// Spoken form of the same picture.
const spoken = (leaves) =>
  `${eth(leaves)} leaves your balance, the recipient gets ${eth(afterUnshieldFee(BigInt(leaves)))}`;
function pick(side) {
  means = side;
  submit();
}
// The amount means two things, and they differ in risk: ask with two pictures, and
// show no score. Showing one would say which answer looks better.
function ask({ balance, recipient }) {
  panel.dataset.status = "ask";
  panel.dataset.band = "";
  $("readout").hidden = true;
  $("scan-label").hidden = true;
  canvas.hidden = true;
  const heading = el("p", "Which matches your wallet?", "verdict");
  heading.id = "reading-heading";
  const choices = el("div", undefined, "readings");
  choices.setAttribute("role", "group");
  choices.setAttribute("aria-labelledby", heading.id);
  for (const [side, leaves] of [["balance", balance], ["recipient", recipient]]) {
    const card = el("button", undefined, "reading-card");
    card.type = "button";
    card.dataset.means = side;
    card.setAttribute("aria-label", spoken(leaves));
    card.append(feeFlow(leaves, side));
    card.onclick = () => pick(side);
    choices.append(card);
  }
  show("", [heading], [choices]);
}
// Above a result: the amounts it is for, and a way to turn them round.
function reading({ means: side, other }, a) {
  const box = $("reading"),
    leaves = a.amounts?.unshieldAmount;
  box.hidden = !side || !leaves;
  if (box.hidden) return box.replaceChildren();
  const picture = feeFlow(leaves, side);
  picture.setAttribute("role", "img");
  picture.setAttribute("aria-label", spoken(leaves));
  box.replaceChildren(picture);
  if (!other) return;
  const swap = el("button", undefined, "reading-swap"),
    next = side === "balance" ? "recipient" : "balance";
  swap.type = "button";
  swap.title = next === "recipient" ? "The recipient gets the amount I typed" : "The amount I typed leaves my balance";
  swap.setAttribute("aria-label", swap.title);
  swap.append(icon("M2 4h8M7.5 1.5 10 4 7.5 6.5M10 8.5H2M4.5 6 2 8.5 4.5 11"));
  swap.onclick = () => pick(next);
  box.append(swap);
}
// First level (UI-3): band, meter, pips, one verdict line and what to do.
// Everything that explains it waits in "What this means".
function render({ result: r, sets, lit, count, manifest, means: side, other }) {
  const a = r.assessment,
    parts = [],
    notes = [];
  panel.dataset.status = a.status;
  if (a.status === "not-checked") {
    panel.dataset.band = "Medium";
    $("readout").hidden = true;
    $("scan-label").hidden = true;
    pips(a);
    matches([]);
    draw([]);
    return show("Not checked", [
      el("p", a.findings[0].code === "stale-data" ? "Pool data is out of date. Refresh later." : "Pool data doesn't cover 180 days.", "verdict"),
    ], []);
  }
  const band = a.status === "incomplete" ? "Incomplete" : a.band;
  // UI-R7: incomplete takes the amber state, never the green one.
  panel.dataset.band = band === "Incomplete" ? "Medium" : a.band;
  lastSets = sets || [];
  lastLit = lit || [];
  readout(a.score, band);
  reading({ means: side, other }, a);
  pips(a);
  matches(lastSets);
  draw(lastLit);
  const verdict = [el("p", headline(a), "verdict")];
  const found = a.findings.find((f) => f.code === "address-link");
  if (found) notes.push(el("p", "Changing the amount won't remove an address link."));
  if (a.status === "attention" && !found) {
    if (r.constraint !== "flexible") notes.push(el("p", "Your amount is fixed, so no alternatives were checked."));
    else if (r.alternatives.length)
      for (const alt of r.alternatives) {
        const amount = a.action === "shield" ? alt.amounts.shieldInput : alt.amounts.unshieldAmount,
          use = el("button", undefined, "secondary");
        use.type = "button";
        // An unshield shows both sides of the new amount, so it fits either kind of wallet.
        const shield = a.action === "shield",
          typed = side === "recipient" ? alt.amounts.recipientAmount : amount;
        use.classList.add("use-flow");
        use.setAttribute("aria-label", `Use ${eth(typed)} (score ${alt.score})${shield ? "" : ": " + spoken(amount)}`);
        use.append(
          el("span", "Use", "use-word"),
          shield ? el("span", eth(amount), "fee-amount") : feeFlow(amount, side, { exact: true, named: !side }),
          el("span", `${alt.band} ${alt.score}`, "use-score"),
        );
        use.onclick = () => choose(typed, !shield && !side);
        parts.push(use);
      }
    else if (a.action === "shield") parts.push(el("p", "No low-risk amount within 10%."));
    else {
      // The range searched follows from "down to 70%": it waits in the fold.
      parts.push(el("p", "No low-risk amount found."));
      const [from, to] = [r.searched.from, r.searched.to].map((x) => (side === "recipient" ? afterUnshieldFee(BigInt(x)) : BigInt(x)));
      notes.push(el("p", `No low-risk amount found between ${formatWei(from, undefined, asset)} and ${eth(to)}.`));
    }
  }
  const typed = a.action === "unshield" && !side ? parseAmount(last.amount, asset) : null;
  if (a.action === "unshield" && r.remainingBalance !== null && side) {
    // The balance icon of the picture above stands for the word.
    const left = el("p", undefined, "hint balance-left");
    left.append(icon(SIDE.balance.path), el("span", "Balance: ", "sr-only"), `${eth(r.remainingBalance)} left`);
    // Right under the verdict: it is for the amount checked, not a suggested one.
    verdict.push(left);
  }
  // The table comes first, so its explanation leads the fold.
  if (lastSets.length)
    notes.unshift(
      el(
        "p",
        lastSets.some((set) => set.deposits.length > 1)
          ? "An observer can link your unshield to one of these shields, or to a combination that adds up to your amount."
          : "An observer can link your unshield to one of these shields.",
      ),
      el("p", "Amounts shown are before the shield fee; dates are UTC.", "hint"),
    );
  if (lastSets.some((set) => set.deposits.some((d) => d.kind === "reshield")))
    notes.splice(2, 0, el("p", "Swap outputs come from private swaps rather than public shielding addresses.", "hint"));
  if (a.coverage?.missing.includes("swap-output-history"))
    notes.push(el("p", "Swap output history is incomplete, so some matches may be missing."));
  if (a.action === "shield") notes.push(el("p", "Check again when you unshield."));
  // What was checked, in one line, unknown answers included.
  const answers =
    a.action === "unshield"
      ? Object.entries(QUESTION).map(([q, label]) => {
          const v = last.context[q];
          return `${label} ${v == null ? "unknown" : v === true || v === "public-wallet" ? "yes" : "no"}`;
        })
      : [];
  const details = el("details");
  details.append(el("summary", "What this means"), ...notes);
  if (typed === null)
    details.append(
      el(
        "p",
        a.action === "shield"
          ? `The pool records ${eth(a.amounts.poolCredit)}.`
          : `The recipient gets ${eth(a.amounts.recipientAmount)} after RAILGUN's 0.25% fee.`,
      ),
    );
  else {
    details.append(el("p", "Same risk level before or after RAILGUN's 0.25% fee. The higher score is shown."));
    if (last.balance) {
      const left = (leaves) => `${formatWei(parseAmount(last.balance, asset) - leaves, 6, asset)} ${unit()}`;
      details.append(el("p", `Balance left: ${left(typed)}, or ${left(beforeUnshieldFee(typed)[0])} if the recipient gets ${eth(typed)}.`, "hint"));
    }
  }
  if (a.action === "shield")
    details.append(
      el(
        "p",
        a.senders === null
          ? `${a.deposits} ${a.deposits === 1 ? "shield has" : "shields have"} this pool amount.`
          : `${a.senders} transaction ${a.senders === 1 ? "sender" : "senders"}, ${a.deposits} shields with this pool amount.`,
      ),
    );
  if (a.action === "unshield" && a.modelScore !== a.score) details.append(el("p", `Amount score ${a.modelScore}.`));
  if (a.notes.includes("split-completes-total")) details.append(el("p", "If you unshield the rest later, observers can add the two together to match your original shield."));
  details.append(el("p", "!: issue found · ?: unknown · ✓: clear.", "hint"));
  details.append(el("p", `Checked: amount${answers.length ? ", " + answers.join(", ") : ""}. Not covered: timing, IP addresses.`, "hint"));
  details.append(el("p", `Based on ${count.toLocaleString("en")} shields over 180 days (updated ${date(manifest.dataTime)}).`, "hint"));
  // What shield and unshield mean: a link that was a hint in the form (UI-R5).
  const words = el("p", undefined, "hint"),
    link = el("a", "What these terms mean");
  link.href = "/how-it-works/#words";
  words.append(link);
  details.append(words);
  parts.push(details);
  show(band, verdict, parts);
}
// The shields an unshield of this amount could be linked to, open right under
// the meter and its pixel crowd: they are the reason for the score, so they
// never hide in the fold (UI-4, UI-R6). No sentence here: the heading, the data
// and a kind tag, per row when the kinds differ. The column names are for screen readers; the fold
// explains them.
function matches(sets) {
  const box = $("matches");
  box.hidden = !sets.length;
  if (!sets.length) return box.replaceChildren();
  const heading = el("h3", "Matches"),
    top = el("div", undefined, "matches-top"),
    kinds = new Set(sets.flatMap((set) => set.deposits.map(kindOf)));
  heading.id = "matches-heading";
  top.append(heading, el("span", String(sets.length), "matches-count"));
  // One kind only: its tag shows once, not on every row.
  if (kinds.size === 1) top.append(kindTag([...kinds][0]));
  box.replaceChildren(top, matchTable(sets, kinds.size > 1));
}
// Kind tags (UI-4, UI-R8): a shield sent from an address, or a swap output made
// by a private swap. The engine calls the second a "reshield"; the page never does.
const SVG = "http://www.w3.org/2000/svg";
const KIND = {
  shield: { label: "Shield", path: "M6 1 10.5 2.8V6c0 2.6-1.9 4.4-4.5 5C3.4 10.4 1.5 8.6 1.5 6V2.8Z" },
  "swap-output": { label: "Swap output", path: "M1.5 4h8M7 1.5 9.5 4 7 6.5M10.5 8h-8M5 5.5 2.5 8 5 10.5" },
};
const kindOf = (d) => (d.kind === "reshield" ? "swap-output" : "shield");
function icon(path) {
  const icon = document.createElementNS(SVG, "svg"),
    line = document.createElementNS(SVG, "path");
  icon.setAttribute("viewBox", "0 0 12 12");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");
  line.setAttribute("d", path);
  icon.append(line);
  return icon;
}
function kindTag(kind) {
  const { label, path } = KIND[kind],
    tag = el("span", undefined, "kind-tag");
  tag.dataset.kind = kind;
  tag.append(icon(path), label);
  return tag;
}
function matchTable(sets, tagged) {
  const table = el("table"),
    head = table.createTHead(),
    row = head.insertRow(),
    body = table.createTBody(),
    // A pool amount (nano-ETH for WETH, base units for USDT and USDC) before the
    // shield fee, to 6 decimals.
    sent = (stored) => {
      const scale = 10n ** BigInt(asset.decimals - asset.unitDecimals),
        round = 10n ** BigInt(Math.max(0, asset.decimals - 6)),
        gross = (BigInt(stored) * scale * 10000n) / 9975n;
      return eth(((gross + round / 2n) / round) * round);
    };
  head.className = "sr-only";
  for (const name of ["Matching shields sent", "Dates (UTC)"]) {
    const th = el("th", name);
    th.scope = "col";
    row.append(th);
  }
  // One line per shield in a set, so amounts and dates line up.
  for (const set of sets) {
    const row = body.insertRow(),
      amounts = row.insertCell(),
      dates = row.insertCell();
    set.deposits.forEach((d, i) => {
      const leg = el("span", undefined, "match-leg");
      if (i) leg.append(el("span", "+ ", "match-plus"));
      leg.append(sent(d.amount));
      if (tagged) leg.append(kindTag(kindOf(d)));
      amounts.append(leg);
      dates.append(el("span", date(d.time), "match-leg"));
    });
  }
  return table;
}
// `verdict` is the line that answers, and what belongs right under it; `parts`
// come after the evidence. The band sits by the score, or under the verdict when
// there is no score.
function show(band, verdict, parts) {
  $("band").textContent = band || "";
  $($("readout").hidden ? "result-top" : "score-row").append($("band"));
  $("verdict").replaceChildren(...verdict);
  // A question has no risk to name yet: its heading is for screen readers.
  $("result-heading").classList.toggle("sr-only", panel.dataset.status === "ask");
  $("result-heading").textContent = action() === "shield" ? "Shield risk" : "Unshield risk";
  $("result-copy").replaceChildren(...parts);
  panel.hidden = false;
  $("announcement").textContent = `${band ? band + ". " : ""}${verdict[0].textContent}`;
  if (quiet) return;
  $("result-heading").focus({ preventScroll: true });
  panel.scrollIntoView({ block: "start", behavior: reduced.matches ? "instant" : "smooth" });
}
window.addEventListener("resize", () => {
  if (!panel.hidden && !$("readout").hidden) draw(lastLit);
});
// Choosing an alternative updates the same result. A smaller unshield amount is
// not the rest of a deposit, so a "yes" there becomes "no"; other answers stay.
function choose(amount, leaves = false) {
  $("amount").value = formatWei(BigInt(amount), undefined, asset);
  taken = leaves ? $("amount").value : null;
  if (action() === "unshield" && value("restOfDeposit") === "yes")
    form.querySelector("input[name=restOfDeposit][value=no]").checked = true;
  answered();
  submit();
}
// A changed input makes the old result stale, and the check in flight too: its
// reply would show a result for inputs that are gone. A new request id makes the
// worker reply and the delayed render after the scan drop it.
function drop() {
  request++;
  stop();
  panel.hidden = true;
}
// One square per link question, lit once it is answered.
function answered() {
  $("answered").replaceChildren(...Object.entries(LINKS).map(([q, map]) => el("i", undefined, Object.hasOwn(map, value(q) ?? "") ? "on" : "")));
}
$("amount-clear").onclick = () => {
  $("amount").value = "";
  $("amount").dispatchEvent(new Event("input", { bubbles: true }));
  $("amount").focus();
};
// A changed input also clears its own error.
form.addEventListener("input", (e) => {
  // A link toggle also fires "change", which re-runs the check: leave it to that.
  if (Object.hasOwn(LINKS, e.target.name)) return;
  const error = $(e.target.id + "-error");
  if (error) {
    error.hidden = true;
    e.target.removeAttribute("aria-invalid");
  }
  if (e.target.id === "amount") taken = null;
  drop();
});
form.addEventListener("change", (e) => {
  if (e.target.name === "token") {
    taken = null;
    coverage();
  }
  if (e.target.name === "action") sync();
  if (Object.hasOwn(LINKS, e.target.name)) answered();
  // A toggle changed while a result shows (or a check runs): check again, so
  // the result never stays stale. drop() ends the check in flight first.
  const again = Object.hasOwn(LINKS, e.target.name) && !panel.hidden;
  drop();
  if (again) submit(undefined, { quiet: true });
});
// Opens the links panel in place (UI-5). The Links pip in the result (R1.7)
// calls this too.
export function openLinks() {
  const links = $("links");
  if (action() !== "unshield") return false;
  links.setAttribute("open", "");
  $("links-toggle").focus({ preventScroll: true });
  links.scrollIntoView({ block: "nearest", behavior: reduced.matches ? "instant" : "smooth" });
  return true;
}
form.addEventListener("submit", submit);
chips();
coverage();
sync();
answered();
load();
