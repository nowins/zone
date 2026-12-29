// Count the real response bytes without copying PCM or exposing a new command.
#[tauri::command(rename = "music_decode_beat_window")]
async fn measure_beat_window(
    state: tauri::State<'_, music::MusicState>,
    track_id: String,
    known_version: Option<[u8; 16]>,
) -> Result<tauri::ipc::Response, String> {
    use tauri::ipc::{InvokeResponseBody, IpcResponse, Response};
    let reply = music::music_decode_beat_window(state, track_id, known_version).await?;
    let body = reply.body().map_err(|error| error.to_string())?;
    if let InvokeResponseBody::Raw(bytes) = &body {
        println!("@@zone {{\"beatBytes\":{}}}", bytes.len());
    }
    Ok(Response::new(body))
}

// Offline provider for the generated tracks. The slow variant exercises a
// real large Tauri reply racing destruction, without fetching a remote index.
#[tauri::command(rename = "request_lyrics_provider")]
async fn fixture_lyrics_provider(provider_id: String, url: String) -> Result<String, String> {
    if provider_id == "amll-ttml-db"
        && url.ends_with("/raw-lyrics-index.jsonl")
        && std::env::var_os("ZONE_QA_SLOW_LYRICS").is_some()
    {
        println!("@@zone {{\"fixture\":\"pending\"}}");
        tokio::time::sleep(std::time::Duration::from_millis(2200)).await;
        let mut result = "{\"metadata\":{},\"rawLyricFile\":\"empty.ttml\"}\n".repeat(40000);
        if std::env::var_os("ZONE_QA_VALID_INDEX").is_some() {
            result.push_str(r#"{"metadata":[["musicName",["Unrelated"]],["artists",["Fixture"]]],"rawLyricFile":"fixture.ttml"}"#);
        }
        println!("@@zone {{\"fixture\":\"reply\"}}");
        return Ok(result);
    }
    Err("离线测试".into())
}

// Only linked into the isolated console harness in .tmp. Never installed as
// a Tauri command. The driver stays alive after the last WebView disappears.
fn inspect_background(app: tauri::AppHandle) {
    use std::io::BufRead;
    use tauri::Listener;
    use serde_json::{json, Value};
    app.listen("zone-qa", |event| {
        if let Ok(payload) = serde_json::from_str::<Value>(event.payload()) {
            println!("@@zone {}", json!({"web": payload}));
        }
    });
    std::thread::spawn(move || {
        println!("@@zone {}", json!({"ready": true}));
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let input: Value = serde_json::from_str(&line).unwrap();
            let name = input["action"].as_str().unwrap();
            let host = app.state::<playback::Host>();
            let window = app.get_webview_window("main");
            let mut result = Value::Null;
            match name {
                "status" => {
                    let snapshot = host.snapshot();
                    result = json!({
                        "player": tauri::async_runtime::block_on(playback::music_transport_status(app.state())).unwrap(),
                        "timing": snapshot.map(|state| format!("{:?}", state.timing)),
                        "views": app.webview_windows().len(),
                        "attached": app.state::<tray::Tray>().attached(),
                        "canDetach": system_media::can_detach(),
                        "foreground": window.as_ref().and_then(|w| w.hwnd().ok()).is_some_and(|hwnd|
                            hwnd == unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }),
                        "visible": window.and_then(|w| w.is_visible().ok()),
                    });
                }
                "web" => {
                    if let Some(window) = window {
                        let task = json!({"nonce":input["nonce"], "operation":input["operation"],
                            "library": std::env::var("ZONE_QA_LIBRARY").unwrap(), "value":input["value"]});
                        let driver = if input["operation"] == "profile" {
                            include_str!("foreground.js")
                        } else {
                            include_str!("background.js")
                        };
                        result = json!(window.eval(&format!("({driver})({task})")).is_ok());
                    }
                }
                "tray" | "smtc" => {
                    let action = match input["operation"].as_str().unwrap() {
                        "toggle" => "toggle", "next" => "next", "previous" => "previous",
                        "play" => "play", "pause" => "pause", "seek" => "seek", _ => unreachable!(),
                    };
                    dispatch_transport(&app, action, input["value"].as_f64(), name == "tray");
                }
                "detach-listener" => {
                    let state = host.snapshot().unwrap();
                    result = json!(tauri::async_runtime::block_on(host.detach(
                        &state.key, &state.key, state.revision, || Ok(()))).is_ok());
                }
                "warm" => tray::activate(&app, false),
                "passive" => {
                    // Repaint our own window behind the user's work. Never
                    // switch foreground windows during repeated cold starts.
                    if let Some(window) = window {
                        use windows::Win32::UI::WindowsAndMessaging::{
                            SetWindowPos, HWND_BOTTOM, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
                        };
                        let (tx, rx) = std::sync::mpsc::sync_channel(1);
                        app.run_on_main_thread(move || {
                            // Keep Tao's visibility flags in sync. A raw
                            // SWP_SHOWWINDOW makes its next hide a no-op.
                            let shown = window.set_focusable(false).is_ok()
                                && window.show().is_ok()
                                && window.hwnd().is_ok_and(|hwnd| unsafe {
                                    SetWindowPos(hwnd, Some(HWND_BOTTOM), 0, 0, 0, 0,
                                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE).is_ok()
                                });
                            let _ = tx.send(shown);
                        }).unwrap();
                        result = json!(rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or(false));
                    }
                }
                "show" => show_main(&app),
                "hide" => { if let Some(window) = window { let _ = window.hide(); } }
                "quit" => { tray::quit(&app); return; }
                _ => unreachable!(),
            }
            println!("@@zone {}", json!({"nonce":input["nonce"],"result":result}));
        }
        tray::quit(&app);
    });
}

fn observe_document(webview: &tauri::Webview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller4;
    use windows::core::Interface;
    webview.with_webview(|view| {
        // SAFETY: read this document's controller on its UI thread.
        unsafe {
            let controller = view.controller().cast::<ICoreWebView2Controller4>().unwrap();
            let mut allowed = windows::core::BOOL::default();
            controller.AllowExternalDrop(&mut allowed).unwrap();
            assert!(!allowed.as_bool(), "external drop enabled");
        }
    }).unwrap();
    let script = include_str!("background.js");
    let _ = webview.eval(&format!("({script})({{operation:'observe'}})"));
}
