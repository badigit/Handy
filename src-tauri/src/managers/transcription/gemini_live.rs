//! Gemini Live transcription: audio goes to the service while it is being
//! recorded, so the text is ready moments after the recording stops.
//!
//! The protocol runs with automatic activity detection off: the recording
//! itself is the single turn, and `generationComplete` after `activityEnd`
//! marks the transcript as whole. Anything short of that is a failure, so the
//! caller transcribes the saved recording elsewhere instead of pasting a
//! partial text.

use std::sync::mpsc as std_mpsc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

use crate::settings::{AppSettings, CloudTranscribeProvider};

/// 100 ms of 16 kHz audio, the chunk size the service recommends.
const CHUNK_SAMPLES: usize = 1600;
/// Opening the connection and having the setup accepted.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// From the end of the recording to the whole transcript.
const FINAL_TIMEOUT: Duration = Duration::from_secs(6);
/// The caller's bound, covering a connection still opening when recording stops.
const RESULT_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_VOCABULARY: usize = 1000;

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

/// What one session needs, read from settings when the recording starts.
pub(super) struct Config {
    url: String,
    api_key: String,
    model: String,
    label: String,
    language_codes: Vec<String>,
    vocabulary: Vec<String>,
}

impl Config {
    pub(super) fn new(provider: &CloudTranscribeProvider, settings: &AppSettings) -> Self {
        Self {
            url: provider.base_url.trim().to_string(),
            api_key: provider.api_key.trim().to_string(),
            model: provider
                .model
                .trim()
                .trim_start_matches("models/")
                .to_string(),
            label: provider.label.clone(),
            language_codes: language_codes(&settings.selected_language),
            vocabulary: settings
                .custom_words
                .iter()
                .take(MAX_VOCABULARY)
                .cloned()
                .collect(),
        }
    }

    pub(super) fn label(&self) -> &str {
        &self.label
    }

    /// Whether the custom words go along as hints, so the finished text needs
    /// no fuzzy correction towards them.
    pub(super) fn words_prompted(&self) -> bool {
        !self.vocabulary.is_empty()
    }

    fn setup_message(&self) -> Value {
        json!({"setup": {
            "model": format!("models/{}", self.model),
            "generationConfig": {"responseModalities": ["TEXT"]},
            "inputAudioTranscription": {
                "languageCodes": self.language_codes,
                "customVocabulary": self.vocabulary,
            },
            "realtimeInputConfig": {"automaticActivityDetection": {"disabled": true}},
        }})
    }

    /// The key travels in the URL, which some transport errors quote.
    fn redact(&self, text: &str) -> String {
        if self.api_key.is_empty() {
            text.to_string()
        } else {
            text.replace(&self.api_key, "[REDACTED]")
        }
    }
}

/// An empty list lets the service detect the language.
fn language_codes(selected: &str) -> Vec<String> {
    let code = match selected {
        "de" => "de-DE",
        "en" => "en-US",
        "es" => "es-ES",
        "fr" => "fr-FR",
        "it" => "it-IT",
        "ja" => "ja-JP",
        "ko" => "ko-KR",
        "pl" => "pl-PL",
        "pt" => "pt-BR",
        "ru" => "ru-RU",
        "uk" => "uk-UA",
        _ => return Vec::new(),
    };
    vec![code.to_string()]
}

enum Input {
    Audio(Vec<f32>),
    Finish,
}

pub(super) enum Finished {
    Text(String),
    Failed(anyhow::Error),
    Cancelled,
}

/// One recording's session. Dropping it abandons the transcription and closes
/// the connection.
pub(super) struct Session {
    input: mpsc::UnboundedSender<Input>,
    result: std_mpsc::Receiver<Result<String>>,
    task: tauri::async_runtime::JoinHandle<()>,
    samples: usize,
}

