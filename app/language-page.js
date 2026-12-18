// Two slots, one atomic settings update. A language code is only ever
// selected from the catalogue supplied by the main process.
function languageSummary() {
  const title = languageName(prefs.language);
  return prefs.secondaryLanguage
    ? title + " + " + languageName(prefs.secondaryLanguage)
    : title;
}

function languagePage() {
  let slot = 0;
  let saving = false;
  const get = () => [prefs.language, prefs.secondaryLanguage];
  const labels = [tr("First language"), tr("Second language")];
  const slots = labels.map((label, index) =>
    h(
      "button.language-slot",
      {
        id: index ? "language-second" : "language-first",
        onclick: () => selectSlot(index),
        "aria-controls": "language-options",
      },
      h("small", null, label),
      h("bdi"),
    ),
  );
  const swap = round(
    "",
    tr("Swap languages"),
    "swap",
    () => {
      if (prefs.secondaryLanguage) save(get().reverse()).catch(() => {});
    },
    { id: "language-swap" },
  );
  const hint = h("p.tip", { role: "status", id: "language-hint" });
  const find = h("input.find", {
    type: "search",
    "aria-label": tr("Search languages"),
    "aria-controls": "language-options",
    autocomplete: "off",
    spellcheck: "false",
  });
  const list = h("div", { id: "language-options" });
  const root = h(
    ".language-page",
    null,
    h(".language-slots", null, slots[0], swap, slots[1]),
    hint,
    find,
    list,
  );
  // Match "cestina", "Czech" and "cs" without changing any saved text.
  const key = (s) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "");
  const entries = prefs.languages.map(({ id, native, label, whisper }) => ({
    value: id,
    title: native || label,
    detail:
      !whisper && prefs.hears === "here"
        ? tr("Typing only")
        : native && native !== label
          ? label
          : "",
    keywords: key([id, native, label].join(" ")),
  }));
  function render() {
    const [first, second] = get();
    if (first === "auto") slot = 0;
    for (const [i, node] of slots.entries()) {
      const id = i ? second : first;
      node.disabled = i === 1 && first === "auto";
      node.setAttribute("aria-pressed", String(i === slot));
      const title = node.querySelector("bdi");
      title.lang = id && id !== "auto" ? id : "";
      title.textContent = id ? languageName(id) : tr("Add language");
    }
    swap.disabled = !second;
    const limited =
      prefs.hears === "here" &&
      prefs.languages.some(
        (l) => !l.whisper && (l.id === first || l.id === second),
      );
    hint.classList.toggle("warn", limited);
    hint.textContent = limited
      ? tr("Typing only. Local speech is unavailable for this selection.")
      : second
        ? tr("Replies follow your question. If unclear, use {language}.", {
            language: prefs.languages.find((l) => l.id === first).label,
          })
        : first === "auto"
          ? tr("Choose a first language to add a second one.")
          : tr("Choose a second language to switch as you speak.");
    renderList();
  }
  function selectSlot(i) {
    if (saving || (i && prefs.language === "auto")) return;
    slot = i;
    find.value = "";
    render();
    $("settings").scrollTop = 0;
    find.focus({ preventScroll: true });
  }
  const save = attempt(async (value) => {
    const focus = document.activeElement;
    if (saving) throw Error("That setting couldn’t be changed.");
    saving = true;
    root.setAttribute("aria-busy", "true");
    try {
      await set("language", value);
      if (!root.isConnected) return;
      find.value = "";
      render();
      $("settings").scrollTop = 0;
      (focus === swap && !swap.disabled ? swap : slots[slot]).focus({
        preventScroll: true,
      });
    } finally {
      saving = false;
      root.removeAttribute("aria-busy");
    }
  });
  function renderList() {
    const query = key(find.value.trim());
    const [first, second] = get();
    const current = slot ? second : first;
    const other = slot ? first : second;
    find.placeholder = tr("Search {count} languages", {
      count: entries.length - (other ? 1 : 0),
    });
    const shown = entries.filter(
      (entry) =>
        entry.value !== other &&
        (query
          ? entry.keywords.includes(query)
          : entry.title !== entry.value || entry.value === current),
    );
    const rank = (entry) =>
      query
        ? entry.value.toLowerCase() === query
          ? -1
          : 0
        : entry.value === current
          ? -1
          : 0;
    shown.sort((a, b) => rank(a) - rank(b));
    if (!query) {
      if (!slot)
        shown.unshift({
          value: "auto",
          title: tr("Automatic"),
          detail: tr("Switches as you do"),
        });
      else if (second)
        shown.unshift({ value: "none", title: tr("Remove second language") });
    }
    const suggestions =
      !query &&
      !second &&
      prefs.fluidAvailable &&
      h(
        "button.language-preset",
        {
          id: "language-pair-cs-en",
          onclick: () =>
            save(first === "en" ? ["en", "cs"] : ["cs", "en"]).catch(() => {}),
        },
        draw("mic"),
        first === "en" ? "English + čeština" : "Čeština + English",
      );
    const options = shown.length
      ? choices(labels[slot], shown, current, (code) => {
          if (code === "auto") return save("auto");
          if (code === "none") return save(first);
          return save(slot ? [first, code] : second ? [code, second] : code);
        })
      : tip(tr("No language with that name."));
    list.scrollTop = 0;
    list.replaceChildren(...(suggestions ? [suggestions, options] : [options]));
  }
  find.oninput = renderList;
  find.onkeydown = (event) => {
    if (
      event.isComposing ||
      (event.key !== "ArrowDown" && event.key !== "Enter")
    )
      return;
    const first = list.querySelector('[role="radio"]');
    if (!first) return;
    if (event.key === "Enter" && !find.value.trim()) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter") first.click();
    else first.focus();
  };
  render();
  return root;
}
