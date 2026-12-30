//! The two relay routes belong to this account, never to OpenAI's global settings.
use super::*;
use crate::config::{Live, Relay, at};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

const PREFIX: &str = "MOMO_RELAY_";
const SAVE_FAILED: (&str, &str) = ("保存失败，请检查配置目录的写入权限", "Could not write the settings or encrypted keys");

fn managed(name: &str) -> bool {
    name.strip_prefix(PREFIX).is_some_and(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn has(cfg: &Config, slot: &str) -> bool {
    managed(slot) && cfg.key(slot).is_ok()
}

pub(super) fn available(cfg: &Config) -> bool {
    cfg.named(RELAY).is_ok_and(|p| has(cfg, &p.key_env)
        && (cfg.momo_relay.live_url.is_empty() || has(cfg, &cfg.momo_relay.live_key_env)))
}

pub(super) fn preferred(cfg: &Config) -> bool {
    cfg.provider.name == RELAY || (cfg.provider.api == Api::DeepSeek && cfg.momo_relay.preferred && available(cfg))
}

pub(super) fn select() -> Lines {
    vec![("model".into(), "provider", text(RELAY)), (RELAY.into(), "preferred", "true".into())]
}

pub(super) fn state(cfg: &Config) -> Value {
    let p = cfg.named(RELAY).ok();
    let r = &cfg.momo_relay;
    json!({
        "url": p.as_ref().map_or("", |p| p.url.as_str()),
        "model": p.as_ref().map_or_else(|| Provider::default().model, |p| p.model.clone()),
        "hasKey": p.is_some_and(|p| has(cfg, &p.key_env)),
        "liveUrl": r.live_url, "liveModel": r.live_model, "hasLiveKey": has(cfg, &r.live_key_env),
    })
}

fn settings(p: &Provider, r: &Relay) -> Lines {
    let section = format!("provider.{RELAY}");
    vec![
        (section.clone(), "api", text(OPENAI)),
        (section.clone(), "auth", text("api_key")),
        (section.clone(), "url", text(&p.url)),
        (section.clone(), "model", text(&p.model)),
        (section.clone(), "key_env", text(&p.key_env)),
        (section.clone(), "tier", text(&p.tier)),
        (section.clone(), "transcribe", text(OPENAI)),
        (section, "live", text(&p.live)),
        (RELAY.into(), "preferred", r.preferred.to_string()),
        (RELAY.into(), "live_url", text(&r.live_url)),
        (RELAY.into(), "live_model", text(&r.live_model)),
        (RELAY.into(), "live_key_env", text(&r.live_key_env)),
    ]
}

pub(super) fn restore(cfg: &Config) -> Lines {
    let Ok(mut p) = cfg.named(RELAY) else { return vec![] };
    p.live.clear();
    p.tier = STANDARD.into();
    let mut lines = settings(&p, &cfg.momo_relay);
    if cfg.provider.name == RELAY {
        lines.push(("model".into(), "provider", text(RELAY)));
    }
    lines
}

fn base(input: &str, live: bool) -> Option<String> {
    let mut s = input.trim().to_owned();
    if s.is_empty() || s.starts_with("sk-") || s.contains(['?', '#', '\\', '@']) || s.chars().any(char::is_whitespace) {
        return None;
    }
    if !s.contains("://") {
        s = format!("https://{s}");
    }
    if live && (s.starts_with("wss://") || s.starts_with("ws://")) {
        s = s.replacen("ws", "http", 1);
    }
    let url = reqwest::Url::parse(&s).ok()?;
    if !matches!(url.scheme(), "https" | "http") || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let value = url.as_str().trim_end_matches('/');
    let base = if live {
        value.strip_suffix("/live/sessions").or_else(|| value.strip_suffix("/live"))
    } else {
        value.strip_suffix("/responses")
    };
    Some(base.unwrap_or(value).trim_end_matches('/').to_owned())
}

struct Target {
    url: String,
    key: Key,
    slot: String,
    replacement: Option<String>,
}

impl Target {
    fn read(cfg: &Config, raw: &str, input: &str, old_url: &str, old_slot: &str, live: bool) -> Result<Self, String> {
        let label = if live { "GPT Live" } else { "GPT" };
        let url = base(raw, live).ok_or_else(|| format!("{label} · {}", t("请填写有效的中转地址", "Enter a valid base URL")))?;
        let missing = || format!("{label} · {}", t("请为此地址填写 API Key", "Enter an API key for this address"));
        if input.is_empty() {
            if !managed(old_slot) || old_url != url {
                return Err(missing());
            }
            let key = cfg.key(old_slot).map_err(|_| missing())?;
            return Ok(Self { url, key, slot: old_slot.into(), replacement: None });
        }
        let key = Key::from(label, input).map_err(|_| format!("{label} · {}", t(BAD_KEY.0, BAD_KEY.1)))?;
        let slot = format!("{PREFIX}{:032X}", u128::from_le_bytes(crate::wincrypt::random()));
        Ok(Self { url, key, slot, replacement: Some(input.into()) })
    }
}

struct Draft {
    main: Target,
    separate: Option<Target>,
    model: String,
    live_model: String,
}

impl Draft {
    fn read(cfg: &Config, m: &Value) -> Result<Self, String> {
        let field = |id: &str| m[id].as_str().unwrap_or("").trim();
        let (model, live_model) = (field("model"), field("liveModel"));
        let valid = |s: &str| !s.is_empty() && !s.starts_with("sk-") && !s.chars().any(|c| c.is_control() || c.is_whitespace());
        if !valid(model) || !valid(live_model) || live_model.eq_ignore_ascii_case(DEEPSEEK) {
            return Err(t("请填写 GPT 和 GPT Live 的模型 ID", "Enter both model IDs").into());
        }
        let p = cfg.named(RELAY).unwrap_or_default();
        let r = &cfg.momo_relay;
        let main = Target::read(cfg, field("url"), field("key"), &p.url, &p.key_env, false)?;
        let separate = if m["separate"] == true {
            Some(Target::read(cfg, field("liveUrl"), field("liveKey"), &r.live_url, &r.live_key_env, true)?)
        } else {
            None
        };
        Ok(Self { main, separate, model: model.into(), live_model: live_model.into() })
    }

    fn lines(&self, cfg: &Config) -> Lines {
        let mut p = cfg.named(RELAY).unwrap_or_else(|_| Provider { tier: STANDARD.into(), ..Provider::default() });
        p.url = self.main.url.clone();
        p.model = self.model.clone();
        p.key_env = self.main.slot.clone();
        if !p.live.is_empty() {
            p.live = self.live_model.clone();
        }
        let mut r = Relay { preferred: true, live_model: self.live_model.clone(), ..Relay::default() };
        if let Some(other) = &self.separate {
            r.live_url = other.url.clone();
            r.live_key_env = other.slot.clone();
        }
        let mut lines = settings(&p, &r);
        lines.push(("model".into(), "provider", text(RELAY)));
        lines
    }
}

fn slots(cfg: &Config) -> Vec<String> {
    let mut keys = vec![cfg.momo_relay.live_key_env.clone()];
    if let Ok(p) = cfg.named(RELAY) {
        keys.push(p.key_env);
    }
    keys.retain(|name| managed(name));
    keys
}

impl Accounts {
    pub async fn test_relay(&self, m: &Value) -> Value {
        let request = &m["request"];
        let draft = match Draft::read(&self.config(), m) {
            Ok(draft) => draft,
            Err(why) => return json!({"say": "relay_test", "request": request, "why": why}),
        };
        let speech = draft.separate.as_ref().unwrap_or(&draft.main);
        let (main, live) = tokio::join!(
            report(test_main(&draft.main, &draft.model), 15),
            report(test_live(speech, &draft.live_model), 30),
        );
        json!({"say": "relay_test", "request": request, "main": main, "live": live})
    }

    pub fn save_relay(&self, m: &Value) -> Result<(), String> {
        let cfg = self.config();
        let draft = Draft::read(&cfg, m)?;
        let failed = || t(SAVE_FAILED.0, SAVE_FAILED.1).to_string();
        let safe = Safe::usual().ok_or_else(failed)?;
        // Stage replacements under fresh names. Until the settings file is replaced,
        // the running account still points at the previous address and key together.
        let targets = std::iter::once(&draft.main).chain(draft.separate.as_ref());
        let save = || -> Result<()> {
            for target in targets.clone() {
                if let Some(value) = &target.replacement {
                    safe.put(&target.slot, value)?;
                }
            }
            self.write(draft.lines(&cfg))
        };
        if save().is_err() {
            for target in targets.filter(|v| v.replacement.is_some()) {
                let _ = safe.cut(&target.slot, &cfg.env_file);
            }
            return Err(failed());
        }
        for old in slots(&cfg) {
            if !targets.clone().any(|target| target.slot == old) {
                let _ = safe.cut(&old, &cfg.env_file);
            }
        }
        Ok(())
    }

    pub fn cut_relay(&self) -> Result<()> {
        let cfg = self.config();
        let safe = Safe::usual().context(NO_HOME)?;
        let mut lines = vec![(RELAY.into(), "preferred", "false".into())];
        if cfg.provider.name == RELAY {
            let has = Has::of(&cfg);
            let other = [needs(&cfg.named(OPENAI).unwrap_or_default()), Who::Api, Who::Plan, Who::DeepSeek]
                .into_iter().find(|who| has.has(*who)).unwrap_or(Who::Api);
            lines.extend(self.switch(other));
        }
        self.write(lines)?;
        for name in slots(&cfg) {
            safe.cut(&name, &cfg.env_file)?;
        }
        Ok(())
    }
}

// Report protocol milestones and HTTP status only. A relay may echo request
// headers or prompt text in its error body.
type Probe = Result<String, String>;

async fn report(probe: impl Future<Output = Probe>, seconds: u64) -> Value {
    match tokio::time::timeout(Duration::from_secs(seconds), probe).await {
        Ok(Ok(message)) => json!({"ok": true, "message": message}),
        Ok(Err(why)) => json!({"ok": false, "message": why}),
        Err(_) => json!({"ok": false, "message": t(format!("连接超时（{seconds} 秒）"), format!("Timed out after {seconds} seconds"))}),
    }
}

fn status(code: u16) -> String {
    let label = match code {
        401 | 403 => t("请检查密钥和模型权限", "Check the key and model access"),
        404 | 405 => t("请检查接口路径和模型 ID", "Check the endpoint and model ID"),
        429 => t("请检查配额或稍后重试", "Check quota or retry later"),
        _ => t("中转站拒绝了请求", "The relay rejected the request"),
    };
    format!("HTTP {code} · {label}")
}

async fn test_main(target: &Target, model: &str) -> Probe {
    let http = client().map_err(|_| t(NO_LINE.0, NO_LINE.1))?;
    let response = http.post(at(&target.url, "responses"))
        .header("authorization", target.key.bearer())
        .json(&json!({"model": model, "stream": true, "store": false, "input": "Reply with OK."}))
        .send().await.map_err(|_| t("无法连接 /responses", "Could not reach /responses"))?;
    if !response.status().is_success() {
        return Err(status(response.status().as_u16()));
    }
    let mut pieces = crate::vision::Pieces::Http { buf: vec![], stream: Box::pin(response.bytes_stream()) };
    while let Ok(Some(event)) = pieces.next().await {
        match event["type"].as_str() {
            Some("response.completed") => return Ok(t("已收到完整流式响应", "Response stream completed").into()),
            Some("response.failed" | "response.incomplete" | "error") =>
                return Err(t("请求失败，请检查模型 ID 和权限", "Request failed. Check model ID and access").into()),
            _ => {}
        }
    }
    Err(t("未收到有效的 Responses 流", "Invalid Responses stream").into())
}

fn voice_error(error: anyhow::Error) -> String {
    if let Some(WsError::Http(response)) = error.downcast_ref::<WsError>() {
        return format!("WebSocket · {}", status(response.status().as_u16()));
    }
    if let Some(code) = error.downcast_ref::<reqwest::Error>().and_then(reqwest::Error::status) {
        return format!("WebRTC · {}", status(code.as_u16()));
    }
    if error.downcast_ref::<WsError>().is_some() {
        return t("WebSocket 握手失败", "WebSocket handshake failed").into();
    }
    if error.downcast_ref::<tokio::time::error::Elapsed>().is_some() {
        return t("语音握手或媒体通道连接超时", "Voice handshake or media channel timed out").into();
    }
    t("WebRTC 会话未就绪，请检查模型和媒体通道", "WebRTC session unavailable. Check model and media connection").into()
}

async fn test_live(target: &Target, model: &str) -> Probe {
    use crate::listener::Wire;
    let live = Live { model: model.into(), url: target.url.clone(), relay: true, ..Live::default() };
    let http = crate::vision::client().map_err(|_| t(NO_LINE.0, NO_LINE.1))?;
    let wire = Wire::audio(&http, &target.key, &live, &crate::prompts::Prompts::default()).await.map_err(voice_error)?;
    let started = t("已建立语音会话", "Voice session started");
    let mut ws = match wire {
        Wire::Line(mut line) => {
            let _ = line.send(json!({"type": "session.close"})).await;
            let _ = tokio::time::timeout(Duration::from_secs(1), line.next()).await;
            return Ok(format!("WebRTC {} · HTTP {} · {started}", line.path, line.status));
        }
        Wire::Socket(ws) => ws,
    };
    while let Some(Ok(message)) = ws.next().await {
        let Message::Text(data) = message else { continue };
        let Ok(event) = serde_json::from_str::<Value>(&data) else { break };
        match event["type"].as_str() {
            Some("session.started") => {
                let _ = ws.send(Message::text(json!({"type": "session.close"}).to_string())).await;
                let _ = ws.close().await;
                return Ok(format!("WebSocket · {started}"));
            }
            Some("error" | "session.failed") =>
                return Err(t("语音会话被拒绝，请检查模型和权限", "Session rejected. Check the model and access").into()),
            _ => {}
        }
    }
    Err(t("未收到 session.started", "Missing session.started").into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chatgpt::tests::server;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    #[test]
    fn relay_routes_survive_reopening_switches_and_key_rotation() {
        let dir = std::env::temp_dir().join(format!("sayhand-relay-{:032x}", u128::from_le_bytes(crate::wincrypt::random())));
        let accounts = Accounts(Home(dir.clone()));
        accounts.0.prepare().unwrap();
        let mut form = json!({
            "model": "custom-vision", "url": "https://main.invalid/v1/responses", "key": "fixture-main",
            "liveModel": "custom-live", "liveUrl": "wss://voice.invalid/v2/live/sessions/", "liveKey": "fixture-voice", "separate": true
        });
        accounts.save_relay(&form).unwrap();
        accounts.0.prepare().unwrap();
        let saved = accounts.config();
        let public = accounts.state(&[]);
        assert_eq!(public["gpt"], "custom");
        assert_eq!(public["acc"]["custom"], true);
        assert!(accounts.ready() && saved.whole());
        assert!(!public.to_string().contains("fixture-"));
        assert!(!read_text(&accounts.0.settings()).unwrap().contains("fixture-"));
        assert_eq!(saved.provider.url, "https://main.invalid/v1");
        assert_eq!(saved.provider.model, "custom-vision");
        assert_ne!(saved.provider.key_env, saved.momo_relay.live_key_env);
        assert_eq!(saved.transcriber().unwrap().key_env, saved.provider.key_env);
        accounts.set("mode", "open").unwrap();
        let live = accounts.config().duplex().unwrap();
        assert!(live.relay);
        assert_eq!(live.url, "https://voice.invalid/v2");
        assert_eq!(live.model, "custom-live");
        assert_eq!(live.key_env, saved.momo_relay.live_key_env);
        accounts.set("mode", "key").unwrap();
        accounts.set("mode", "open").unwrap();
        accounts.set("use", "deepseek").unwrap();
        accounts.set("use", "gpt").unwrap();
        assert_eq!(accounts.config().duplex().unwrap().model, "custom-live");
        accounts.set("gpt", "api").unwrap();
        assert_eq!(accounts.config().provider.name, OPENAI);
        assert_ne!(accounts.config().provider.key_env, saved.provider.key_env);
        accounts.set("gpt", "custom").unwrap();
        form["key"] = "".into();
        form["liveKey"] = "".into();
        form["liveUrl"] = "https://other.invalid/v1".into();
        assert!(accounts.save_relay(&form).is_err());
        form["separate"] = false.into();
        form["url"] = "https://other.invalid/v1".into();
        assert!(accounts.save_relay(&form).is_err());
        assert_eq!(accounts.config().provider.key_env, saved.provider.key_env);
        form["key"] = "fixture-rotated".into();
        accounts.save_relay(&form).unwrap();
        let current = accounts.config();
        let live = current.duplex().unwrap();
        assert_eq!((&live.url, &live.key_env), (&current.provider.url, &current.provider.key_env));
        assert!(slots(&saved).iter().all(|slot| !has(&saved, slot)));
        accounts.reset().unwrap();
        assert!(accounts.ready() && accounts.config().whole());
        accounts.cut_relay().unwrap();
        assert!(!available(&accounts.config()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn live_one_falls_back_to_an_audio_only_session_and_delegates_once() {
        use crate::listener::{ListenEv, Listener};
        use crate::live_rtc::tests::{Got, peer};
        use tokio::sync::{mpsc, oneshot};

        let (url, mut got, say) = peer(true, false).await;
        let dir = std::env::temp_dir().join(format!("sayhand-live-{}", std::process::id()));
        let log = crate::log::Log::open(&dir, false).unwrap();
        let ledger = crate::ledger::Ledger::open(&dir.join("costs.jsonl"), Default::default(), Default::default()).unwrap();
        let model = Live { model: "gpt-live-1".into(), url: base(&url, true).unwrap(), relay: true, ..Live::default() };
        let listener = Listener {
            key: Key::fake("fixture"), model, ledger, log, screen: None,
            http: client().unwrap(), prompts: Default::default(), line_url: url,
        };
        let (_mic, audio) = mpsc::unbounded_channel();
        let (_notes, notes) = mpsc::unbounded_channel();
        let (stop, stopped) = oneshot::channel();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let run = tokio::spawn(listener.run(audio, notes, stopped, move |event| drop(tx.send(event))));
        let wait = Duration::from_secs(12);
        assert!(matches!(tokio::time::timeout(wait, rx.recv()).await.unwrap(), Some(ListenEv::Up { sees: false, .. })));
        let Got::Session(session) = got.recv().await.unwrap() else { panic!("expected a session") };
        assert_eq!(session["model"], "gpt-live-1");
        assert_eq!(session["delegation"], json!({"type":"client"}));
        assert!(session.get("triggers").is_none() && session.get("audio").is_none());
        for event in [
            json!({"type":"input_transcript.added","item":{"text":"打开计算器"},"end_ms":1200}),
            json!({"type":"turn.delta","delta":"打开计算器"}),
            json!({"type":"delegation.created","item":{"type":"delegation","id":"one"}}),
            json!({"type":"turn.done","turn":{"transcript":"打开计算器"}}),
        ] {
            say.send(event).unwrap();
        }
        assert!(matches!(tokio::time::timeout(wait, rx.recv()).await.unwrap(),
            Some(ListenEv::Heard { text, end_ms: 1200 }) if text == "打开计算器"));
        assert!(matches!(tokio::time::timeout(wait, rx.recv()).await.unwrap(), Some(ListenEv::Handed { .. })));
        stop.send(()).unwrap();
        tokio::time::timeout(wait, run).await.unwrap().unwrap();
        assert!(matches!(rx.recv().await, Some(ListenEv::Down { error: None })));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_button_can_use_the_short_live_route() {
        use crate::live_rtc::tests::{Got, peer};
        let (url, mut got, _say) = peer(true, true).await;
        let short = url.strip_suffix("/sessions").unwrap();
        let target = Target {
            url: base(short, true).unwrap(), key: Key::fake("fixture"), slot: String::new(), replacement: None,
        };
        let message = test_live(&target, "gpt-live-1").await.unwrap();
        assert!(message.contains("WebRTC /live · HTTP 201"));
        assert!(matches!(got.recv().await, Some(Got::Session(_))));
        assert!(matches!(got.recv().await, Some(Got::Event(e)) if e["type"] == "session.close"));
    }

    #[tokio::test]
    async fn probes_expect_a_response_stream_and_a_started_live_session() {
        let main = server(|request| {
            let (headers, body) = request.split_once("\r\n\r\n").unwrap();
            assert!(headers.starts_with("POST /v1/responses "));
            assert!(headers.to_lowercase().contains("authorization: bearer fixture-main"));
            let body: Value = serde_json::from_str(body).unwrap();
            assert_eq!(body["model"], "vision-alias");
            assert_eq!(body["stream"], true);
            (200, "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"1\",\"output\":[]}}\n\n".into())
        }).await;
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = socket.local_addr().unwrap();
        let voice = tokio::spawn(async move {
            let (stream, _) = socket.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_hdr_async(stream, |req: &Request, res: Response| {
                assert_eq!(req.uri().path(), "/v2/live/sessions");
                assert!(req.headers()["authorization"] == "Bearer fixture-voice");
                Ok(res)
            }).await.unwrap();
            let first = ws.next().await.unwrap().unwrap();
            let start: Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
            assert_eq!(start["type"], "session.start");
            assert_eq!(start["session"]["model"], "voice-alias");
            ws.send(Message::text(json!({"type": "session.started"}).to_string())).await.unwrap();
        });
        let accounts = Accounts(Home(std::env::temp_dir().join("sayhand-relay-probe-empty")));
        let mut form = json!({
            "request": 42, "url": format!("{main}v1"), "model": "vision-alias", "key": "fixture-main",
            "liveUrl": format!("ws://{address}/v2"), "liveModel": "voice-alias", "liveKey": "fixture-voice", "separate": true
        });
        let result = accounts.test_relay(&form).await;
        assert_eq!(result["main"]["ok"], true);
        assert_eq!(result["live"]["ok"], true);
        voice.await.unwrap();
        let failed = server(|_| (401, "fixture-main".into())).await;
        form["url"] = failed.into();
        form["separate"] = false.into();
        let error = accounts.test_relay(&form).await;
        assert_eq!(error["main"]["ok"], false);
        assert_eq!(error["live"]["ok"], false);
        assert!(error["live"]["message"].as_str().unwrap().contains("WebSocket · HTTP 401"));
        assert!(error["main"]["message"].as_str().unwrap().contains("401"));
        assert!(!error.to_string().contains("fixture-"));
    }
}
