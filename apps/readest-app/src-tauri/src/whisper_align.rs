//! Transcribes parts of an audiobook on this device: `ffmpeg`, or on Android the
//! system's decoders, cut a span out of the recording and whisper.cpp's
//! `whisper-cli` writes down its words.

use crate::transfer_file::ensure_path_allowed;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Manager, Runtime};

/// Formats `whisper-cli` opens by itself. `ffmpeg` is needed for the others.
const WHISPER_FORMATS: [&str; 4] = ["wav", "mp3", "flac", "ogg"];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTranscript {
    json: String,
    /// What to add to the times in `json` to get times in the audio file.
    offset: f64,
}

/// Where Android puts the libraries of the app: the only place it may start a
/// program from, so `whisper-cli` is packaged as one.
#[cfg(any(target_os = "android", test))]
fn library_dir(maps: &str) -> Option<PathBuf> {
    maps.lines()
        .filter_map(|line| line.find('/').map(|at| &line[at..]))
        .find(|path| path.ends_with("/libreadestlib.so"))
        .and_then(|path| Path::new(path).parent().map(Path::to_path_buf))
}

#[cfg(target_os = "android")]
fn find_program(name: &str) -> Option<PathBuf> {
    let dir = library_dir(&std::fs::read_to_string("/proc/self/maps").ok()?)?;
    // Twice as fast on phones since about 2018, and no use on older ones.
    #[cfg(target_arch = "aarch64")]
    if std::arch::is_aarch64_feature_detected!("fp16")
        && std::arch::is_aarch64_feature_detected!("dotprod")
    {
        let fast = dir.join(format!("lib{name}-fp16.so"));
        if fast.is_file() {
            return Some(fast);
        }
    }
    Some(dir.join(format!("lib{name}.so"))).filter(|path| path.is_file())
}

/// A program next to the app's own executable, else on `PATH`.
#[cfg(not(target_os = "android"))]
fn find_program(name: &str) -> Option<PathBuf> {
    let file_name = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    let beside_app = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    beside_app
        .into_iter()
        .chain(
            std::env::var_os("PATH")
                .iter()
                .flat_map(std::env::split_paths),
        )
        .map(|dir| dir.join(&file_name))
        .find(|path| path.is_file())
}

fn find_whisper(binary_path: Option<String>) -> Option<PathBuf> {
    match binary_path.as_deref().map(str::trim) {
        Some(path) if !path.is_empty() => Some(PathBuf::from(path)).filter(|path| path.is_file()),
        _ => find_program("whisper-cli"),
    }
}