impl Drop for Session {
    /// A cancelled or timed out session stops at once, rather than first
    /// uploading the audio still queued.
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Session {
    /// Connects in the background; audio fed meanwhile is queued, not lost.
    /// `preview` receives the finished and the still changing part of the text.
    pub(super) fn start(config: Config, preview: impl Fn(&str, &str) + Send + 'static) -> Self {
        let (input, commands) = mpsc::unbounded_channel();
        let (reply, result) = std_mpsc::channel();
        let task = tauri::async_runtime::spawn(async move {
            let _ = reply.send(run(config, commands, preview).await);
        });
        Self {
            input,
            result,
            task,
            samples: 0,
        }
    }

    pub(super) fn feed(&mut self, pcm: Vec<f32>) {
        self.samples += pcm.len();
        // A failed session is reported by `finish`.
        let _ = self.input.send(Input::Audio(pcm));
    }

    /// How many samples were fed, to compare with the recording's length.
    pub(super) fn samples(&self) -> usize {
        self.samples
    }

    pub(super) fn finish(self, cancelled: impl Fn() -> bool) -> Finished {
        let _ = self.input.send(Input::Finish);
        let deadline = Instant::now() + RESULT_TIMEOUT;
        loop {
            if cancelled() {
                return Finished::Cancelled;
            }
            match self.result.recv_timeout(Duration::from_millis(50)) {
                Ok(Ok(text)) => return Finished::Text(text),
                Ok(Err(e)) => return Finished::Failed(e),
                Err(std_mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
                Err(_) => return Finished::Failed(anyhow!("Gemini session did not answer")),
            }
        }
    }
}

/// Opens a connection and has the model and key accepted, for the settings'
/// connection test.
pub(super) fn check(config: Config) -> Result<()> {
    let (reply, result) = std_mpsc::channel();
    tauri::async_runtime::spawn(async move {
        let _ = reply.send(connect(&config).await.map(drop));
    });
    result
        .recv_timeout(RESULT_TIMEOUT)
        .map_err(|_| anyhow!("Gemini did not answer"))?
}

async fn connect(config: &Config) -> Result<Socket> {
    let open = async {
        let url = format!("{}?key={}", config.url, config.api_key);
        let (mut socket, _) = connect_async(url)
            .await
            .map_err(|e| anyhow!("Connection failed: {}", config.redact(&e.to_string())))?;
        send(&mut socket, config.setup_message()).await?;
        while next_event(&mut socket, config)
            .await?
            .get("setupComplete")
            .is_none()
        {}
        Ok(socket)
    };
    tokio::time::timeout(CONNECT_TIMEOUT, open)
        .await
        .map_err(|_| anyhow!("Gemini did not accept the connection in time"))?
}

async fn send(
    sink: &mut (impl Sink<Message, Error = WsError> + Unpin),
    value: Value,
) -> Result<()> {
    sink.send(Message::text(value.to_string()))
        .await
        .context("Failed to send to Gemini")
}

async fn send_audio(
    sink: &mut (impl Sink<Message, Error = WsError> + Unpin),
    pcm: &[f32],
) -> Result<()> {
    let bytes: Vec<u8> = pcm
        .iter()
        .flat_map(|s| ((s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16).to_le_bytes())
        .collect();
    send(
        sink,
        json!({"realtimeInput": {"audio": {
            "data": STANDARD.encode(bytes),
            "mimeType": "audio/pcm;rate=16000",
        }}}),
    )
    .await
}

/// The next server message. The service sends its JSON in binary frames too.
/// Cancel safe: it returns as soon as it has taken a message off the stream.
async fn next_event(
    source: &mut (impl Stream<Item = Result<Message, WsError>> + Unpin),
    config: &Config,
) -> Result<Value> {
    loop {
        let message = source
            .next()
            .await
            .ok_or_else(|| anyhow!("Gemini closed the connection"))?
            .map_err(|e| anyhow!("Connection lost: {}", config.redact(&e.to_string())))?;
        let parsed: serde_json::Result<Value> = match &message {
            Message::Text(text) => serde_json::from_slice(text.as_bytes()),
            Message::Binary(bytes) => serde_json::from_slice(bytes),
            Message::Close(frame) => {
                let reason = frame.as_ref().map(|f| f.reason.to_string());
                bail!(
                    "Gemini closed the connection: {}",
                    config.redact(&reason.unwrap_or_default())
                );
            }
            _ => continue,
        };
        let event = parsed.context("Gemini sent a message that is not JSON")?;
        if let Some(error) = event.get("error") {
            bail!(
                "Gemini refused the request: {}",
                config.redact(&error.to_string())
            );
        }
        return Ok(event);
    }
}

async fn run(
    config: Config,
    mut commands: mpsc::UnboundedReceiver<Input>,
    preview: impl Fn(&str, &str),
) -> Result<String> {
    let (mut sink, mut source) = connect(&config).await?.split();
    send(&mut sink, json!({"realtimeInput": {"activityStart": {}}})).await?;

    let mut pending: Vec<f32> = Vec::with_capacity(CHUNK_SAMPLES * 2);
    let mut text = String::new();
    let mut finishing = false;
    let deadline = tokio::time::sleep(FINAL_TIMEOUT);
    tokio::pin!(deadline);

    loop {
        tokio::select! {
            command = commands.recv() => match command {
                Some(Input::Audio(pcm)) => {
                    pending.extend(pcm);
                    if pending.len() >= CHUNK_SAMPLES {
                        send_audio(&mut sink, &pending).await?;
                        pending.clear();
                    }
                }
                Some(Input::Finish) => {
                    if !pending.is_empty() {
                        send_audio(&mut sink, &pending).await?;
                        pending.clear();
                    }
                    send(&mut sink, json!({"realtimeInput": {"activityEnd": {}}})).await?;
                    finishing = true;
                    deadline
                        .as_mut()
                        .reset(tokio::time::Instant::now() + FINAL_TIMEOUT);
                }
                None => bail!("Recording abandoned"),
            },
            event = next_event(&mut source, &config) => {
                let event = event?;
                let content = &event["serverContent"];
                if let Some(segment) = content["inputTranscription"]["text"].as_str() {
                    text.push_str(segment);
                    preview(&text, "");
                }
                if let Some(interim) = content["interimInputTranscription"]["text"].as_str() {
                    preview(&text, interim);
                }
                if finishing && content["generationComplete"].as_bool() == Some(true) {
                    break;
                }
            }
            _ = &mut deadline, if finishing => {
                bail!("Gemini did not finish the transcript in time")
            }
        }
    }

    let text = text.trim();
    if text.is_empty() {
        bail!("Gemini returned no transcription text");
    }
    Ok(text.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use tokio_tungstenite::tungstenite::{accept, WebSocket};

    const KEY: &str = "synthetic-gemini-key";

    fn config(url: String) -> Config {
        Config {
            url,
            api_key: KEY.into(),
            model: "test-model".into(),
            label: "Gemini".into(),
            language_codes: language_codes("ru"),
            vocabulary: vec!["Handy".into()],
        }
    }

    fn serve(
        script: impl FnOnce(&mut WebSocket<TcpStream>) + Send + 'static,
    ) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/live", listener.local_addr().unwrap());
        let worker = thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            script(&mut accept(socket).unwrap());
        });
        (url, worker)
    }

    fn receive(socket: &mut WebSocket<TcpStream>) -> Value {
        serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap()
    }

    fn reply(socket: &mut WebSocket<TcpStream>, value: Value) {
        let bytes = value.to_string().into_bytes();
        socket.send(Message::binary(bytes)).unwrap();
    }

    fn accept_setup(socket: &mut WebSocket<TcpStream>) {
        let setup = receive(socket);
        assert_eq!(setup["setup"]["model"], "models/test-model");
        let transcription = &setup["setup"]["inputAudioTranscription"];
        assert_eq!(transcription["languageCodes"][0], "ru-RU");
        assert_eq!(transcription["customVocabulary"][0], "Handy");
        reply(socket, json!({"setupComplete": {}}));
    }

    /// Reads up to `activityEnd` and returns how many audio bytes arrived.
    fn receive_recording(socket: &mut WebSocket<TcpStream>) -> usize {
        assert!(receive(socket)["realtimeInput"]["activityStart"].is_object());
        let mut bytes = 0;
        loop {
            let message = receive(socket);
            let input = &message["realtimeInput"];
            if input["activityEnd"].is_object() {
                return bytes;
            }
            let data = input["audio"]["data"].as_str().unwrap();
            bytes += STANDARD.decode(data).unwrap().len();
        }
    }

    #[test]
    fn streams_all_audio_and_returns_the_whole_transcript() {
        let (url, worker) = serve(|socket| {
            accept_setup(socket);
            assert_eq!(receive_recording(socket), 2 * 4 * 512);
            for content in [
                json!({"interimInputTranscription": {"text": "привет"}}),
                json!({"inputTranscription": {"text": "Привет,"}}),
                json!({"inputTranscription": {"text": " мир."}}),
                json!({"generationComplete": true}),
            ] {
                reply(socket, json!({"serverContent": content}));
            }
        });
        let previews = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&previews);
        let mut session = Session::start(config(url), move |done, changing| {
            seen.lock()
                .unwrap()
                .push((done.to_string(), changing.to_string()));
        });
        for _ in 0..4 {
            session.feed(vec![0.1; 512]);
        }
        assert_eq!(session.samples(), 4 * 512);
        match session.finish(|| false) {
            Finished::Text(text) => assert_eq!(text, "Привет, мир."),
            _ => panic!("expected a transcript"),
        }
        assert_eq!(
            previews.lock().unwrap()[0],
            (String::new(), "привет".into())
        );
        worker.join().unwrap();
    }

