// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use crate::engine::tests::with_engine;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::Path,
    sync::mpsc,
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(15);
#[derive(Default)]
struct Fake(Mutex<HashMap<String, zeroize::Zeroizing<String>>>);
impl Vault for Fake {
    fn get(&self, id: &str) -> Result<Option<Secret>> {
        Ok(self.0.lock().unwrap().get(id).cloned().map(Secret))
    }
    fn set(&self, id: &str, key: Option<Secret>) -> Result<()> {
        let mut keys = self.0.lock().unwrap();
        keys.remove(id);
        if let Some(Secret(s)) = key {
            keys.insert(id.into(), s);
        }
        Ok(())
    }
}
struct Received {
    request: String,
    body: Value,
    beta: bool,
    version: bool,
    json_content: bool,
    credentials: bool,
}
struct Mock {
    url: String,
    requests: mpsc::Receiver<Received>,
}
impl Mock {
    fn new(responses: Vec<String>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (send, requests) = mpsc::channel();
        std::thread::spawn(move || {
            for response in responses {
                let (mut socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(TIMEOUT)).unwrap();
                let mut reader = BufReader::new(&socket);
                let mut request = String::new();
                reader.read_line(&mut request).unwrap();
                let mut len = 0;
                let mut json_content = false;
                let mut credentials = false;
                let mut version = false;
                let mut beta = false;
                for line in reader.by_ref().lines() {
                    let line = line.unwrap().to_lowercase();
                    if line.is_empty() {
                        break;
                    }
                    if let Some(s) = line.strip_prefix("content-length: ") {
                        len = s.parse().unwrap()
                    }
                    json_content |= line == "content-type: application/json";
                    credentials |=
                        line.starts_with("x-api-key:") || line.starts_with("authorization:");
                    version |= line == "anthropic-version: 2026-10-21";
                    beta |= line == "anthropic-beta: server-side-fallback-2026-07-01";
                }
                let mut buf = vec![0; len];
                reader.read_exact(&mut buf).unwrap();
                let body = if len == 0 {
                    Value::Null
                } else {
                    serde_json::from_slice(&buf).unwrap()
                };
                send.send(Received {
                    request,
                    body,
                    beta,
                    version,
                    json_content,
                    credentials,
                })
                .unwrap();
                socket.write_all(response.as_bytes()).unwrap();
                if response.contains("X-Wait: true") {
                    assert_eq!(socket.read(&mut [0; 1]).unwrap(), 0);
                    send.send(Received {
                        request: "closed".into(),
                        body: Value::Null,
                        beta: false,
                        version: false,
                        json_content: false,
                        credentials: false,
                    })
                    .unwrap()
                }
            }
        });
        Self { url, requests }
    }
    fn take(&self) -> Received {
        self.requests.recv_timeout(TIMEOUT).unwrap()
    }
    fn service(&self, engine: &Engine, dir: &Path) -> Assistant {
        let mut ai = Assistant::new(engine.clone(), dir.join("ai.json"));
        ai.vault = Arc::new(Fake::default());
        let mut s = Settings::default();
        s.providers[0].base_url = self.url.clone();
        ai.configure(s).unwrap();
        ai.set_key("anthropic", Some("mock-only".into())).unwrap();
        ai
    }
}
fn ok(data: impl std::fmt::Display) -> String {
    format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\n\r\n{data}")
}
fn count() -> String {
    ok(json!({"input_tokens":5000}))
}
fn block(index: usize, value: Value) -> Value {
    json!({"type":"content_block_start","index":index,"content_block":value})
}
fn delta(index: usize, value: Value) -> Value {
    json!({"type":"content_block_delta","index":index,"delta":value})
}
fn tool(id: &str, name: &str, input: Value) -> Value {
    json!({"type":"tool_use","id":id,"name":name,"input":input})
}
fn events(events: Vec<Value>) -> String {
    events
        .iter()
        .map(|e| format!("data: {e}\r\n\r\n"))
        .collect()
}
fn reply(blocks: Vec<Value>, stop: &str) -> String {
    let mut stream = vec![
        json!({"type":"message_start","message":{"model":"claude-opus-5-5","id":"m1","usage":{"input_tokens":7,"cache_read_input_tokens":30,"cache_creation_input_tokens":2}}}),
    ];
    stream.extend(blocks);
    stream.push(json!({"type":"message_delta","delta":{"stop_reason":stop,"stop_details":{"category":null}},"usage":{"output_tokens":11}}));
    stream.push(json!({"type":"message_stop"}));
    ok(events(stream))
}
fn done() -> String {
    reply(
        vec![
            block(0, json!({"type":"text","text":""})),
            delta(0, json!({"type":"text_delta","text":"Answer"})),
        ],
        "end_turn",
    )
}
fn fixture() -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../fixtures/text.pdf")
        .to_string_lossy()
        .into()
}
async fn open(ai: &Assistant) -> (String, String) {
    let doc = ai.engine.open(fixture(), None).await.unwrap().doc_id;
    let id = ai
        .start(Some(doc.clone()), "anthropic".into(), "".into())
        .await
        .unwrap();
    (doc, id)
}
fn send(ai: &Assistant, id: &str, text: &str) -> (String, mpsc::Receiver<Value>) {
    send_selection(ai, id, text, "selection data")
}
fn send_selection(
    ai: &Assistant,
    id: &str,
    text: &str,
    selection: &str,
) -> (String, mpsc::Receiver<Value>) {
    let (tx, rx) = mpsc::channel();
    let run = ai
        .send(
            id.into(),
            text.into(),
            Context {
                page_index: Some(0),
                selection: Some(Selection {
                    page_index: 0,
                    text: selection.into(),
                }),
            },
            Arc::new(move |event| {
                let _ = tx.send(json!(event));
            }),
        )
        .unwrap();
    (run, rx)
}
fn until(rx: &mpsc::Receiver<Value>, kind: &str) -> Vec<Value> {
    let mut events = vec![];
    loop {
        let e = rx.recv_timeout(TIMEOUT).unwrap();
        let done = e["kind"] == kind;
        if kind != "error" {
            assert_ne!(e["kind"], "error", "{e}")
        }
        events.push(e);
        if done {
            return events;
        }
    }
}
#[test]
fn native_replay_count_cache_and_refusal() {
    with_engine(async |engine, dir| {
        let thinking = json!({"type":"thinking","thinking":"reason","signature":"sig+/="});
        let hidden = json!({"type":"redacted_thinking","data":"xyz"});
        let unknown = json!({"type":"future","extra":{"z":1,"a":false}});
        let first = reply(
            vec![
                block(0, json!({"type":"thinking","thinking":""})),
                delta(0, json!({"type":"thinking_delta","thinking":"reason"})),
                delta(0, json!({"type":"signature_delta","signature":"sig+"})),
                delta(0, json!({"type":"signature_delta","signature":"/="})),
                block(1, hidden.clone()),
                block(2, unknown.clone()),
                block(3, json!({"type":"text","text":""})),
                delta(3, json!({"type":"text_delta","text":"OK"})),
                json!({"type":"ping"}),
                delta(3, json!({"type":"citations_delta","citation":{"page":1}})),
                delta(3, json!({"type":"future_delta"})),
                stop(3),
            ],
            "end_turn",
        );
        let refused = reply(
            vec![block(
                0,
                tool("ignore", "add_comment", json!({"page":1,"text":"No"})),
            )],
            "refusal",
        );
        let server = Mock::new(vec![count(), first, refused, done()]);
        let ai = server.service(engine, dir);
        let (doc, id) = open(&ai).await;
        let events = until(&send(&ai, &id, "hello").1, "done");
        assert_eq!(events[0]["kind"], "reasoningDelta");
        assert_eq!(events[1]["text"], "OK");
        let count = server.take();
        let a = server.take();
        assert!(count.request.contains("/v1/messages/count_tokens"));
        assert!(a.beta && a.version && a.json_content && a.credentials);
        assert_eq!(count.body["messages"], a.body["messages"]);
        assert_eq!(a.body["system"], wire::SYSTEM);
        assert_eq!(a.body["fallbacks"], "default");
        assert_eq!(a.body["max_tokens"], 64000);
        assert_eq!(
            a.body["thinking"],
            json!({"type":"adaptive","display":"summarized"})
        );
        assert_eq!(a.body["output_config"]["effort"], "medium");
        assert!(
            a.body["tools"]
                .as_array()
                .unwrap()
                .iter()
                .all(|d| d["eager_input_streaming"] == true)
        );
        for key in [
            "temperature",
            "top_p",
            "top_k",
            "budget_tokens",
            "tool_choice",
        ] {
            assert!(!a.body.to_string().contains(key))
        }
        let context = &a.body["messages"][0]["content"];
        assert!(context[0]["text"].as_str().unwrap().contains("Station 3"));
        assert_eq!(context[0]["cache_control"], json!({"type":"ephemeral"}));
        assert_eq!(context[0]["cache_control"], a.body["cache_control"]);
        assert!(
            context[1]["text"]
                .as_str()
                .unwrap()
                .contains("selection data")
        );
        let declined = until(
            &send_selection(&ai, &id, "declined message", "new selection").1,
            "done",
        );
        assert!(declined.iter().any(|e| e["kind"] == "refused"));
        assert!(!declined.iter().any(|e| e["kind"] == "toolCall"));
        let b = server.take().body;
        assert_eq!(b["tools"], a.body["tools"]);
        assert_eq!(b["messages"].as_array().unwrap().len(), 3);
        assert_eq!(
            b["messages"][0].to_string(),
            a.body["messages"][0].to_string()
        );
        let echo = &b["messages"][1]["content"];
        assert_eq!(echo[3]["citations"][0]["page"], 1);
        assert!(b.to_string().matches("cache_control").count() <= 4);
        assert_eq!(b["messages"][2]["role"], "user");
        assert_eq!(b.to_string().matches("new selection").count(), 1);
        assert!(b["messages"][2].to_string().contains("new selection"));
        for (i, expected) in [thinking, hidden, unknown].iter().enumerate() {
            assert_eq!(echo[i].to_string(), expected.to_string())
        }
        let mut settings = ai.settings().unwrap();
        settings.providers[0].model = "claude-haiku-4-5".into();
        ai.configure(settings).unwrap();
        until(&send(&ai, &id, "continue").1, "done");
        let c = server.take().body;
        assert_eq!(c["model"], "claude-haiku-4-5");
        assert!(c.get("thinking").is_none() && c.get("output_config").is_none());
        assert_eq!(c["messages"][1], b["messages"][1]);
        assert!(!c.to_string().contains("declined message"));
        let usage = ai.usage(&id).unwrap();
        assert_eq!(usage.len(), 3);
        assert_eq!(usage[0].cache_read_input_tokens, 30);
        assert_eq!(usage[0].output_tokens, 11);
        engine.close(doc).await.unwrap();
    })
}
#[test]
fn parallel_results_invalid_json_fallback_and_cutoff() {
    with_engine(async |engine, dir| {
        let fallback = json!({"type":"fallback","from":{"model":"one"},"to":{"model":"two"}});
        let call = tool("old", "add_comment", json!({"page":1,"text":"bad"}));
        let tools = reply(
            vec![
                block(0, json!({"type":"thinking","signature":"omit"})),
                block(1, call.clone()),
                block(8, json!({"type":"server_tool_use"})),
                block(9, json!({"type":"future"})),
                block(2, json!({"type":"text","text":"keep"})),
                block(10, fallback.clone()),
                block(14, tool("a", "read_pages", json!({}))),
                delta(
                    14,
                    json!({"type":"input_json_delta","partial_json":"{\"from\":"}),
                ),
                delta(
                    14,
                    json!({"type":"input_json_delta","partial_json":"1,\"to\":1}"}),
                ),
                block(15, tool("b", "search_document", json!({"query":"morning"}))),
                block(16, tool("c", "add_comment", json!({}))),
                delta(
                    16,
                    json!({"type":"input_json_delta","partial_json":"{\"page\":"}),
                ),
                block(
                    17,
                    tool("d", "add_comment", json!({"page":1,"text":"no","extra":2})),
                ),
            ],
            "tool_use",
        );
        let server = Mock::new(vec![
            count(),
            tools,
            done(),
            reply(vec![block(0, call)], "max_tokens"),
        ]);
        let ai = server.service(engine, dir);
        let (doc, id) = open(&ai).await;
        let events = until(&send(&ai, &id, "find").1, "done");
        assert!(
            events
                .iter()
                .any(|e| e["kind"] == "fallback" && e["to"] == "two")
        );
        server.take();
        server.take();
        let body = server.take().body;
        let echo = &body["messages"][1]["content"];
        assert_eq!(echo[0]["text"], "keep");
        assert_eq!(echo[1], fallback);
        assert_eq!(echo[2]["input"], json!({"from":1,"to":1}));
        let results = body["messages"][2]["content"].as_array().unwrap();
        assert_eq!(results.len(), 4);
        assert_eq!(results[0]["tool_use_id"], "a");
        assert!(
            results[0]["content"]
                .as_str()
                .unwrap()
                .contains("Station 1")
        );
        assert_eq!(results[1]["tool_use_id"], "b");
        assert_eq!(
            serde_json::from_str::<Vec<Value>>(results[1]["content"].as_str().unwrap())
                .unwrap()
                .len(),
            50
        );
        assert_eq!(
            results[2]["content"],
            json!({"INVALID_JSON":"{\"page\":"}).to_string()
        );
        assert_eq!(results[3]["is_error"], true);
        let cut = until(&send(&ai, &id, "more").1, "done");
        assert!(cut.iter().all(|e| e["kind"] != "toolCall"));
        assert_eq!(cut.last().unwrap()["stopReason"], "max_tokens");
        assert!(!engine.get_edit_state(doc.clone()).await.unwrap().dirty);
        engine.close(doc).await.unwrap()
    })
}
#[test]
fn approve_decline_cancel_and_undo() {
    with_engine(async |engine, dir| {
        let proposal = reply(
            vec![block(
                0,
                tool(
                    "edit",
                    "add_highlight",
                    json!({"page":1,"quote":"morning survey","occurrence":2,"color":[255,0,0],"note":"Paid\n\u{202e}\u{200b}Recto"}),
                ),
            )],
            "tool_use",
        );
        let server = Mock::new(vec![
            count(),
            proposal.clone(),
            done(),
            proposal.clone(),
            done(),
            proposal,
        ]);
        let ai = server.service(engine, dir);
        let (doc, id) = open(&ai).await;
        let mut last = String::new();
        for choice in [Some(false), Some(true), None] {
            let (run, rx) = send(&ai, &id, "highlight");
            let events = until(&rx, "toolCall");
            let event = events.last().unwrap();
            assert_eq!(event["status"], "awaitingApproval");
            let target = &event["target"];
            assert_eq!(target["kind"], "highlight");
            assert_eq!(target["color"], json!([255, 0, 0]));
            assert_eq!(target["note"], "Paid\n\u{202e}\u{200b}Recto");
            assert_eq!(target["anchor"]["occurrence"], 2);
            assert!(
                target["anchor"]["context"]
                    .as_str()
                    .unwrap()
                    .contains("02. The morning")
            );
            assert!(!target["anchor"]["quads"].as_array().unwrap().is_empty());
            assert!(
                event["description"]
                    .as_str()
                    .unwrap()
                    .contains(r"Paid\u{a}\u{202e}\u{200b}Recto")
            );
            assert!(ai.resolve(&last, "edit", true).is_err());
            last = run.clone();
            assert!(!engine.get_edit_state(doc.clone()).await.unwrap().dirty);
            assert!(ai.resolve(&run, "wrong", true).is_err());
            if let Some(yes) = choice {
                ai.resolve(&run, "edit", yes).unwrap();
                assert!(ai.resolve(&run, "edit", true).is_err())
            } else {
                ai.cancel(&run).unwrap();
                assert!(ai.resolve(&run, "edit", true).is_err())
            }
            let events = until(&rx, "done");
            assert_eq!(
                events.iter().any(|e| e["kind"] == "edit"),
                choice == Some(true)
            );
            match choice {
                Some(false) => {
                    server.take();
                    server.take();
                    let b = server.take().body;
                    assert_eq!(b["messages"][2]["content"][0]["is_error"], true);
                    assert_eq!(
                        b["messages"][2]["content"][0]["content"],
                        "The user declined this action."
                    )
                }
                Some(true) => {
                    assert!(engine.get_edit_state(doc.clone()).await.unwrap().can_undo);
                    engine.undo(doc.clone()).await.unwrap();
                }
                None => assert_eq!(events.last().unwrap()["stopReason"], "cancelled"),
            }
        }
        engine.close(doc).await.unwrap();
        tokio::time::timeout(TIMEOUT, async {
            while ai.usage(&id).is_ok() {
                tokio::task::yield_now().await
            }
        })
        .await
        .unwrap();
    })
}
#[test]
fn restricted_omits_selection_and_never_extracts() {
    with_engine(async |engine, dir| {
        let mut pdf = lopdf::Document::load(fixture()).unwrap();
        let state = lopdf::EncryptionState::try_from(lopdf::EncryptionVersion::V2 {
            document: &pdf,
            owner_password: "owner",
            user_password: "user",
            key_length: 128,
            permissions: lopdf::Permissions::PRINTABLE,
        })
        .unwrap();
        pdf.encrypt(&state).unwrap();
        let path = dir.join("restricted.pdf");
        pdf.save(&path).unwrap();
        let doc = engine
            .open(path.to_string_lossy().into(), Some("user".into()))
            .await
            .unwrap();
        assert!(!doc.permissions.extract);
        let server = Mock::new(vec![
            reply(
                vec![
                    block(0, tool("read", "read_pages", json!({"from":1,"to":1}))),
                    block(
                        1,
                        tool("write", "add_comment", json!({"page":1,"text":"no"})),
                    ),
                ],
                "tool_use",
            ),
            done(),
        ]);
        let ai = server.service(engine, dir);
        let id = ai
            .start(Some(doc.doc_id.clone()), "anthropic".into(), "".into())
            .await
            .unwrap();
        let events = until(&send(&ai, &id, "hello").1, "done");
        assert!(events.iter().all(|e| e["kind"] != "toolCall"));
        let a = server.take();
        let title = ai.engine.snapshot(doc.doc_id.clone()).await.unwrap().title;
        assert!(!a.body.to_string().contains(&title));
        assert!(!a.body.to_string().contains("Station 1"));
        assert!(a.request.starts_with("POST /v1/messages "));
        assert!(!a.body.to_string().contains("selection data"));
        let b = server.take().body;
        assert_eq!(b["messages"][2]["content"][0]["content"], "restricted");
        assert_eq!(b["messages"][2]["content"][1]["content"], "restricted");
        engine.close(doc.doc_id).await.unwrap();
    })
}
#[test]
fn transport_failures_and_cancellation() {
    with_engine(async |engine, dir| {
        let server=Mock::new(vec![
 "HTTP/1.1 429 Retry\r\nRetry-After: 0\r\nContent-Length: 0\r\n\r\n".into(),done(),
 "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n{\"error\":{\"message\":\"mock-only\"}}".into(),
 ok(events(vec![json!({"type":"error","error":{"type":"overloaded_error"}})])),
 format!("HTTP/1.1 200 OK\r\nX-Wait: true\r\n\r\n{}",events(vec![block(0,json!({"type":"text","text":"abc"}))]))
 ]);
        let ai = server.service(engine, dir);
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        until(&send(&ai, &id, "retry").1, "done");
        for code in ["aiAuth", "aiOverloaded"] {
            let events = until(&send(&ai, &id, "error").1, "error");
            assert_eq!(events[0]["code"], code);
            assert!(!json!(events).to_string().contains("mock-only"))
        }
        let (run, rx) = send(&ai, &id, "cancel");
        until(&rx, "textDelta");
        ai.cancel(&run).unwrap();
        until(&rx, "done");
        for _ in 0..5 {
            server.take();
        }
        assert_eq!(server.take().request, "closed");
    })
}
#[test]
fn origins_keys_and_consent() {
    with_engine(async |engine, dir| {
        let mut p = Settings::default().providers.remove(0);
        for url in ["http://localhost", "http://127.0.0.1", "http://[::1]"] {
            p.base_url = url.into();
            p.consent().unwrap()
        }
        for url in [
            "http://localhost.example",
            "http://192.168.1.1",
            "https://key@example.com",
            "https://example.com/?secret",
            "file:///tmp",
        ] {
            p.base_url = url.into();
            assert!(p.endpoint().is_err())
        }
        let trap = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Mock::new(vec![format!(
            "HTTP/1.1 307 Redirect\r\nLocation: http://{}/\r\nContent-Length: 0\r\n\r\n",
            trap.local_addr().unwrap()
        )]);
        let ai = server.service(engine, dir);
        assert!(ai.has_key("anthropic").unwrap());
        assert!(ai.models("anthropic").await.is_err());
        trap.set_nonblocking(true).unwrap();
        assert!(trap.accept().is_err());
        let mut settings = ai.settings().unwrap();
        settings.providers[0].base_url = "https://example.invalid".into();
        ai.configure(settings).unwrap();
        assert!(!ai.has_key("anthropic").unwrap());
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        assert_eq!(
            ai.send(id, "hi".into(), Context::default(), Arc::new(|_| {}))
                .unwrap_err()
                .code,
            ErrorCode::AiConsentRequired
        );
        assert!(
            !std::fs::read_to_string(&ai.path)
                .unwrap()
                .contains("mock-only")
        );
        assert!(!format!("{:?}", Secret::new("mock-only".into())).contains("mock-only"));
    })
}
#[test]
fn chat_tool_deltas_and_usage() {
    let mut chat = wire::adapter(Protocol::OpenAi);
    for calls in [
        json!([{"index":1,"id":"b","function":{"name":"get_outline","arguments":"{"}},{"index":0,"id":"a","function":{"name":"view_page","arguments":"{\"page\":"},"extra_content":{"google":{"thought_signature":"sig"}}}]),
        json!([{"index":0,"function":{"arguments":"1}"}},{"index":1,"function":{"arguments":"}"}}]),
    ] {
        chat.event(
            &json!({"choices":[{"delta":{"tool_calls":calls}}]}).to_string(),
            &|_| {},
        )
        .unwrap();
    }
    chat.event(
        r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
        &|_| {},
    )
    .unwrap();
    chat.event(r#"{"choices":[],"usage":{"completion_tokens":8}}"#, &|_| {})
        .unwrap();
    assert!(chat.event("[DONE]", &|_| {}).unwrap());
    let answer = chat.finish(1).unwrap();
    assert_eq!(answer.calls[0].raw, r#"{"page":1}"#);
    assert_eq!(answer.calls[1].raw, "{}");
    assert_eq!(answer.usage.output_tokens, 8);
    assert_eq!(
        answer.message["tool_calls"][0]["extra_content"]["google"]["thought_signature"],
        "sig"
    );
}

#[test]
fn model_pages_capabilities_retrieval_and_pause() {
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![
            ok(json!({"data":[{"id":"other"}],"has_more":true,"last_id":"a+b"})),
            ok(
                json!({"data":[{"id":"claude-opus-5-5","display_name":"Opus","max_tokens":4096,"capabilities":{"thinking":{"types":{"adaptive":{"supported":false}}},"effort":{"supported":true}}}],"has_more":false}),
            ),
            ok(json!({"input_tokens":100001})),
            reply(
                vec![block(0, json!({"type":"text","text":"pause"}))],
                "pause_turn",
            ),
            done(),
        ]);
        let ai = server.service(engine, dir);
        let models = ai.models("anthropic").await.unwrap();
        assert_eq!(models[0].id, "claude-opus-5-5");
        assert!(server.take().request.contains("/v1/models "));
        assert!(server.take().request.contains("?after_id=a%2Bb"));
        let (doc, id) = open(&ai).await;
        until(&send(&ai, &id, "read").1, "done");
        assert!(server.take().body.to_string().contains("Station 2"));
        let a = server.take().body;
        assert_eq!(a["max_tokens"], 4096);
        assert!(a.get("thinking").is_none());
        assert_eq!(a["output_config"]["effort"], "medium");
        assert!(!a.to_string().contains("Station 2"));
        assert!(a.to_string().contains("<outline>"));
        let b = server.take().body;
        assert_eq!(a["messages"][0], b["messages"][0]);
        assert_eq!(b["messages"][1]["content"][0]["text"], "pause");
        engine.close(doc).await.unwrap();
    })
}

