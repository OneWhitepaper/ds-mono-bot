//! Windows x64 bindings for the pinned sherpa-onnx 1.13.8 keyword spotter.
//! Only the detector thread owns these handles. Each stream starts its own clock.
use crate::audio::{CHUNK, RATE};
use crate::level_meter::VOICE;
use anyhow::{Context, Result, ensure};
use std::ffi::{CStr, CString, c_char, c_void};
use std::path::Path;

// C ABI of sherpa-onnx-sys 1.13.8, online_asr and kws (Apache-2.0, see NOTICE).
#[repr(C)]
#[derive(Default)]
struct Model {
    encoder: *const c_char,
    decoder: *const c_char,
    joiner: *const c_char,
    paraformer_encoder: *const c_char,
    paraformer_decoder: *const c_char,
    zipformer_ctc: *const c_char,
    tokens: *const c_char,
    num_threads: i32,
    provider: *const c_char,
    debug: i32,
    model_type: *const c_char,
    modeling_unit: *const c_char,
    bpe_vocab: *const c_char,
    tokens_buf: *const u8,
    tokens_buf_size: i32,
    nemo_ctc: *const c_char,
    tone_ctc: *const c_char,
}

#[repr(C)]
struct Config {
    sample_rate: i32,
    feature_dim: i32,
    model: Model,
    max_active_paths: i32,
    trailing_blanks: i32,
    score: f32,
    threshold: f32,
    file: *const c_char,
    keywords: *const c_char,
    size: i32,
}

#[repr(C)]
struct Hit {
    keyword: *const c_char,
    tokens: *const c_char,
    tokens_arr: *const *const c_char,
    count: i32,
    timestamps: *const f32,
    start_time: f32,
    json: *const c_char,
}

type Handle = *const c_void;

#[link(name = "sherpa-onnx-c-api", kind = "raw-dylib")]
unsafe extern "C" {
    fn SherpaOnnxCreateKeywordSpotter(config: *const Config) -> Handle;
    fn SherpaOnnxDestroyKeywordSpotter(spotter: Handle);
    fn SherpaOnnxCreateKeywordStream(spotter: Handle) -> Handle;
    fn SherpaOnnxDestroyOnlineStream(stream: Handle);
    fn SherpaOnnxOnlineStreamAcceptWaveform(stream: Handle, rate: i32, data: *const f32, length: i32);
    fn SherpaOnnxIsKeywordStreamReady(spotter: Handle, stream: Handle) -> i32;
    fn SherpaOnnxDecodeKeywordStream(spotter: Handle, stream: Handle);
    fn SherpaOnnxGetKeywordResult(spotter: Handle, stream: Handle) -> *const Hit;
    fn SherpaOnnxDestroyKeywordResult(hit: *const Hit);
}

// Mandarin tones and the English "mo" vowel. Similar phrases compete in
// decoding but must never wake the assistant.
const WORDS: &str = "h ēi m ō m ō @momo
h ēi m ò m ò @momo
h ēi m ó m ó @momo
h ēi m ō m o @momo
h ēi m ò m o @momo
h ēi m ōu m ōu @momo
h ēi m ò sh ēng @skip
h ēi m ù m ù @skip
h ēi m ā m ā @skip";

pub struct Spotter {
    model: Handle,
    stream: Handle,
    frames: usize,
    quiet: usize,
}

// Zipformer advances by 8 frames per decode. Once the model has seen 1.5 s of
// blanks it resets its token clock, but not the input clock. The final vowel
// is followed by two blanks and four frames of lookahead, so its age including
// the vowel itself is 7..=14 frames regardless of how long we were in standby.
fn vowel_age(frames: usize, seconds: f32) -> usize {
    const STRIDE: usize = 8;
    const MIN: usize = 7;
    let elapsed = frames.saturating_sub((seconds / 0.04).round() as usize);
    MIN + elapsed.saturating_sub(MIN) % STRIDE
}

