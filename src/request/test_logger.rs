//! Captures INFO log lines so tests can check the request and outcome lines.
//!
//! The `log` crate allows one logger per process and tests run in parallel, so every test that reads the lines
//! gives its endpoint a unique `_id` tag and only looks at lines that contain it.

use std::sync::{Mutex, Once};

static LINES: Mutex<Vec<(log::Level, String)>> = Mutex::new(Vec::new());
static INIT: Once = Once::new();

struct CaptureLogger;

impl log::Log for CaptureLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.level() <= log::Level::Info
    }

    fn log(&self, record: &log::Record<'_>) {
        if self.enabled(record.metadata()) {
            // Format before taking the lock: a lazily rendered tag can log a warn while it is formatted, which
            // re-enters this logger
            let line = record.args().to_string();
            LINES
                .lock()
                .expect("log capture lock poisoned")
                .push((record.level(), line));
        }
    }

    fn flush(&self) {}
}

/// Starts capturing INFO and above. Debug stays off so the other tests do not pay for formatting it.
pub fn init() {
    INIT.call_once(|| {
        log::set_logger(&CaptureLogger).expect("another logger was already registered");
        log::set_max_level(log::LevelFilter::Info);
    });
}

/// The INFO lines logged so far for the endpoint with this `_id` tag.
pub fn info_lines(id: &str) -> Vec<String> {
    let endpoint = format!("endpoint={id} ");
    LINES
        .lock()
        .expect("log capture lock poisoned")
        .iter()
        .filter(|(level, line)| *level == log::Level::Info && line.contains(&endpoint))
        .map(|(_, line)| line.clone())
        .collect()
}