#[test]
fn form_comment_revision_and_close() {
    with_engine(async |engine, dir| {
        let file = PathBuf::from(fixture()).with_file_name("form.pdf");
        let doc = engine
            .open(file.to_string_lossy().into(), None)
            .await
            .unwrap()
            .doc_id;
        let field = engine
            .list_form_fields(doc.clone(), 0)
            .await
            .unwrap()
            .remove(0)
            .id;
        let fill = tool(
            "fill",
            "fill_form_field",
            json!({"fieldId":field,"value":"Creek"}),
        );
        let comment = tool("note", "add_comment", json!({"page":1,"text":"Check this"}));
        let note = reply(vec![block(0, comment.clone())], "tool_use");
        let server = Mock::new(vec![
            count(),
            reply(vec![block(0, fill), block(1, comment)], "tool_use"),
            done(),
            note.clone(),
            done(),
            note,
        ]);
        let ai = server.service(engine, dir);
        let id = ai
            .start(Some(doc.clone()), "anthropic".into(), "".into())
            .await
            .unwrap();
        let (run, rx) = send(&ai, &id, "edit");
        let proposal = until(&rx, "toolCall").pop().unwrap();
        let actual = engine
            .list_form_fields(doc.clone(), 0)
            .await
            .unwrap()
            .remove(0);
        assert_eq!(
            proposal["target"],
            json!({"kind":"form","field":actual,"page":1,"newValue":"Creek"})
        );
        ai.resolve(&run, "fill", true).unwrap();
        let events = until(&rx, "toolCall");
        assert!(events.iter().any(|e| e["kind"] == "edit"));
        assert_eq!(
            engine.list_form_fields(doc.clone(), 0).await.unwrap()[0].value,
            "Creek"
        );
        ai.resolve(&run, "note", true).unwrap();
        assert!(until(&rx, "done").iter().any(|e| e["kind"] == "edit"));
        assert!(
            engine
                .list_annotations(doc.clone(), 0)
                .await
                .unwrap()
                .iter()
                .any(|a| a.contents == "Check this")
        );
        let (run, rx) = send(&ai, &id, "another");
        until(&rx, "toolCall");
        engine.undo(doc.clone()).await.unwrap();
        ai.resolve(&run, "note", true).unwrap();
        let events = until(&rx, "done");
        assert!(events.iter().any(|e| e["kind"] == "toolResult"
            && e["ok"] == false
            && e["summary"].as_str().unwrap().contains("documentChanged")));
        for _ in 0..3 {
            server.take();
        }
        let request = server.take().body;
        assert!(request.to_string().contains("The PDF changed."));
        let (_, rx) = send(&ai, &id, "close");
        until(&rx, "toolCall");
        engine.close_document(doc, true).await.unwrap();
        assert_eq!(
            until(&rx, "done").last().unwrap()["stopReason"],
            "cancelled"
        );
        assert!(ai.usage(&id).is_err());
    })
}