    #[test]
    fn a_partial_transcript_is_a_failure() {
        let (url, worker) = serve(|socket| {
            accept_setup(socket);
            receive_recording(socket);
            reply(
                socket,
                json!({"serverContent": {"inputTranscription": {"text": "Половина"}}}),
            );
            socket.close(None).unwrap();
            let _ = socket.flush();
        });
        let mut session = Session::start(config(url), |_, _| {});
        session.feed(vec![0.1; 512]);
        assert!(matches!(session.finish(|| false), Finished::Failed(_)));
        worker.join().unwrap();
    }

    #[test]
    fn a_refused_setup_reports_the_reason() {
        let (url, worker) = serve(|socket| {
            receive(socket);
            reply(socket, json!({"error": {"message": "model not found"}}));
        });
        let error = check(config(url)).unwrap_err();
        assert!(error.to_string().contains("model not found"));
        worker.join().unwrap();
    }

    #[test]
    fn dropping_a_session_closes_the_connection() {
        let (accepted, ready) = std::sync::mpsc::channel();
        let (url, worker) = serve(move |socket| {
            accept_setup(socket);
            assert!(receive(socket)["realtimeInput"]["activityStart"].is_object());
            accepted.send(()).unwrap();
            // The read timeout would fail this with `WouldBlock` otherwise.
            match socket.read() {
                Err(tokio_tungstenite::tungstenite::Error::Io(e)) => assert!(!matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                )),
                Err(_) => {}
                Ok(message) => panic!("unexpected message: {message:?}"),
            }
        });
        let session = Session::start(config(url), |_, _| {});
        ready.recv_timeout(Duration::from_secs(5)).unwrap();
        drop(session);
        worker.join().unwrap();
    }

    #[test]
    fn a_cancelled_session_reports_no_text() {
        let session = Session::start(config("ws://127.0.0.1:9".into()), |_, _| {});
        assert!(matches!(session.finish(|| true), Finished::Cancelled));
    }

    #[test]
    fn connection_errors_do_not_quote_the_key() {
        let error = check(config("ws://127.0.0.1:9".into())).unwrap_err();
        assert!(!format!("{error:#}").contains(KEY));
    }
}
