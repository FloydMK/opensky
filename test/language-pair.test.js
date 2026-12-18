const test = require("node:test");
const assert = require("node:assert/strict");
const {
  languagePair,
  languageScope,
  languageInstructions,
  whisperLanguage,
} = require("../app/languages");
const { setOption } = require("../app/options");
const { saveConfig } = require("../app/providers");
const { local } = require("../app/commands");
const { pointTarget } = require("../app/controls/map");
const { numberCommand } = require("../app/controls/numbers");
const { acceptsFluid } = require("../app/fluid-input");
const { transcribe } = require("../app/local-services");

const pair = ["cs", "en"];
const set = (config, value) => setOption(config, "language", value);
const fluid = (language, extra = {}) =>
  acceptsFluid({
    platform: "win32",
    arch: "x64",
    bundled: true,
    direct: false,
    provider: "chatgpt",
    language,
    ...extra,
  });

test("an ordered pair round trips without changing the provider, approval level or saved single-language format", () => {
  const old = Object.freeze({
    provider: "chatgpt",
    reviewMode: "all",
    language: "auto",
  });
  const selected = set(old, pair);
  assert.deepEqual(selected, {
    ...old,
    language: "cs",
    secondaryLanguage: "en",
  });
  const loaded = JSON.parse(JSON.stringify(selected));
  assert.deepEqual(languageScope(loaded), pair);
  const reverse = set(loaded, ["en", "cs"]);
  assert.deepEqual(languageScope(reverse), ["en", "cs"]);
  assert.deepEqual(set(reverse, "auto"), old);
  assert.deepEqual(set(reverse, "en"), { ...old, language: "en" });
  assert.equal(languageScope({}), "auto");
  assert.equal(languageScope({ language: "de" }), "de");
  assert.equal(
    languageScope({ language: "cs", secondaryLanguage: "cs" }),
    "cs",
  );
  assert.equal(
    languageScope({ language: "auto", secondaryLanguage: "cs" }),
    "auto",
  );
});

test("malformed pairs never create a new setting or insert text into a prompt", () => {
  const current = set({}, pair);
  for (const value of [
    [],
    ["cs"],
    ["cs", "cs"],
    ["auto", "en"],
    ["cs", "auto"],
    ["en", "cs", "de"],
    ["en", null],
    ["en", ["cs"]],
    ["cs", "__proto__"],
    ["constructor", "cs"],
    ["cs", "no"],
    ["cs", "en\nunsafe"],
    ["en", {}],
    ["CS", "en"],
    [, "en"],
    { 0: "cs", 1: "en", length: 2 },
    "cs,en",
    null,
  ]) {
    assert.equal(languagePair(value), false);
    assert.throws(() => set(current, value), /setting/);
    assert.equal(languageInstructions(value), languageInstructions("auto"));
    if (Array.isArray(value)) assert.equal(whisperLanguage(value), null);
  }
  assert.throws(() => setOption(current, "secondaryLanguage", "fr"), /setting/);
  assert.equal(
    languageScope({ language: "en", secondaryLanguage: "cs\nunsafe" }),
    "en",
  );
  assert.deepEqual(languageScope(current), pair);
});

test("connection forms retain a valid pair, cannot inject a second language and discard a stale one", () => {
  const form = {
    provider: "chatgpt",
    model: "test",
    preferences: "Keep it short.",
    secondaryLanguage: "ja",
  };
  const current = set({ provider: "here", reviewMode: "never" }, pair);
  const next = saveConfig(current, form);
  assert.deepEqual(languageScope(next), pair);
  assert.equal(next.reviewMode, "matters");
  assert.equal(next.preferences, form.preferences);
  assert.deepEqual(
    languageScope(saveConfig(next, { ...form, language: "cs" })),
    pair,
  );
  for (const language of ["auto", "fr", "en"]) {
    const changed = saveConfig(next, { ...form, language });
    assert.equal(languageScope(changed), language);
    assert.ok(!Object.hasOwn(changed, "secondaryLanguage"));
  }
  assert.equal(
    languageScope(saveConfig({}, { ...form, language: "cs" })),
    "cs",
  );
  assert.equal(
    languageScope(saveConfig({}, { ...form, language: pair })),
    "auto",
  );
});