#[test]
fn compatible_chat_mock_without_key_or_tools() {
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![
            ok(json!({"data":[{"id":"local"}]})),
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 5\r\n\r\n".into(),
            ok(format!(
                "{}data: [DONE]\n\n",
                events(vec![
                    json!({"choices":[{"delta":{"content":"Hello"},"finish_reason":"stop"}]})
                ])
            )),
        ]);
        let ai = server.service(engine, dir);
        let mut settings = ai.settings().unwrap();
        settings.providers.last_mut().unwrap().base_url = format!("{}/v1", server.url);
        ai.configure(settings).unwrap();
        ai.models("custom").await.unwrap();
        let id = ai.start(None, "custom".into(), "".into()).await.unwrap();
        let events = until(&send(&ai, &id, "hello").1, "done");
        assert_eq!(events[0]["text"], "Hello");
        assert!(server.take().request.contains("/v1/models "));
        server.take();
        let req = server.take();
        assert!(req.request.contains("/v1/chat/completions"));
        assert_eq!(req.body["stream_options"]["include_usage"], true);
        assert!(req.body.get("tools").is_none());
    })
}

#[test]
fn page_image_is_bounded_and_conditional() {
    with_engine(async |engine, _| {
        let doc = engine.open(fixture(), None).await.unwrap().doc_id;
        let pixels = engine.page_preview(doc.clone(), 0).await.unwrap();
        assert_eq!(pixels.height.max(pixels.width), 1568);
        let mut p = Settings::default().providers.remove(1);
        assert!(
            !tools::definitions(&p, true)
                .to_string()
                .contains("view_page")
        );
        p.images = true;
        assert!(
            tools::definitions(&p, true)
                .to_string()
                .contains("view_page")
        );
        engine.close(doc).await.unwrap();
    })
}
fn stop(index: usize) -> Value {
    json!({"type":"content_block_stop","index":index})
}

