Object.assign(WORDS.zh, {
  custom: "自定义模型", editCustom: "编辑自定义模型",
  relayMain: "屏幕理解与操作", relayVoice: "直接说话时使用", relayAuto: "自动适配",
  relayUrl: "中转地址（Base URL）", relayModel: "模型 ID", relayShare: "共用 GPT 的地址和密钥",
  relaySaved: "已保存，留空沿用", relayKey: "填写中转站密钥",
  relayTest: "测试连接", relayTesting: "测试中…", relaySave: "保存并使用",
  relayTip: "测试会发送一条简短请求并连接语音服务，可能产生费用。",
});
Object.assign(WORDS.en, {
  custom: "Custom model", editCustom: "Edit custom model",
  relayMain: "Screen understanding and control", relayVoice: "For hands-free speech", relayAuto: "Auto",
  relayUrl: "Relay base URL", relayModel: "Model ID", relayShare: "Use the GPT address and key",
  relaySaved: "Blank keeps key", relayKey: "Enter relay key",
  relayTest: "Test connection", relayTesting: "Testing…", relaySave: "Save and use",
  relayTip: "Testing sends a short prompt and opens a voice session. Charges may apply.",
});

let relayForm = null;
let relayRequest = 0;
BACK.custom = () => view.from;
PAGES.custom = () => {
  relayForm ??= makeRelayForm(state.relay);
  return relayForm.nodes;
};

function makeRelayForm(saved) {
  const inputs = {};
  const field = (id, title, placeholder, secret = false) => {
    const input = el("input", {
      id: "relay-" + id, type: secret ? "password" : "text", autocomplete: "off",
      placeholder, spellcheck: "false", maxlength: secret ? 4096 : 1024,
    });
    if (!secret) input.value = saved[id] || "";
    inputs[id] = input;
    return el("label", { class: "relay-label" }, title, el("span", { class: "field" }, input));
  };
  const key = (id, has) => field(id, "API Key", w(has ? "relaySaved" : "relayKey"), true);
  const section = (title, desc, path) => el("div", { class: "relay-section" },
    el("strong", {}, title), el("span", {}, w(desc)), el("span", { class: "relay-path" }, path));
  const pair = (...children) => el("div", { class: "relay-pair" }, children);
  const share = el("input", { id: "relay-share", type: "checkbox", checked: !saved.liveUrl });
  const extra = el("div", { class: "relay-extra", hidden: share.checked },
    field("liveUrl", w("relayUrl"), "voice.example.com/v1"), key("liveKey", saved.hasLiveKey));
  const body = el("div", { class: "relay-body" },
    section("GPT", "relayMain", "/responses"),
    field("url", w("relayUrl"), "api.example.com/v1"),
    pair(field("model", w("relayModel"), saved.model), key("key", saved.hasKey)),
    section("GPT Live", "relayVoice", w("relayAuto") + " · WebSocket / WebRTC"),
    pair(field("liveModel", w("relayModel"), saved.liveModel),
      el("label", { class: "relay-share" }, share, w("relayShare"))),
    extra);
  const result = el("div", { class: "relay-result", role: "status", "aria-live": "polite", "data-hint": w("relayTip") });
  const test = go(w("relayTest"), () => send(true), { class: "go plain", id: "relay-test" });
  const save = go(w("relaySave"), () => send(false), { id: "relay-save" });
  let pending = 0;
  const busy = (on) => {
    for (const input of [...Object.values(inputs), share, test, save]) input.disabled = on;
    test.textContent = w(on && pending ? "relayTesting" : "relayTest");
  };
  function send(testing) {
    if (save.disabled) return;
    const data = { separate: !share.checked };
    for (const [id, input] of Object.entries(inputs)) {
      if (!extra.hidden || !extra.contains(input)) data[id] = input.value.trim();
    }
    pending = testing ? ++relayRequest : 0;
    busy(true);
    result.replaceChildren();
    if (testing) tell("test_relay", { ...data, request: pending });
    else tell("relay", data);
  }
  function failed(why) {
    busy(false);
    result.replaceChildren(el("span", { class: "bad" }, why));
  }
  function tested(m) {
    if (!pending || m.request !== pending) return;
    pending = 0;
    if (m.why) return failed(m.why);
    busy(false);
    const line = (name, r) => el("div", { class: r.ok ? "relay-ok" : "bad" }, name + " · " + r.message);
    result.replaceChildren(line("GPT", m.main), line("GPT Live", m.live));
  }
  share.addEventListener("change", () => {
    extra.hidden = share.checked;
    if (!extra.hidden) extra.scrollIntoView({ block: "nearest" });
  });
  body.addEventListener("input", () => {
    result.replaceChildren();
    for (const [address, password, has] of [["url", "key", saved.hasKey], ["liveUrl", "liveKey", saved.hasLiveKey]]) {
      const same = inputs[address].value.trim() === saved[address];
      inputs[password].placeholder = w(has && same ? "relaySaved" : "relayKey");
    }
  });
  return {
    nodes: [el("h1", {}, w("custom")), body, result, pair(test, save)],
    failed, tested,
  };
}