fn command(program: &Path) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn run(mut command: Command, name: &str) -> Result<(), String> {
    let output = command
        .output()
        .map_err(|e| format!("Failed to run {name}: {e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let last_lines: Vec<&str> = stderr.trim().lines().rev().take(3).collect();
    Err(format!(
        "{name} failed: {}",
        last_lines.into_iter().rev().collect::<Vec<_>>().join(" ")
    ))
}

/// A directory of its own for one transcription, removed when done.
struct WorkDir(PathBuf);

impl WorkDir {
    fn create<R: Runtime>(app: &AppHandle<R>) -> Result<Self, String> {
        // Not `std::env::temp_dir()`, which an Android app can't write to.
        let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
        Self::create_in(&cache)
    }

    fn create_in(parent: &Path) -> Result<Self, String> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let own = format!("readest-whisper-{}-", std::process::id());
        // Left by an app that was killed at work, which Android does a lot.
        for entry in std::fs::read_dir(parent).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("readest-whisper-") && !name.starts_with(&own) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
        let path = parent.join(format!("{own}{id}"));
        std::fs::create_dir_all(&path).map_err(|e| format!("Failed to create temp dir: {e}"))?;
        Ok(Self(path))
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(target_os = "android")]
fn cut_to_wav<R: Runtime>(
    app: &AppHandle<R>,
    audio: &Path,
    begin: f64,
    end: f64,
    wav: &Path,
) -> Result<(), String> {
    use tauri_plugin_native_tts::{CutAudioSpanRequest, NativeTtsExt};
    app.native_tts()
        .cut_audio_span(CutAudioSpanRequest {
            path: audio.to_path_buf(),
            begin: begin.max(0.0),
            end,
            wav: wav.to_path_buf(),
        })
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
fn cut_to_wav<R: Runtime>(
    _app: &AppHandle<R>,
    audio: &Path,
    begin: f64,
    end: f64,
    wav: &Path,
) -> Result<(), String> {
    let ffmpeg = find_program("ffmpeg")
        .ok_or_else(|| "ffmpeg is needed to read this audio format.".to_string())?;
    let mut cmd = command(&ffmpeg);
    cmd.args(["-y", "-nostdin", "-v", "error", "-ss"])
        .arg(format!("{:.3}", begin.max(0.0)))
        .arg("-t")
        .arg(format!("{:.3}", end - begin.max(0.0)))
        .arg("-i")
        .arg(audio)
        .args(["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"])
        .arg(wav);
    run(cmd, "ffmpeg")
}

/// Whether a WAV is a header and no more: a file can be shorter than it says.
/// whisper-cli fails on one.
fn is_empty_wav(wav: &Path) -> bool {
    std::fs::metadata(wav).is_ok_and(|meta| meta.len() < 200)
}

fn transcribe<R: Runtime>(
    app: &AppHandle<R>,
    whisper: &Path,
    model: &Path,
    audio: &Path,
    begin: f64,
    end: f64,
    language: &str,
) -> Result<AudioTranscript, String> {
    let dir = WorkDir::create(app)?;
    let wav = dir.0.join("audio.wav");
    let transcript = dir.0.join("transcript");
    let threads = std::thread::available_parallelism()
        .map_or(4, |n| n.get() / 2)
        .clamp(1, 8);

    let mut cmd = command(whisper);
    // One word per entry. The text is known, so the fastest decoding does.
    cmd.args(["-ml", "1", "-sow", "-bs", "1", "-bo", "1", "-oj", "-np"])
        .arg("-t")
        .arg(threads.to_string())
        .arg("-l")
        .arg(language)
        .arg("-m")
        .arg(model)
        .arg("-of")
        .arg(&transcript);

    let offset = match cut_to_wav(app, audio, begin, end, &wav) {
        Ok(()) if is_empty_wav(&wav) => {
            return Ok(AudioTranscript {
                json: r#"{"transcription":[]}"#.to_string(),
                offset: begin.max(0.0),
            });
        }
        Ok(()) => {
            cmd.arg("-f").arg(&wav);
            begin.max(0.0)
        }
        Err(error) => {
            let extension = audio
                .extension()
                .map(|ext| ext.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if !WHISPER_FORMATS.contains(&extension.as_str()) {
                return Err(error);
            }
            // Times count from the start of the file with an offset.
            cmd.arg("-ot")
                .arg(format!("{:.0}", begin.max(0.0) * 1000.0))
                .arg("-d")
                .arg(format!("{:.0}", (end - begin.max(0.0)) * 1000.0))
                .arg("-f")
                .arg(audio);
            0.0
        }
    };
    run(cmd, "whisper-cli")?;

    let json = std::fs::read(transcript.with_extension("json"))
        .map_err(|e| format!("Failed to read the transcript: {e}"))?;
    Ok(AudioTranscript {
        // A character cut in two between words is not valid UTF-8.
        json: String::from_utf8_lossy(&json).into_owned(),
        offset,
    })
}

/// Whether `whisper-cli` is there to transcribe with.
#[tauri::command]
pub fn whisper_available(binary_path: Option<String>) -> bool {
    find_whisper(binary_path).is_some()
}

/// Transcribes `[clip_begin, clip_end]` of an audio file, one word per entry.
#[tauri::command]
pub async fn align_audio_chapter_local<R: Runtime>(
    app: AppHandle<R>,
    audio_path: String,
    clip_begin: f64,
    clip_end: f64,
    model_path: String,
    binary_path: Option<String>,
    language: Option<String>,
) -> Result<AudioTranscript, String> {
    let audio = ensure_path_allowed(&app, &audio_path).map_err(|e| e.to_string())?;
    let model = PathBuf::from(model_path.trim());
    if !model.is_file() {
        return Err(format!("Whisper model not found: {}", model.display()));
    }
    let whisper = find_whisper(binary_path).ok_or_else(|| "whisper-cli not found.".to_string())?;
    let language = language
        .filter(|language| !language.trim().is_empty())
        .unwrap_or_else(|| "auto".to_string());
    tauri::async_runtime::spawn_blocking(move || {
        transcribe(
            &app, &whisper, &model, &audio, clip_begin, clip_end, &language,
        )
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/// Cuts `[clip_begin, clip_end]` out of an audio file as WAV, for a Whisper
/// server: a whole audiobook is more than one takes.
#[tauri::command]
pub async fn cut_audio_span<R: Runtime>(
    app: AppHandle<R>,
    audio_path: String,
    clip_begin: f64,
    clip_end: f64,
) -> Result<tauri::ipc::Response, String> {
    let audio = ensure_path_allowed(&app, &audio_path).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let dir = WorkDir::create(&app)?;
        let wav = dir.0.join("audio.wav");
        cut_to_wav(&app, &audio, clip_begin, clip_end, &wav)?;
        std::fs::read(&wav)
            .map(tauri::ipc::Response::new)
            .map_err(|e| format!("Failed to read the audio: {e}"))
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wav_of_only_a_header_is_empty() {
        let wav = std::env::temp_dir().join(format!("readest-empty-{}.wav", std::process::id()));
        for (bytes, empty) in [(44, true), (78, true), (44 + 3200, false)] {
            std::fs::write(&wav, vec![0; bytes]).unwrap();
            assert_eq!(is_empty_wav(&wav), empty, "{bytes} bytes");
        }
        std::fs::remove_file(&wav).unwrap();
    }

    #[test]
    fn a_configured_program_that_is_not_there_is_not_found() {
        assert!(find_whisper(Some("/nowhere/whisper-cli".into())).is_none());
        assert!(find_program("no-such-program-anywhere").is_none());
    }

    #[test]
    fn the_library_dir_is_where_the_app_was_loaded_from() {
        let maps = "7a10-7a20 r-xp 00000000 fe:00 12   /system/lib64/libc.so\n\
                    7b10-7b20 r-xp 00000000 fe:00 34   /data/app/~~x==/com.app-y==/lib/arm64/libreadestlib.so\n";
        assert_eq!(
            library_dir(maps),
            Some(PathBuf::from("/data/app/~~x==/com.app-y==/lib/arm64"))
        );
        assert_eq!(library_dir("7a10-7a20 rw-p 0 00:00 0 [heap]"), None);
    }

    #[test]
    fn the_work_dir_is_removed_when_done() {
        let parent = std::env::temp_dir().join(format!("readest-test-{}", std::process::id()));
        let left_behind = parent.join("readest-whisper-0-3");
        std::fs::create_dir_all(&left_behind).unwrap();
        let first = WorkDir::create_in(&parent).unwrap();
        let second = WorkDir::create_in(&parent).unwrap();
        assert!(!left_behind.exists());
        assert!(first.0.is_dir() && second.0.is_dir());
        let path = first.0.clone();
        drop(first);
        assert!(!path.exists());
        std::fs::remove_dir_all(&parent).unwrap();
    }
}