#[test]
fn empty_partial_json() {
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![
            count(),
            reply(
                vec![
                    block(0, tool("o", "get_outline", json!({}))),
                    delta(0, json!({"type":"input_json_delta","partial_json":""})),
                    stop(0),
                    block(1, tool("f", "list_form_fields", json!({}))),
                    delta(1, json!({"type":"input_json_delta","partial_json":""})),
                    stop(1),
                ],
                "tool_use",
            ),
            done(),
        ]);
        let ai = server.service(engine, dir);
        let (doc, id) = open(&ai).await;
        until(&send(&ai, &id, "outline").1, "done");
        server.take();
        server.take();
        let body = server.take().body;
        let r = &body["messages"][2]["content"];
        assert_eq!(r[0]["is_error"], false);
        assert_eq!(body["messages"][1]["content"][0]["input"], json!({}));
        assert_eq!(r[1]["is_error"], false);
        engine.close(doc).await.unwrap();
    })
}

#[test]
fn empty_end_turn() {
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![reply(vec![], "end_turn"), done()]);
        let ai = server.service(engine, dir);
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        until(&send(&ai, &id, "one").1, "done");
        until(&send(&ai, &id, "two").1, "done");
        server.take();
        let b = server.take().body;
        assert_eq!(b["messages"][1]["role"], "user");
    })
}

