function callModelName(id) {
  return id === "gpt-live-1.1"
    ? "GPT-Live 1.1"
    : id === "gpt-realtime-2.1-mini"
      ? "GPT-Realtime 2.1 mini"
      : "GPT-Realtime 2.1";
}
// The menu has no saved permission. Reopening it, or changing the model,
// always starts with desktop access off.
function voicePage() {
  const profile = prefs.openaiVoice;
  if (!profile) return [tip(tr("Turn on Voice first."))];
  const options = {
    model: "gpt-live-1.1",
    speaker: "marin",
    control: false,
    minutes: 15,
  };
  const keyAvailable = profile.saved || profile.existing;
  const start = btn(
    "pri",
    tr("Start conversation"),
    (e) => {
      if (!e.isTrusted || start.disabled) return;
      start.disabled = true;
      closeSettings();
      beginVoice(false, undefined, { ...options });
    },
    { id: "start-call" },
  );
  const access = toggleAccess();
  function toggleAccess() {
    return toggles(
      tr("Share screen and allow actions"),
      tr(
        "Off for every new call. Confirm clicks, typing and sensitive shortcuts.",
      ),
      false,
      async (on) => {
        options.control = on;
        paint();
      },
      { id: "call-access" },
    );
  }
  const disclosure = tip("");
  disclosure.id = "call-scope";
  disclosure.setAttribute("role", "status");
  function paint() {
    access.hidden = options.model === "gpt-live-1.1";
    start.disabled = !keyAvailable;
    disclosure.textContent = options.control
      ? tr("Voice and screen images go to OpenAI. API charges apply.")
      : tr("Only voice goes to OpenAI. API charges apply.");
    disclosure.classList.toggle("warn", options.control);
    start.textContent = options.control
      ? tr("Start with screen access")
      : tr("Start conversation");
  }
  const models = choices(
    tr("Model"),
    [
      {
        value: "gpt-live-1.1",
        title: "GPT-Live 1.1",
        detail: tr(
          "Talk naturally, even over one another. Billed by the minute.",
        ),
      },
      {
        value: "gpt-realtime-2.1",
        title: "GPT-Realtime 2.1",
        detail: tr("Voice and optional desktop help. Billed by usage."),
      },
      {
        value: "gpt-realtime-2.1-mini",
        title: "GPT-Realtime 2.1 mini",
        detail: tr("Faster, lower-cost voice and desktop help."),
      },
    ],
    options.model,
    async (model) => {
      options.model = model;
      options.control = false;
      access.setAttribute("aria-checked", "false");
      paint();
    },
  );
  const speaker = segments(
    tr("Voice"),
    [
      ["marin", "Marin"],
      ["cedar", "Cedar"],
    ],
    options.speaker,
    async (value) => {
      options.speaker = value;
    },
  );
  const duration = segments(
    tr("Time limit"),
    ["5", "15", "30"].map((m) => [m, m + " min"]),
    String(options.minutes),
    async (value) => {
      options.minutes = Number(value);
    },
  );
  paint();
  return [
    models,
    access,
    row(tr("Voice"), prefs.secondaryLanguage ? languageSummary() : "", speaker),
    row(tr("Time limit"), "", duration),
    opens(
      tr("OpenAI API key"),
      profile.saved
        ? tr("Encrypted on this PC")
        : profile.existing
          ? tr("Use your OpenAI connection")
          : tr("Add a project key"),
      () => go("voiceKey"),
      { "data-page": "voiceKey" },
    ),
    disclosure,
    tip(tr("AI voice. Stops after 90 seconds of silence. Esc ends the call.")),
    two(
      keyAvailable
        ? start
        : btn("pri", tr("Add a project key"), () => go("voiceKey")),
    ),
  ];
}

