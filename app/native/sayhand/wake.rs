//! Local wake-word gate. Only a completed command can reach a speech service.
use super::*;
use crate::audio::CHUNK;
use crate::keyword::Spotter;
use crate::level_meter::VOICE;
use crate::voice::is_voice;
use crate::ui::t;

// Frames from the existing 24 kHz microphone are 40 ms each.
const HISTORY: usize = 25;
const WAIT: usize = 6 * 25;
const LIMIT: usize = 30 * 25;
const PAUSE: usize = 25;
const VOWEL_TAIL: usize = 6;
const MIN_VOICE: usize = 4;

pub enum Event {
    Ready,
    Detected,
    Empty,
    TooLong,
    Command(Vec<i16>),
    Failed,
}

#[derive(Default)]
struct Command {
    samples: Vec<i16>,
    voiced: usize,
    quiet: usize,
    length: usize,
}

impl Command {
    fn push(&mut self, frame: &[i16]) {
        self.length += 1;
        // The last vowel may still be audible. Keep it for the beginning of a
        // connected phrase but require speech beyond it before sending anything.
        if self.length > VOWEL_TAIL && audio::peak(frame) >= VOICE && is_voice(frame) {
            self.voiced += 1;
            self.quiet = 0;
        } else {
            self.quiet += 1;
        }
        if self.voiced < MIN_VOICE && self.quiet >= VOWEL_TAIL {
            self.voiced = 0;
        }
        // A user may wait for feedback before speaking. Keep a short lead-in.
        if self.voiced == 0 && self.samples.len() >= VOWEL_TAIL * CHUNK {
            self.samples.drain(..self.samples.len() - (VOWEL_TAIL - 1) * CHUNK);
        }
        self.samples.extend_from_slice(frame);
    }

    fn done(&mut self) -> Option<Event> {
        if self.voiced >= MIN_VOICE && self.quiet >= PAUSE {
            Some(Event::Command(std::mem::take(&mut self.samples)))
        } else if self.voiced < MIN_VOICE && self.length >= WAIT {
            Some(Event::Empty)
        } else if self.length >= LIMIT {
            // Never act on the first part of a sentence that is still being spoken.
            Some(Event::TooLong)
        } else {
            None
        }
    }
}

#[derive(Default)]
struct Gate {
    recent: VecDeque<Vec<i16>>,
    command: Option<Command>,
}

impl Gate {
    fn feed(&mut self, frame: Vec<i16>, detect: impl FnOnce(&[i16]) -> Option<usize>) -> Option<Event> {
        if let Some(command) = &mut self.command {
            command.push(&frame);
            let end = command.done()?;
            self.command = None;
            return Some(end);
        }
        let ago = detect(&frame);
        if self.recent.len() == HISTORY {
            self.recent.pop_front();
        }
        self.recent.push_back(frame);
        // Decoding lags the microphone by several frames. Align with the
        // keyword timestamp so "Hey MoMo open..." keeps the first word.
        let keep = ago?.saturating_sub(1);
        let mut command = Command::default();
        let skip = self.recent.len().saturating_sub(keep);
        for frame in self.recent.drain(..).skip(skip) {
            command.push(&frame);
        }
        self.command = Some(command);
        Some(Event::Detected)
    }
}

pub(super) fn start(id: u64, mut audio: mpsc::UnboundedReceiver<Vec<i16>>, tx: mpsc::UnboundedSender<Ev>) {
    tokio::task::spawn_blocking(move || {
        let send = |event| tx.send(Ev::Wake(id, event)).is_ok();
        let Ok(mut spotter) = Spotter::new() else {
            send(Event::Failed);
            return;
        };
        let mut gate = Gate::default();
        send(Event::Ready);
        while let Some(frame) = audio.blocking_recv() {
            if audio.is_closed() || tx.is_closed() {
                break;
            }
            let Some(event) = gate.feed(frame, |samples| spotter.hear(samples)) else { continue };
            let finished = gate.command.is_none();
            if !send(event) {
                break;
            }
            if finished && spotter.reset().is_err() {
                send(Event::Failed);
                break;
            }
        }
    });
}

#[derive(Default)]
pub(super) struct Wake {
    pub(super) listening: Option<Instant>,
    pending: Option<AbortHandle>,
}

impl Wake {
    pub(super) fn cancel(&mut self) {
        self.listening = None;
        if let Some(job) = self.pending.take() {
            job.abort();
        }
    }
}

impl Drop for Wake {
    fn drop(&mut self) {
        self.cancel();
    }
}

impl Agent {
    pub(super) fn wake_enabled(&self) -> bool {
        self.cfg.audio.wake_word && !matches!(self.hearing, Hearing::Held(None))
    }