#[test]
fn fallback_retains_beta() {
    with_engine(async |engine, dir| {
        let fb = json!({"type":"fallback","from":{"model":"claude-opus-5-5"},"to":{"model":"claude-opus-5"}});
        let server = Mock::new(vec![
            reply(
                vec![
                    block(0, fb.clone()),
                    block(1, json!({"type":"text","text":"hi"})),
                ],
                "end_turn",
            ),
            done(),
            done(),
        ]);
        let ai = server.service(engine, dir);
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        until(&send(&ai, &id, "one").1, "done");
        let mut s = ai.settings().unwrap();
        s.refusal_fallback = false;
        ai.configure(s).unwrap();
        until(&send(&ai, &id, "two").1, "done");
        let mut s = ai.settings().unwrap();
        s.refusal_fallback = true;
        s.providers[0].model = "claude-haiku-4-5".into();
        ai.configure(s).unwrap();
        until(&send(&ai, &id, "three").1, "done");
        assert!(server.take().beta);
        let b = server.take();
        assert!(b.beta && b.body.get("fallbacks").is_none());
        assert_eq!(b.body["messages"][1]["content"][0], fb);
        let c = server.take();
        assert!(c.beta && c.body.get("fallbacks").is_none());
        assert_eq!(c.body["messages"][1]["content"][0], fb);
    })
}

#[test]
fn max_tokens_after_edit() {
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![
            count(),
            reply(
                vec![block(
                    0,
                    tool("c", "add_comment", json!({"page":1,"text":"Check"})),
                )],
                "tool_use",
            ),
            reply(
                vec![block(0, json!({"type":"text","text":"Long answer cut"}))],
                "max_tokens",
            ),
            done(),
        ]);
        let ai = server.service(engine, dir);
        let (doc, id) = open(&ai).await;
        let (run, rx) = send(&ai, &id, "add a comment then explain");
        until(&rx, "toolCall");
        ai.resolve(&run, "c", true).unwrap();
        let events = until(&rx, "done");
        assert!(events.iter().any(|e| e["kind"] == "edit"));
        assert_eq!(events.last().unwrap()["stopReason"], "max_tokens");
        until(&send(&ai, &id, "continue").1, "done");
        for _ in 0..3 {
            server.take();
        }
        let b = server.take().body;
        assert_eq!(b["messages"][2]["content"][0]["is_error"], false);
        assert_eq!(b["messages"][3]["content"][0]["text"], "Long answer cut");
        assert!(engine.get_edit_state(doc.clone()).await.unwrap().can_undo);
        engine.close_document(doc, true).await.unwrap();
    })
}

#[test]
fn round_limit() {
    with_engine(async |engine, dir| {
        let mut responses = vec![count()];
        for i in 0..26 {
            responses.push(reply(
                vec![block(
                    0,
                    tool(&format!("r{i}"), "read_pages", json!({"from":1,"to":1})),
                )],
                "tool_use",
            ));
        }
        responses.push(done());
        let server = Mock::new(responses);
        let ai = server.service(engine, dir);
        let (doc, id) = open(&ai).await;
        let events = until(&send(&ai, &id, "loop").1, "done");
        let results = events.iter().filter(|e| e["kind"] == "toolResult").count();
        assert_eq!(results, 25);
        until(&send(&ai, &id, "continue").1, "done");
        for _ in 0..27 {
            server.take();
        }
        let b = server.take().body;
        assert_eq!(b["messages"][52]["content"][0]["is_error"], true);
        assert_eq!(b["messages"][52]["content"][0]["tool_use_id"], "r25");
        assert_eq!(events.last().unwrap()["stopReason"], "toolLimit");
        engine.close(doc).await.unwrap();
    })
}