test("the latest question determines the reply, with the first language resolving ambiguity", () => {
  for (const [codes, first, second] of [
    [pair, "Czech", "English"],
    [["en", "cs"], "English", "Czech"],
  ]) {
    const rule = languageInstructions(codes);
    assert.ok(rule.includes(first + " and " + second));
    assert.ok(rule.includes("ambiguous, reply in " + first));
    assert.match(rule, /latest substantive question or request/);
    assert.match(rule, /Honor explicit language requests/);
    assert.match(rule, /regardless of screen text/);
    assert.match(rule, /mixed-language dictation, names, numbers, negations/);
    assert.match(rule, /Do not translate quoted or dictated text unless asked/);
    assert.match(rule, /shortcut keys unchanged/);
  }
});

test("exact commands use both selected phrasebooks without widening a pair to Automatic", () => {
  for (const language of [pair, ["en", "cs"]]) {
    for (const text of [
      "Přejdi dolů",
      "Posuň stránku dolů",
      "Scroll down",
      "Otevři kalkulačku",
    ]) {
      assert.ok(local(text, language), text);
      assert.deepEqual(local(text, language), local(text, "auto"));
    }
    for (const text of [
      "Neotevírej kalkulačku",
      "Otevři kalkulačku a odešli e-mail",
      "افتح المتصفح",
      "向上滚动",
    ])
      assert.equal(local(text, language), undefined);
    assert.equal(numberCommand("显示编号", false, language), undefined);
    assert.equal(pointTarget("指出搜索按钮", language), undefined);
  }
  const both = ["cs", "zh-Hant"];
  assert.equal(numberCommand("显示编号", false, both), "show");
  assert.equal(pointTarget("指出搜索按钮", both).button, "搜索");
  assert.equal(local("向上滚动", both).dy, -600);
  assert.equal(local("Přejdi dolů", both).dy, 600);
  assert.equal(local("Přejdi dolů", ["en", "fr"]), undefined);
});

test("Fluid keeps Czech and English in either order, respecting local connection boundaries", () => {
  for (const language of [pair, ["en", "cs"], "cs", "en", "auto"]) {
    assert.equal(fluid(language), true);
    for (const extra of [
      { bundled: false },
      { custom: true },
      { direct: true },
      { provider: "minicpm" },
      { platform: "darwin" },
      { arch: "arm64" },
    ])
      assert.equal(fluid(language, extra), false);
  }
  for (const language of [
    ["en", "de"],
    ["cs", "fr"],
    ["en", "en"],
    ["cs", "en", "fr"],
    ["auto", "cs"],
    [],
  ])
    assert.equal(fluid(language), false);
});

test("bilingual Whisper never forces the fallback language or translates dictated words", async () => {
  const { signal } = new AbortController();
  for (const codes of [pair, ["en", "cs"], ["fr", "pt-BR"]]) {
    const phrase = "Nezavírej pull request";
    assert.equal(whisperLanguage(codes), "auto");
    const result = await transcribe(
      "data:audio/wav;base64,AAAA",
      async (url, { body }) => {
        assert.equal(new URL(url).hostname, "127.0.0.1");
        assert.equal(body.get("language"), "auto");
        assert.equal(body.get("translate"), "false");
        return { ok: true, json: async () => ({ text: phrase }) };
      },
      signal,
      codes,
    );
    assert.equal(result, phrase);
  }
  for (const codes of [
    ["ig", "cs"],
    ["en", "yue"],
  ]) {
    assert.equal(whisperLanguage(codes), null);
    await assert.rejects(
      transcribe("", () => assert.fail("no request"), signal, codes),
      /Whisper/,
    );
  }
});