    pub(super) fn on_wake(&mut self, id: u64, event: Event) {
        if !self.wake_enabled() || self.quiet {
            return;
        }
        let Some(session) = self.session.as_mut().filter(|s| s.id == id) else { return };
        match event {
            Event::Ready => {
                session.up = true;
                self.no_trouble();
            }
            Event::Failed => {
                self.close_session("wake model");
                ui::note(t("唤醒模型加载失败，请重新打开 MoMo Go", "Wake model unavailable. Reopen MoMo Go."));
            }
            Event::Detected => {
                let now = Instant::now();
                self.wake.listening = (!self.listening() && now >= self.deaf_until).then_some(now);
            }
            Event::TooLong | Event::Empty => {
                if self.wake.listening.take().is_some() && matches!(event, Event::TooLong) {
                    ui::note(t("指令超过 30 秒，请重新唤醒", "Command exceeded 30 seconds. Say “Hey, MoMo” again."));
                }
            }
            Event::Command(samples) => {
                if let Some(since) = self.wake.listening.take() && !self.listening() && since >= self.deaf_until {
                    self.transcribe_command(samples, since);
                }
            }
        }
    }

    fn transcribe_command(&mut self, samples: Vec<i16>, since: Instant) {
        let (ledger, log, tx) = (self.ledger.clone(), self.log.clone(), self.tx.clone());
        // A confirmation that appeared while the user was speaking needs a later answer.
        let id = self.talk_begins_at(since, false, None, None);
        self.last_voice = Instant::now();
        let hearing = self.hearing.clone();
        let prompts = self.vision.prompts.clone();
        let task = tokio::spawn(async move {
            let listen = async {
                match hearing {
                    Hearing::Held(Some(by)) | Hearing::Open(by) => by.write_down(&samples, &ledger, &log).await.map_err(|_| ()),
                    Hearing::Always { live, key, http } => {
                        let listener = Listener {
                            line_url: at(&live.url, "live/sessions"), model: live, key, http, prompts, ledger, log, screen: None,
                        };
                        listener.command(samples).await
                    }
                    Hearing::Held(None) => Err(()),
                }
            };
            let result = match tokio::time::timeout(Duration::from_secs(60), listen).await {
                Ok(Ok(words)) if words.contains(char::is_alphanumeric) => Ok(words),
                Ok(Ok(_)) => Err(t("未听清指令，请重新唤醒", "No command heard. Say “Hey, MoMo” again.").into()),
                _ => Err(t("指令识别失败，请检查语音服务", "Voice command failed. Check the speech service.").into()),
            };
            // The regular speech queue handles confirmation, interruption and task ordering.
            let _ = tx.send(Ev::Written(id, result, None));
        });
        self.wake.pending = Some(task.abort_handle());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcriber::tests::speech;

    #[test]
    fn silence_does_not_wake_the_bundled_detector() {
        let mut spotter = Spotter::new().unwrap();
        for _ in 0..80 {
            assert_eq!(spotter.hear(&[0; CHUNK]), None);
        }
        spotter.reset().unwrap();
        assert_eq!(spotter.hear(&[0; CHUNK]), None);
    }

    #[test]
    fn a_continuous_command_keeps_its_start_but_not_earlier_conversation() {
        let mut gate = Gate::default();
        let voice = speech(0.04);
        for _ in 0..80 {
            assert!(gate.feed(vec![42; CHUNK], |_| None).is_none());
        }
        for _ in 0..10 {
            gate.feed(voice.clone(), |_| None);
        }
        assert!(matches!(gate.feed(voice.clone(), |_| Some(12)), Some(Event::Detected)));
        for _ in 0..PAUSE - 1 {
            assert!(gate.feed(vec![0; CHUNK], |_| unreachable!()).is_none());
        }
        let Some(Event::Command(samples)) = gate.feed(vec![0; CHUNK], |_| unreachable!()) else { panic!("missing command") };
        assert_eq!(&samples[..11 * CHUNK], voice.repeat(11));
        assert_eq!(samples.len(), (11 + PAUSE) * CHUNK);
        assert!(gate.feed(voice, |_| None).is_none());
    }

    #[test]
    fn a_wake_without_a_command_expires_and_unfinished_speech_is_discarded() {
        let mut gate = Gate::default();
        let voice = speech(0.04);
        for expected in [WAIT, LIMIT] {
            assert!(matches!(gate.feed(voice.clone(), |_| Some(1)), Some(Event::Detected)));
            for i in 0..expected - 1 {
                let frame = if expected == WAIT && i >= 8 { vec![0; CHUNK] } else { voice.clone() };
                assert!(gate.feed(frame, |_| unreachable!()).is_none());
            }
            let end = gate.feed(vec![0; CHUNK], |_| unreachable!());
            assert!(matches!((expected, end), (WAIT, Some(Event::Empty)) | (LIMIT, Some(Event::TooLong))));
        }
    }
}