#[test]
fn pause_cap_and_cutoff_replay() {
    with_engine(async |engine, dir| {
        let mut responses = vec![
            reply(
                vec![block(0, json!({"type":"text","text":"wait"}))],
                "pause_turn"
            );
            4
        ];
        responses.push(reply(
            vec![block(0, tool("a", "get_outline", json!({})))],
            "max_tokens",
        ));
        responses.push(done());
        let server = Mock::new(responses);
        let ai = server.service(engine, dir);
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        for reason in ["pause_turn", "max_tokens", "end_turn"] {
            assert_eq!(
                until(&send(&ai, &id, "next").1, "done").last().unwrap()["stopReason"],
                reason
            );
        }
        for _ in 0..5 {
            server.take();
        }
        let b = server.take().body;
        assert_eq!(b["messages"][4]["content"][0]["text"], "wait");
        let r = &b["messages"][7]["content"][0];
        assert_eq!(r["is_error"], true);
        assert_eq!(r["content"], "not run: the reply was cut off");
    })
}

fn chat_reply(delta: Value, finish: &str) -> String {
    ok(format!(
        "{}data: [DONE]\n\n",
        events(vec![
            json!({"choices":[{"delta":delta,"finish_reason":finish}]})
        ])
    ))
}
#[test]
fn compatible_ids_images_and_refusals() {
    with_engine(async |engine, dir| {
        let round = chat_reply(
            json!({"tool_calls":[{"index":0,"id":"call_0","function":{"name":"get_outline","arguments":"{}"}}]}),
            "tool_calls",
        );
        let server = Mock::new(vec![
            round.clone(),
            round,
            chat_reply(
                json!({"tool_calls":[{"index":0,"function":{"name":"view_page","arguments":"{\"page\":1}"}},{"index":1,"function":{"name":"get_outline","arguments":"{}"}}]}),
                "tool_calls",
            ),
            chat_reply(json!({"content":"x"}), "tool_calls"),
            chat_reply(json!({}), "content_filter"),
            chat_reply(json!({"refusal":"no"}), "stop"),
        ]);
        let ai = server.service(engine, dir);
        let mut settings = ai.settings().unwrap();
        let p = settings.providers.last_mut().unwrap();
        p.base_url = format!("{}/v1", server.url);
        p.chat_only = false;
        p.images = true;
        ai.configure(settings).unwrap();
        let doc = engine.open(fixture(), None).await.unwrap().doc_id;
        let id = ai
            .start(Some(doc.clone()), "custom".into(), "local".into())
            .await
            .unwrap();
        for reason in ["end_turn", "refusal", "refusal"] {
            assert_eq!(
                until(&send(&ai, &id, "go").1, "done").last().unwrap()["stopReason"],
                reason
            );
        }
        for _ in 0..3 {
            server.take();
        }
        let body = server.take().body;
        let m = &body["messages"];
        for index in [3, 5] {
            assert_eq!(m[index]["tool_call_id"], "call_0");
        }
        for index in 0..2 {
            let id = &m[6]["tool_calls"][index]["id"];
            assert!(id.as_str().unwrap().starts_with("call_"));
            assert_eq!(m[7 + index]["tool_call_id"], *id);
        }
        assert_eq!(m[9]["role"], "user");
        assert_eq!(m[9]["content"][0]["type"], "image_url");
        engine.close(doc).await.unwrap();
    })
}

#[test]
fn fallback_models_and_refusal_category() {
    with_engine(async |engine, dir| {
        let response =
            reply(vec![], "refusal").replace("\"category\":null", "\"category\":\"policy\"");
        let server = Mock::new(vec![response; 6]);
        let ai = server.service(engine, dir);
        for (model, enabled, beta) in [
            ("claude-opus-5", true, true),
            ("claude-sonnet-5-5", true, true),
            ("claude-fable-5-2", true, true),
            ("claude-fable-5-1", true, true),
            ("other", true, false),
            ("claude-opus-5-5", false, false),
        ] {
            let mut s = ai.settings().unwrap();
            s.refusal_fallback = enabled;
            ai.configure(s).unwrap();
            let id = ai
                .start(None, "anthropic".into(), model.into())
                .await
                .unwrap();
            let events = until(&send(&ai, &id, "hi").1, "done");
            assert!(
                events
                    .iter()
                    .any(|e| e["kind"] == "refused" && e["category"] == "policy")
            );
            let req = server.take();
            assert_eq!(req.beta, beta);
            assert_eq!(req.body.get("fallbacks").is_some(), beta);
            assert_ne!(req.body["thinking"]["type"], "disabled");
            assert_eq!(
                req.body["messages"].as_array().unwrap().last().unwrap()["role"],
                "user"
            );
        }
    })
}

