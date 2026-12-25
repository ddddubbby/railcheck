// Copy controls for the docs page. The page reads fully without this script.
const copy = async (text, button) => {
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Copy failed";
  }
  setTimeout(() => (button.textContent = label), 1500);
};
const icon = (path) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`,
  COPY = icon("M6 6h7.5v7.5H6zM10 6V2.5H2.5V10H6"),
  DONE = icon("M3 8.5 6.5 12 13 4.5"),
  FAILED = icon("M4 4l8 8M12 4l-8 8");
const copyCode = async (text, button) => {
  let ok = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    ok = false;
  }
  button.innerHTML = ok ? DONE : FAILED;
  button.setAttribute("aria-label", ok ? "Copied" : "Copy failed");
  setTimeout(() => {
    button.innerHTML = COPY;
    button.setAttribute("aria-label", "Copy code");
  }, 1500);
};
if (navigator.clipboard) {
  for (const pre of document.querySelectorAll(".reading pre")) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy-code";
    button.innerHTML = COPY;
    button.setAttribute("aria-label", "Copy code");
    button.addEventListener("click", () => copyCode(pre.querySelector("code").textContent, button));
    pre.append(button);
  }
  const page = document.querySelector(".copy-page");
  if (page) {
    page.hidden = false;
    page.addEventListener("click", async () => {
      const text = fetch(page.dataset.src).then((r) => {
        if (!r.ok) throw Error();
        return r.text();
      });
      // Give the clipboard the pending text, so the click permission is kept (Safari).
      if (window.ClipboardItem) {
        const label = page.textContent;
        try {
          await navigator.clipboard.write([
            new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) }),
          ]);
          page.textContent = "Copied";
        } catch {
          page.textContent = "Copy failed";
        }
        setTimeout(() => (page.textContent = label), 1500);
      } else copy(await text, page);
    });
  }
}