impl Spotter {
    pub fn new() -> Result<Self> {
        let root = std::env::current_exe()?.parent().context("Missing application directory")?.to_owned();
        Self::load(&root)
    }

    fn load(root: &Path) -> Result<Self> {
        let path = |file: &str| -> Result<CString> {
            let path = root.join(file);
            ensure!(path.is_file(), "Missing wake model file {file}");
            Ok(CString::new(path.to_str().context("Invalid model path")?)?)
        };
        let encoder = path("encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx")?;
        let decoder = path("decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx")?;
        let joiner = path("joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx")?;
        let tokens = path("tokens.txt")?;
        let words = CString::new(WORDS)?;
        let config = Config {
            sample_rate: 16000, feature_dim: 80,
            model: Model {
                encoder: encoder.as_ptr(), decoder: decoder.as_ptr(), joiner: joiner.as_ptr(),
                tokens: tokens.as_ptr(), num_threads: 1, provider: c"cpu".as_ptr(), ..Model::default()
            },
            max_active_paths: 6, trailing_blanks: 1, score: 1.8, threshold: 0.22,
            file: std::ptr::null(), keywords: words.as_ptr(), size: WORDS.len() as i32,
        };
        // The C API copies all strings before returning.
        let model = unsafe { SherpaOnnxCreateKeywordSpotter(&config) };
        ensure!(!model.is_null(), "Could not load wake model");
        let mut result = Self { model, stream: std::ptr::null(), frames: 0, quiet: 0 };
        result.reset()?;
        Ok(result)
    }

    pub fn reset(&mut self) -> Result<()> {
        unsafe {
            if !self.stream.is_null() {
                SherpaOnnxDestroyOnlineStream(self.stream);
            }
            self.stream = SherpaOnnxCreateKeywordStream(self.model);
        }
        self.frames = 0;
        self.quiet = 0;
        ensure!(!self.stream.is_null(), "Could not start local wake detection");
        Ok(())
    }

    /// How many 40 ms frames have arrived since the final vowel started.
    pub fn hear(&mut self, audio: &[i16]) -> Option<usize> {
        // Let the decoder flush and reset during a pause, then skip idle inference.
        self.quiet = if crate::audio::peak(audio) < VOICE { self.quiet + 1 } else { 0 };
        if self.quiet > 60 {
            return None;
        }
        let mut samples = [0.0; CHUNK];
        for (out, &sample) in samples.iter_mut().zip(audio) {
            *out = sample as f32 / 32768.0;
        }
        self.frames += 1;
        unsafe {
            SherpaOnnxOnlineStreamAcceptWaveform(self.stream, RATE as i32, samples.as_ptr(), CHUNK as i32);
            while SherpaOnnxIsKeywordStreamReady(self.model, self.stream) != 0 {
                SherpaOnnxDecodeKeywordStream(self.model, self.stream);
                let result = SherpaOnnxGetKeywordResult(self.model, self.stream);
                let hit = result.as_ref()?;
                let matched = !hit.keyword.is_null() && CStr::from_ptr(hit.keyword) == c"momo";
                let end = if matched && hit.count == 6 && !hit.timestamps.is_null() {
                    Some(hit.start_time + *hit.timestamps.add(5))
                } else {
                    None
                };
                SherpaOnnxDestroyKeywordResult(result);
                if let Some(seconds) = end {
                    return Some(vowel_age(self.frames, seconds));
                }
            }
        }
        None
    }
}

#[test]
fn standby_resets_do_not_add_earlier_audio_to_a_command() {
    for age in 7..=14 {
        assert_eq!(vowel_age(51 + age, 2.04), age);
        assert_eq!(vowel_age(51 + age + 40, 2.04), age);
        assert_eq!(vowel_age(51 + age + 2480, 2.04), age);
    }
}

impl Drop for Spotter {
    fn drop(&mut self) {
        unsafe {
            if !self.stream.is_null() {
                SherpaOnnxDestroyOnlineStream(self.stream);
            }
            SherpaOnnxDestroyKeywordSpotter(self.model);
        }
    }
}