#[test]
fn retry_limits_and_request_ids() {
    with_engine(async |engine, dir| {
        let error = |status, headers: &str, body: &str| {
            format!(
                "HTTP/1.1 {status} Error\r\nConnection: close\r\nrequest-id: req_123\r\n{headers}\r\n{body}"
            )
        };
        let limit = error(
            429,
            "x-should-retry: true\r\n",
            r#"{"error":{"message":"x","details":{"error_code":"enforced_spend_limit_reached"}}}"#,
        );
        let retry = error(529, "Retry-After: 0\r\n", "");
        let date = httpdate::fmt_http_date(std::time::SystemTime::now() + Duration::from_secs(600));
        let server = Mock::new(vec![
            limit,
            error(400, "", ""),
            error(401, "", ""),
            error(402, "", ""),
            error(403, "", ""),
            error(404, "", ""),
            error(413, "", ""),
            error(529, "x-should-retry: false\r\n", ""),
            error(429, "Retry-After: 61\r\n", ""),
            error(503, &format!("Retry-After: {date}\r\n"), ""),
            retry.clone(),
            retry.clone(),
            retry,
            error(409, "x-should-retry: true\r\nRetry-After: 0\r\n", ""),
            done(),
        ]);
        let ai = server.service(engine, dir);
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        for (index, code) in [
            "aiSpendLimit",
            "aiInvalidRequest",
            "aiAuth",
            "aiBilling",
            "aiPermission",
            "aiNotFound",
            "aiTooLarge",
            "aiOverloaded",
            "aiRateLimited",
            "aiRateLimited",
            "aiOverloaded",
        ]
        .into_iter()
        .enumerate()
        {
            let e = until(&send(&ai, &id, "go").1, "error").pop().unwrap();
            assert_eq!(e["code"], code);
            assert_eq!(e["requestId"], "req_123");
            assert!(e["message"].as_str().unwrap().contains("req_123"));
            for _ in 0..if index == 10 { 3 } else { 1 } {
                server.take();
            }
            assert!(server.requests.try_recv().is_err());
        }
        until(&send(&ai, &id, "last").1, "done");
    })
}
#[test]
fn partial_stream_usage_and_errors() {
    with_engine(async |engine, dir| {
        let cases = [
            ("authentication_error", "aiAuth"),
            ("billing_error", "aiBilling"),
            ("permission_error", "aiPermission"),
            ("not_found_error", "aiNotFound"),
            ("request_too_large", "aiTooLarge"),
            ("rate_limit_error", "aiRateLimited"),
            ("overloaded_error", "aiOverloaded"),
            ("invalid_request_error", "aiInvalidRequest"),
            ("api_error", "aiServer"),
        ];
        let mut responses = vec![
            ok(events(vec![
                json!({"type":"message_start","message":{"usage":{"input_tokens":99}}}),
                json!({"type":"message_delta","usage":{"output_tokens":5}}),
            ]))
            .replace("200 OK", "200 OK\r\nrequest-id: req_ab"),
        ];
        for (kind, _) in cases {
            responses.push(ok(events(vec![
                json!({"type":"error","error":{"type":kind}}),
            ])));
        }
        let server = Mock::new(responses);
        let ai = server.service(engine, dir);
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        let e = until(&send(&ai, &id, "go").1, "error").pop().unwrap();
        assert_eq!(e["code"], "aiNetwork");
        assert_eq!(e["reason"], "stream");
        assert_eq!(e["requestId"], "req_ab");
        for (_, code) in cases {
            assert_eq!(
                until(&send(&ai, &id, "go").1, "error").pop().unwrap()["code"],
                code
            );
        }
        let u = ai.usage(&id).unwrap();
        assert_eq!(u.len(), 1);
        assert_eq!((u[0].input_tokens, u[0].output_tokens), (99, 5));
    })
}

#[test]
fn settings_recovery_and_strict_ipc() {
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![]);
        let ai = server.service(engine, dir);
        let mut value = json!(ai.settings().unwrap());
        value["future"] = json!(1);
        value["providers"][0]["future"] = json!(true);
        value.as_object_mut().unwrap().remove("effort");
        value["providers"][0]
            .as_object_mut()
            .unwrap()
            .remove("images");
        assert!(serde_json::from_value::<Settings>(value.clone()).is_err());
        std::fs::write(&ai.path, value.to_string()).unwrap();
        assert_eq!(ai.settings().unwrap().providers[0].base_url, server.url);
        let chat = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        std::fs::write(&ai.path, b"broken").unwrap();
        ai.configure(Settings::default()).unwrap();
        assert!(ai.usage(&chat).is_err());
        let backup = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .find(|e| e.file_name().to_string_lossy().starts_with("ai.json.bad-"))
            .unwrap();
        assert_eq!(std::fs::read(backup.path()).unwrap(), b"broken");
        assert_eq!(
            ai.settings().unwrap().providers[0].base_url,
            "https://api.anthropic.com"
        );
    })
}
#[test]
fn consent_cannot_be_forged_or_transferred() {
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![]);
        let ai = server.service(engine, dir);
        let mut s = ai.settings().unwrap();
        let old = s.providers[0].clone();
        s.providers[0].base_url = "https://example.invalid/v1".into();
        s.providers[0].consent_for = Some(s.providers[0].base_url.clone());
        ai.configure(s).unwrap();
        assert!(ai.vault.get(&old.target().unwrap()).unwrap().is_none());
        let p = ai.provider("anthropic").unwrap();
        assert!(p.consent().is_err());
        assert!(consent_notice(&p.endpoint().unwrap()).contains("https://example.invalid/v1"));
        ai.confirm_consent(&p).unwrap();
        let mut s = ai.settings().unwrap();
        s.providers[0].consent().unwrap();
        s.providers[0].consent_for = None;
        ai.configure(s.clone()).unwrap();
        assert!(ai.provider("anthropic").unwrap().consent().is_err());
        s.providers[0].base_url = "https://other.invalid".into();
        ai.configure(s.clone()).unwrap();
        assert!(ai.confirm_consent(&p).is_err());
        ai.set_key("anthropic", Some("fake".into())).unwrap();
        let target = s.providers.remove(0).target().unwrap();
        s.provider_id = "openai".into();
        ai.configure(s).unwrap();
        assert!(ai.vault.get(&target).unwrap().is_none());
    })
}

#[test]
fn empty_vault_ignores_environment() {
    // Isolate the fake environment from parallel tests and the parent process.
    if std::env::var_os("RECTO_MOCK_CHILD").is_none() {
        assert!(
            std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "ai::tests::empty_vault_ignores_environment"])
                .env("RECTO_MOCK_CHILD", "1")
                .env("ANTHROPIC_API_KEY", "fake")
                .status()
                .unwrap()
                .success()
        );
        return;
    }
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![done()]);
        let ai = server.service(engine, dir);
        ai.set_key("anthropic", None).unwrap();
        assert!(!ai.has_key("anthropic").unwrap());
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        assert_eq!(
            ai.send(id, "go".into(), Context::default(), Arc::new(|_| {}))
                .unwrap_err()
                .code,
            ErrorCode::AiNotConfigured
        );
        assert!(server.requests.try_recv().is_err());
        ai.set_key("anthropic", Some("fake".into())).unwrap();
        assert!(server.requests.try_recv().is_err());
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        until(&send(&ai, &id, "go").1, "done");
        assert!(server.take().credentials);
    })
}

#[test]
fn endpoint_change_and_post_redirect_do_not_forward_credentials() {
    with_engine(async |engine, dir| {
        let trap = TcpListener::bind("127.0.0.1:0").unwrap();
        let first = Mock::new(vec![format!(
            "HTTP/1.1 307 Redirect\r\nLocation: http://{}/\r\nContent-Length: 0\r\n\r\n",
            trap.local_addr().unwrap()
        )]);
        let second = Mock::new(vec![chat_reply(json!({"content":"ok"}), "stop")]);
        let ai = first.service(engine, dir);
        let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
        until(&send(&ai, &id, "redirect").1, "error");
        let post = first.take();
        assert!(post.request.starts_with("POST /v1/messages ") && post.credentials);
        trap.set_nonblocking(true).unwrap();
        assert!(trap.accept().is_err());
        let mut s = ai.settings().unwrap();
        s.providers[0].protocol = Protocol::OpenAi;
        ai.configure(s.clone()).unwrap();
        ai.set_key("anthropic", Some("mock".into())).unwrap();
        s.providers[0].base_url = second.url.clone();
        ai.configure(s).unwrap();
        let id = ai
            .start(None, "anthropic".into(), "local".into())
            .await
            .unwrap();
        assert!(second.requests.try_recv().is_err());
        until(&send(&ai, &id, "new").1, "done");
        assert!(!second.take().credentials);
    })
}