// Trusted clicks and Enter in the isolated preload handle this key. The
// settings page can see only the saved/enabled flags from the main process.
function sonioxPage() {
  const profile = prefs.soniox;
  if (!profile) return [tip(tr("Turn on Voice first."))];
  const { saved, enabled, available } = profile;
  const items = [
    row("Soniox STT v6", languageSummary(), "EU", enabled ? "ok" : undefined),
    tip(
      tr(
        "Voice and held dictation stream audio to Soniox EU. API charges apply.",
      ),
    ),
    tip(tr("Tap to speak and run requests. Hold to edit before sending.")),
    !available &&
      tip(
        tr(
          "Use Voice with local speech and choose Automatic, Czech, English or both.",
        ),
        "warn",
      ),
  ];
  if (saved) {
    items.push(
      row(tr("EU project key"), tr("Encrypted on this PC"), draw("lock")),
      two(
        btn("sec", tr("Remove key"), undefined, { id: "soniox-remove" }),
        enabled
          ? btn("pri", tr("Use local speech"), undefined, {
              id: "soniox-disable",
            })
          : btn("pri", tr("Use Soniox EU"), undefined, {
              id: "soniox-enable",
              disabled: !available,
            }),
      ),
      tip(
        enabled
          ? prefs.autoListen
            ? tr(
                "On for the shortcut and microphone. OpenAI calls stay separate.",
              )
            : tr("On for the microphone button. OpenAI calls stay separate.")
          : tr("Saved. Turn on Soniox to use this key."),
      ),
    );
  } else {
    const field = h("input.find", {
      type: "password",
      id: "soniox-key",
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      maxlength: 512,
      placeholder: tr("EU project key"),
      "aria-label": tr("EU project key"),
      "aria-describedby": "soniox-storage",
    });
    const save = btn("pri", tr("Save on this PC"), undefined, {
      id: "soniox-save",
      disabled: true,
    });
    field.oninput = () => {
      save.disabled = !field.value.trim();
    };
    const storage = tip(
      tr("Windows encrypts the key. Saving it does not turn on streaming."),
    );
    storage.id = "soniox-storage";
    items.push(field, storage, two(save));
  }
  items.push(
    opens(
      "Soniox Console",
      "console.soniox.com",
      quietly(() => sky.invoke("openLink", "https://console.soniox.com/")),
    ),
  );
  return items;
}
function sonioxResult(ok) {
  if (page !== "soniox") return;
  if (ok) {
    go("soniox");
    return;
  }
  $("settings").querySelector(".problem")?.remove();
  const issue = h(
    "p.problem",
    { role: "alert" },
    tr("Check the EU project key and unlock the Windows key store."),
  );
  $("settings").append(issue);
  issue.scrollIntoView({ block: "nearest" });
  refresh();
}

function keyPage() {
  const profile = prefs.openaiVoice;
  if (!profile) return [tip(tr("Turn on Voice first."))];
  const field = h("input.find", {
    type: "password",
    id: "voice-key",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
    maxlength: 500,
    placeholder: "sk-proj-…",
    "aria-label": tr("OpenAI API key"),
  });
  const save = async (key) => {
    field.value = "";
    applyPrefs(await sky.invoke("voiceKey", key));
    if (page === "voiceKey") go("conversation");
  };
  const submit = btn(
    "pri",
    tr("Save on this PC"),
    quietly(() => save(field.value.trim())),
    { id: "save-voice-key", disabled: true },
  );
  field.oninput = () => {
    submit.disabled = !field.value.trim();
  };
  field.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing && !e.repeat) {
      e.preventDefault();
      submit.click();
    }
  };
  return [
    tip(
      tr(
        "Use a project key from OpenAI. API usage is billed separately from ChatGPT.",
      ),
    ),
    field,
    tip(
      tr(
        "Windows encrypts the key for this account. It is used only for OpenAI voice calls.",
      ),
    ),
    two(
      profile.saved &&
        btn(
          "sec",
          tr("Remove voice key"),
          quietly(() => save(null)),
          { id: "remove-voice-key" },
        ),
      submit,
    ),
    opens(
      tr("OpenAI API keys"),
      "platform.openai.com",
      quietly(() =>
        sky.invoke("openLink", "https://platform.openai.com/api-keys"),
      ),
    ),
  ];
}