#[test]
fn close_and_reload_cancel_active_runs() {
    with_engine(async |engine, dir| {
        let waiting = format!(
            "HTTP/1.1 200 OK\r\nX-Wait: true\r\n\r\n{}",
            events(vec![block(0, json!({"type":"text","text":"wait"}))])
        );
        let server = Mock::new(vec![waiting; 2]);
        let ai = server.service(engine, dir);
        for reload in [false, true] {
            let id = ai.start(None, "anthropic".into(), "".into()).await.unwrap();
            let (run, rx) = send(&ai, &id, "hi");
            until(&rx, "textDelta");
            if reload {
                ai.reload().unwrap()
            } else {
                ai.close(&id).unwrap()
            }
            assert!(ai.usage(&id).is_err());
            assert!(ai.resolve(&run, "stale", true).is_err());
            assert_eq!(
                until(&rx, "done").last().unwrap()["stopReason"],
                "cancelled"
            );
            server.take();
            assert_eq!(server.take().request, "closed");
        }
    })
}

#[test]
fn selection_and_inline_budget() {
    assert_eq!(
        selection_text(&"é".repeat(21000), 8000).chars().count(),
        20000
    );
    assert!(selection_text(&"é".repeat(21000), 8000).ends_with("[truncated]"));
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![
            "HTTP/1.1 400 Bad\r\nContent-Length: 0\r\n\r\n".into(),
            done(),
            done(),
            chat_reply(json!({"content":"ok"}), "stop"),
        ]);
        let ai = server.service(engine, dir);
        let (doc, id) = open(&ai).await;
        until(&send(&ai, &id, "hi").1, "done");
        assert!(server.take().request.contains("count_tokens"));
        assert!(server.take().body.to_string().contains("Station 2"));
        let mut s = ai.settings().unwrap();
        s.inline_tokens = 1;
        s.providers.last_mut().unwrap().base_url = server.url.clone();
        s.providers.last_mut().unwrap().inline_tokens = Some(1);
        ai.configure(s).unwrap();
        for provider in ["anthropic", "custom"] {
            let id = ai
                .start(Some(doc.clone()), provider.into(), "local".into())
                .await
                .unwrap();
            until(&send(&ai, &id, "hi").1, "done");
            let req = server.take();
            assert!(!req.request.contains("count_tokens"));
            assert!(req.body.to_string().contains("<outline>"));
        }
        engine.close(doc).await.unwrap();
    })
}

#[test]
fn normalized_anchors_resolve_before_approval_and_cancel_on_reload() {
    with_engine(async |engine, dir| {
        let mut pdf = lopdf::Document::load(fixture()).unwrap();
        let page = pdf.get_pages()[&1];
        let content = String::from_utf8(pdf.get_page_content(page)).unwrap();
        assert!(content.contains("morning survey"));
        pdf.change_page_content(
            page,
            content
                .replace("morning survey", "morning  survey")
                .into_bytes(),
        )
        .unwrap();
        let path = dir.join("spaces.pdf");
        pdf.save(&path).unwrap();
        let server = Mock::new(vec![
            count(),
            reply(
                vec![
                    block(
                        0,
                        tool(
                            "bad",
                            "add_highlight",
                            json!({"page":1,"quote":"missing quote"}),
                        ),
                    ),
                    block(
                        1,
                        tool(
                            "good",
                            "add_highlight",
                            json!({"page":1,"quote":"morning survey"}),
                        ),
                    ),
                    block(
                        2,
                        tool(
                            "note",
                            "add_comment",
                            json!({"page":1,"text":"look","anchorQuote":"morning survey"}),
                        ),
                    ),
                ],
                "tool_use",
            ),
        ]);
        let ai = server.service(engine, dir);
        let doc = engine
            .open(path.to_string_lossy().into(), None)
            .await
            .unwrap()
            .doc_id;
        let id = ai
            .start(Some(doc.clone()), "anthropic".into(), "".into())
            .await
            .unwrap();
        let (run, rx) = send(&ai, &id, "quote");
        let events = until(&rx, "toolCall");
        assert!(
            events
                .iter()
                .any(|e| e["callId"] == "bad" && e["ok"] == false)
        );
        let call = events.last().unwrap();
        assert_eq!(call["callId"], "good");
        ai.resolve(&run, "good", true).unwrap();
        let events = until(&rx, "toolCall");
        assert!(events.iter().any(|e| e["kind"] == "edit"));
        let target = &events.last().unwrap()["target"];
        assert_eq!(target["text"], "look");
        assert_eq!(target["anchor"], call["target"]["anchor"]);
        ai.reload().unwrap();
        assert!(ai.resolve(&run, "note", true).is_err());
        assert_eq!(
            until(&rx, "done").last().unwrap()["stopReason"],
            "cancelled"
        );
        engine.close_document(doc, true).await.unwrap();
    })
}

#[test]
fn failed_count_uses_whole_prompt_estimate_and_compatible_default() {
    with_engine(async |engine, dir| {
        let server = Mock::new(vec![
            "HTTP/1.1 400 Bad\r\nContent-Length: 0\r\n\r\n".into(),
            done(),
            chat_reply(json!({"content":"ok"}), "stop"),
            chat_reply(json!({"content":"ok"}), "stop"),
        ]);
        let ai = server.service(engine, dir);
        let (doc, id) = open(&ai).await;
        let mut s = ai.settings().unwrap();
        let snapshot = engine.snapshot(doc.clone()).await.unwrap();
        let pdf = tools::Document {
            engine,
            id: &doc,
            info: snapshot,
        };
        let inline = pdf.context(100000).await.unwrap().unwrap();
        s.inline_tokens = (inline.chars().count() as u32 * 2).div_ceil(7) + 1;
        s.providers.last_mut().unwrap().base_url = server.url.clone();
        ai.configure(s.clone()).unwrap();
        until(&send(&ai, &id, "hi").1, "done");
        assert!(server.take().request.contains("count_tokens"));
        assert!(server.take().body.to_string().contains("<outline>"));
        for budget in [None, Some(100_000)] {
            s.providers.last_mut().unwrap().inline_tokens = budget;
            ai.configure(s.clone()).unwrap();
            let id = ai
                .start(Some(doc.clone()), "custom".into(), "local".into())
                .await
                .unwrap();
            until(
                &send_selection(&ai, &id, "hi", &"X".repeat(30_000)).1,
                "done",
            );
            let body = server.take().body.to_string();
            assert!(body.contains("[truncated]"));
            assert_eq!(body.contains("<outline>"), budget.is_none());
        }
        engine.close(doc).await.unwrap();
    })
}
