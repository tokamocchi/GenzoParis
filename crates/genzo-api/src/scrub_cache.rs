//! ライブラリの動画のスクラブ表示（VID-05）の作り置き: 動画ごとに、長さを [`SCRUB_SLOTS`] 等分した区間の
//! フレーム（長辺 320 の JPEG）をディスクに作っておき、カーソルを動かしている間は ffmpeg を呼ばずに出す。
//!
//! - **作るきっかけ**: 画面がカーソルを載せた動画の状況を頼んだとき（[`Core::video_scrub_status`]）。取り込んだ
//!   ときに全部の動画の分は作らない（4K・数分の動画では 1 本に数十秒かかるため。2026-11-30 の計測）。
//! - **少しずつ育てる**: まず [`SCRUB_COARSE_SLOTS`] 枚（長さをほぼ等分に見渡せる番号）を、ffmpeg を並べて作る（数秒）。
//!   続けて残りを、少ない並びで 1 枚ずつ作る。その途中でほかの動画を頼まれたら、そちらの粗い分を先にする（作った
//!   分はディスクに残るので、後で続きから作る）。
//! - **取り出し方**: 区間の真ん中の時刻の手前のキーフレームを、キーフレームだけをデコードして取り出す（genzo-media
//!   の [`FrameExtract`]。時刻はキーフレームの間隔だけずれる。途中のフレームをデコードしない分だけ速い）。色は
//!   取り込み前のスクラブ表示・サムネイルと同じく変換しない（BT.709 の動画を sRGB とみなす）。
//! - **置き場所**: データのフォルダの `video-scrub/<ファイルの ID>-<キー>/<番号>.jpg`。キーはキャッシュの世代・
//!   ファイル・リビジョン・形式の版から決める（[`scrub_key`]。元のファイルの内容が変わると使われなくなる）。
//!   1 枚ずつ一時ファイルに書いて名前を変える（途中で終わっても壊れた画像を使わない）。
//! - **上限**: 合わせて [`SCRUB_CACHE_CAPACITY_BYTES`] を超えたら、最後に使った日時（フォルダの中の `used` の
//!   更新日時。状況を頼まれたときに今にする）の古い動画のものから消す。キャッシュの回収
//!   （[`Core::collect_cache_garbage`]）で、今のキーでないもの（カタログにない・内容が変わったファイルのもの）も
//!   消す。元の動画は読むだけで、変えない（DATA-01）。
//! - ffmpeg は、再生用のファイル・取り込み前のスクラブ表示と同じく、本体の子プロセスとして動かす（決定事項ログ
//!   No.117 の例外と同じ扱い）。作るのは専用のスレッド（`genzo-scrub`）で、頼まれた分がなくなったら終わる。
//!   カタログを閉じたら、作っている途中の 1 枚が終わったところでやめる。

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant, SystemTime};

use genzo_media::{FfmpegTools, FrameExtract, decode_image_bytes, render_cache_jpeg};
use genzo_model::{FileId, VariantId};
use genzo_worker::Lane;
use parking_lot::Mutex;

use crate::core::{Core, Inner};
use crate::error::ApiError;
use crate::previews::refresh_variant_file;
use crate::types::VideoScrubStatus;
use crate::video_frames::{SCRUB_SPEC, located_video, tools};

/// 動画の長さを等分する数（**仮置き**: 60。画面の 1 本のサムネイルの幅で、ほぼ 2〜5 画素ごとに 1 枚）。
pub const SCRUB_SLOTS: u32 = 60;

/// 最初に作る、粗い分の数（**仮置き**: 10。[`SCRUB_SLOTS`] を割り切れる数。等分した区間の真ん中）。
pub const SCRUB_COARSE_SLOTS: u32 = 10;

/// 作り置きのフォルダの名前（データのフォルダの中）。
pub const SCRUB_CACHE_DIR: &str = "video-scrub";

/// 作り置きの合計の上限（バイト。**仮置き**: 1GB（10 進）。1 本で約 1MB（長辺 320 の JPEG が 60 枚）の見込みで、
/// 約 1,000 本分。容量の予算（SCL-08）に足す）。
pub const SCRUB_CACHE_CAPACITY_BYTES: u64 = 1_000_000_000;

/// 形式の版（作り方を変えたら上げる。キーの材料）。
const SCRUB_FORMAT_VERSION: u32 = 1;

/// 頼まれて待っている動画の数の上限（**仮置き**: 8。超えたら古い頼みから捨てる。画面が頼み直す）。
const MAX_QUEUED: usize = 8;

/// 残りの分（細かい分）を作るときに並べる ffmpeg の数（**仮置き**: 2。裏で動くので控えめにする）。
const FINE_PARALLEL: usize = 2;

/// 「使った」の記録を書き直す間隔（**仮置き**: 60 秒。カーソルを載せるたびに書かない）。
const TOUCH_INTERVAL: Duration = Duration::from_secs(60);

/// 使った日時の記録のファイルの名前（作り置きのフォルダの中）。
const USED_FILE: &str = "used";

/// 一時ファイルの名前の連番。
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// 粗い分を作るときに並べる ffmpeg の数（**仮置き**: 論理 CPU の数の半分。2〜10）。
fn coarse_parallel() -> usize {
    std::thread::available_parallelism()
        .map_or(2, |n| n.get() / 2)
        .clamp(2, SCRUB_COARSE_SLOTS as usize)
}

/// 作り置きのキー（16 進数 32 文字）。キャッシュの世代・ファイル・リビジョン・形式の版・等分の数・大きさから
/// 決まる。
pub(crate) fn scrub_key(generation: &str, file_id: FileId, revision: u32) -> String {
    let mut h = blake3::Hasher::new();
    h.update(b"genzo.video.scrub.v1\0");
    h.update(generation.as_bytes());
    h.update(b"\0");
    h.update(&file_id.get().to_le_bytes());
    h.update(&revision.to_le_bytes());
    h.update(&SCRUB_FORMAT_VERSION.to_le_bytes());
    h.update(&SCRUB_SLOTS.to_le_bytes());
    h.update(&SCRUB_SPEC.long_edge.to_le_bytes());
    let hex = h.finalize().to_hex();
    hex[..32].to_owned()
}

/// 区間の `slot` 番目の時刻（秒。区間の真ん中）。
pub(crate) fn slot_position_s(duration_s: f64, slot: u32) -> f64 {
    duration_s * (f64::from(slot) + 0.5) / f64::from(SCRUB_SLOTS)
}

/// 粗い分の番号（[`SCRUB_COARSE_SLOTS`] 等分した区間の真ん中のすぐ後ろの番号。粗い分だけで、長さをほぼ等分に
/// 見渡せる）。
pub(crate) fn coarse_slots() -> impl Iterator<Item = u32> {
    let step = SCRUB_SLOTS / SCRUB_COARSE_SLOTS;
    (0..SCRUB_COARSE_SLOTS).map(move |k| k * step + step / 2)
}

/// 作り置きのフォルダの名前（`<ファイルの ID>-<キー>`）。
fn dir_name(file_id: FileId, key: &str) -> String {
    format!("{}-{key}", file_id.get())
}

/// フォルダの名前を読む（形が違えば `None`。ほかのファイルを消さない）。
fn parse_dir_name(name: &str) -> Option<(FileId, String)> {
    let (id, key) = name.split_once('-')?;
    let id: i64 = id.parse().ok().filter(|n| *n > 0)?;
    (key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| (FileId::new(id), key.to_owned()))
}

/// フレームのファイルの名前（`00.jpg` 〜 `59.jpg`）。
fn frame_name(slot: u32) -> String {
    format!("{slot:02}.jpg")
}

/// フォルダにあるフレームの番号（ビットの並び）。
fn ready_slots_on_disk(dir: &Path) -> u64 {
    let mut ready = 0u64;
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    for e in entries.flatten() {
        let name = e.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(stem) = name.strip_suffix(".jpg") else {
            continue;
        };
        if stem.len() == 2
            && let Ok(slot) = stem.parse::<u32>()
            && slot < SCRUB_SLOTS
        {
            ready |= 1 << slot;
        }
    }
    ready
}

fn all_ready() -> u64 {
    (1u64 << SCRUB_SLOTS) - 1
}

/// 1 本の動画の作り置きの状態。
#[derive(Debug, Clone)]
struct Strip {
    key: String,
    /// 作ったフレーム（ビットの並び）。
    ready: u64,
    /// 作れない理由（作るのをやめた）。
    error: Option<String>,
    /// `error` が、元のファイルに届かなかったこと（取り外せるドライブ・NAS が一時的に見えないなど）によるものか。
    /// それなら、状況の頼みで元のファイルを照合できたときに消して作り直す（[`retry_if_source_found`]）。
    source_error: bool,
    /// 最後に「使った」を記録した時刻。
    touched: Option<Instant>,
}

/// 作る頼み。
#[derive(Debug, Clone)]
struct Task {
    variant_id: VariantId,
    file_id: FileId,
}

/// 作り置きの状態（[`Inner`] の `scrub_strips`）。
#[derive(Debug, Default)]
pub(crate) struct StripState {
    /// フォルダ（データのフォルダの `video-scrub`）。
    dir: PathBuf,
    strips: HashMap<FileId, Strip>,
    /// 頼まれた動画（新しい頼みを前に置く）。
    queue: VecDeque<Task>,
    /// 作っている動画（作るスレッドが動いていれば `Some`）。
    current: Option<FileId>,
    running: bool,
}

impl StripState {
    pub(crate) fn open(data_dir: &Path) -> Self {
        Self {
            dir: data_dir.join(SCRUB_CACHE_DIR),
            ..Self::default()
        }
    }

    fn strip_dir(&self, file_id: FileId, key: &str) -> PathBuf {
        self.dir.join(dir_name(file_id, key))
    }
}

/// 粗い分の作成を待っているか（細かい分を作っている途中で、こちらを先にする）。
fn coarse_waiting(state: &StripState) -> bool {
    state.queue.iter().any(|t| {
        state.strips.get(&t.file_id).is_none_or(|s| {
            s.error.is_none() && coarse_slots().any(|slot| s.ready & (1 << slot) == 0)
        })
    })
}

/// 1 枚作って、フォルダに置く。
fn write_frame(
    tools: &FfmpegTools,
    path: &Path,
    probe: &genzo_media::VideoProbe,
    duration_s: f64,
    slot: u32,
    dir: &Path,
) -> Result<(), ApiError> {
    let how = FrameExtract {
        max_edge: Some(SCRUB_SPEC.long_edge),
        keyframe_only: true,
    };
    let mut png = tools
        .extract_frame_png_with(path, probe, slot_position_s(duration_s, slot), how)
        .map_err(ApiError::from)?;
    if png.is_empty() {
        // 手前にキーフレームのない位置（先頭のキーフレームの時刻が 0 でないなど）: 先頭で試し直す。
        png = tools
            .extract_frame_png_with(path, probe, 0.0, how)
            .map_err(ApiError::from)?;
    }
    if png.is_empty() {
        return Err(ApiError::InvalidArgument(
            "動画からフレームを取り出せません".to_owned(),
        ));
    }
    let pixels = decode_image_bytes(&png).map_err(ApiError::from)?.pixels;
    let srgb = genzo_color::IccProfile::standard(genzo_color::StandardProfile::Srgb)
        .map_err(|e| ApiError::Internal(format!("sRGB のプロファイルを作れません: {e}")))?;
    let jpeg = render_cache_jpeg(&pixels, &srgb, genzo_model::Orientation::Normal, SCRUB_SPEC)
        .map_err(ApiError::from)?
        .bytes;
    let temp = dir.join(format!(
        ".{slot:02}.{}.{}.tmp",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let target = dir.join(frame_name(slot));
    fs::write(&temp, &jpeg)
        .and_then(|()| fs::rename(&temp, &target))
        .map_err(|e| {
            let _ = fs::remove_file(&temp);
            ApiError::io(&target, e)
        })
}

/// 使った日時を記録する（`used` の更新日時を今にする。なければ作る。失敗しても使える）。
fn touch_used(dir: &Path) {
    let path = dir.join(USED_FILE);
    if let Ok(f) = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
    {
        let _ = f.set_modified(SystemTime::now());
    }
}

/// 作り置きのフォルダの一覧（ファイルの ID・キー・パス・合計の大きさ・最後に使った日時）。
struct StripDir {
    file_id: FileId,
    key: String,
    path: PathBuf,
    bytes: u64,
    used: SystemTime,
}

fn scan_dirs(root: &Path) -> Vec<StripDir> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    for e in entries.flatten() {
        let Some((file_id, key)) = e.file_name().to_str().and_then(parse_dir_name) else {
            continue;
        };
        let path = e.path();
        if !path.is_dir() {
            continue;
        }
        let mut bytes = 0;
        let mut newest = SystemTime::UNIX_EPOCH;
        if let Ok(files) = fs::read_dir(&path) {
            for f in files.flatten() {
                if let Ok(m) = f.metadata() {
                    bytes += m.len();
                    if let Ok(t) = m.modified() {
                        newest = newest.max(t);
                    }
                }
            }
        }
        dirs.push(StripDir {
            file_id,
            key,
            path,
            bytes,
            used: newest,
        });
    }
    dirs
}

/// 上限を超えた分を、最後に使った日時の古いものから消す（`keep` のファイルの作り置きは消さない。作っている
/// 途中のもの）。消した数を返す。
fn evict(root: &Path, capacity: u64, keep: Option<FileId>) -> u64 {
    let mut dirs = scan_dirs(root);
    let mut total: u64 = dirs.iter().map(|d| d.bytes).sum();
    if total <= capacity {
        return 0;
    }
    dirs.sort_by_key(|d| d.used);
    let mut removed = 0;
    for d in dirs {
        if total <= capacity {
            break;
        }
        if keep == Some(d.file_id) {
            continue;
        }
        if fs::remove_dir_all(&d.path).is_ok() {
            total = total.saturating_sub(d.bytes);
            removed += 1;
        }
    }
    removed
}

/// 作れない理由を、その内容（キー）の作り置きにだけ覚える（今の作り置きのキーが違えば何もしない）。
/// `from_source` は、元のファイルに届かなかったことによる失敗か（[`Strip::source_error`]）。
fn record_failure(
    state: &mut StripState,
    file_id: FileId,
    key: &str,
    message: String,
    from_source: bool,
) {
    if let Some(s) = state.strips.get_mut(&file_id)
        && s.key == key
    {
        s.error = Some(message);
        s.source_error = from_source;
    }
}

/// 元のファイルを照合できたとき: 元のファイルに届かなかったことによる失敗なら、消して作り直せるようにする
/// （ドライブ・NAS が戻った。内容は変わっていないのでキーは同じ）。それ以外の失敗（動画を読めないなど）は
/// 残す。
fn retry_if_source_found(strip: &mut Strip) {
    if strip.source_error {
        strip.error = None;
        strip.source_error = false;
    }
}

/// 1 本の動画の作り置きを、残りの分だけ作る。粗い分を作った後、ほかの動画の粗い分を待っていれば、続きを後回しに
/// する（`true` を返す。頼みの列の後ろに戻す）。
fn build(inner: &Arc<Inner>, task: &Task) -> bool {
    // 作れない理由は、作っていた内容（キー）の作り置きにだけ覚える。作っている途中に元のファイルが置き換えられ、
    // 状況の頼みで新しい内容のキーに替わっていたら、古い内容の失敗を新しいほうに付けない。
    let fail_with = |key: &str, message: String, from_source: bool| {
        record_failure(
            &mut inner.scrub_strips.lock(),
            task.file_id,
            key,
            message,
            from_source,
        );
    };
    let fail = |key: &str, message: String| fail_with(key, message, false);
    // ファイルを照合する前の失敗は、頼まれたときのキーのものとする。
    let requested = inner
        .scrub_strips
        .lock()
        .strips
        .get(&task.file_id)
        .map(|s| s.key.clone())
        .unwrap_or_default();
    let tools = match tools(inner) {
        Ok(t) => t,
        Err(e) => {
            fail(&requested, e.to_string());
            return false;
        }
    };
    let (file, path) = match located_video(inner, task.variant_id) {
        Ok(v) => v,
        Err(e) => {
            // 元のファイルに届かない（見つからない・確かめられない）: ドライブが戻れば作り直す。
            fail_with(&requested, e.to_string(), true);
            return false;
        }
    };
    let key = scrub_key(&inner.cache_generation, file.file_id, file.revision);
    let (dir, mut ready) = {
        let mut st = inner.scrub_strips.lock();
        let dir = st.strip_dir(file.file_id, &key);
        let entry = st.strips.entry(file.file_id).or_insert_with(|| Strip {
            key: key.clone(),
            ready: 0,
            error: None,
            source_error: false,
            touched: None,
        });
        if entry.key != key {
            // 内容が変わっていた（状況を頼まれた後に、ディスクと照らし合わせて分かった）。
            *entry = Strip {
                key: key.clone(),
                ready: ready_slots_on_disk(&dir),
                error: None,
                source_error: false,
                touched: None,
            };
        }
        (dir, entry.ready)
    };
    if ready == all_ready() {
        return false;
    }
    let probe = match tools.probe(&path) {
        Ok(p) => p,
        Err(e) => {
            fail(&key, ApiError::from(e).to_string());
            return false;
        }
    };
    let Some(duration_s) = probe
        .metadata
        .duration_s
        .filter(|d| d.is_finite() && *d > 0.0)
    else {
        fail(
            &key,
            "動画の長さが分からないため、スクラブ表示を作れません".to_owned(),
        );
        return false;
    };
    if let Err(e) = fs::create_dir_all(&dir) {
        fail(&key, ApiError::io(&dir, e).to_string());
        return false;
    }
    touch_used(&dir);

    // 1. 粗い分（並べて）。2. 残り（控えめに。ほかの動画の粗い分を待っていれば後回し）。
    let coarse: Vec<u32> = coarse_slots().filter(|s| ready & (1 << s) == 0).collect();
    let fine: Vec<u32> = (0..SCRUB_SLOTS)
        .filter(|s| ready & (1 << s) == 0 && !coarse.contains(s))
        .collect();
    for (slots, parallel, yields) in [
        (coarse, coarse_parallel(), false),
        (fine, FINE_PARALLEL, true),
    ] {
        if slots.is_empty() {
            continue;
        }
        let next = AtomicUsize::new(0);
        let deferred = std::sync::atomic::AtomicBool::new(false);
        let failed: Mutex<Option<String>> = Mutex::new(None);
        std::thread::scope(|scope| {
            for _ in 0..parallel.min(slots.len()) {
                scope.spawn(|| {
                    loop {
                        if inner.check_open().is_err() || failed.lock().is_some() {
                            return;
                        }
                        if yields && coarse_waiting(&inner.scrub_strips.lock()) {
                            deferred.store(true, Ordering::SeqCst);
                            return;
                        }
                        let i = next.fetch_add(1, Ordering::SeqCst);
                        let Some(&slot) = slots.get(i) else { return };
                        match write_frame(&tools, &path, &probe, duration_s, slot, &dir) {
                            Ok(()) => {
                                let mut st = inner.scrub_strips.lock();
                                if let Some(s) = st.strips.get_mut(&file.file_id)
                                    && s.key == key
                                {
                                    s.ready |= 1 << slot;
                                }
                            }
                            Err(e) => {
                                *failed.lock() = Some(e.to_string());
                                return;
                            }
                        }
                    }
                });
            }
        });
        if let Some(message) = failed.into_inner() {
            tracing::debug!(%message, file_id = file.file_id.get(), "スクラブ表示の作り置きをやめる");
            fail(&key, message);
            return false;
        }
        if inner.check_open().is_err() {
            return false;
        }
        if deferred.load(Ordering::SeqCst) {
            return true;
        }
        ready = inner
            .scrub_strips
            .lock()
            .strips
            .get(&file.file_id)
            .map_or(0, |s| s.ready);
    }
    if ready == all_ready() {
        let root = inner.scrub_strips.lock().dir.clone();
        let removed = evict(&root, SCRUB_CACHE_CAPACITY_BYTES, Some(file.file_id));
        if removed > 0 {
            // 消したものを覚えている状態から外す（次に頼まれたらディスクを見直す）。
            let alive: HashSet<String> = scan_dirs(&root).into_iter().map(|d| d.key).collect();
            inner
                .scrub_strips
                .lock()
                .strips
                .retain(|_, s| alive.contains(&s.key));
        }
    }
    false
}

/// 作るスレッド: 頼みの列がなくなるまで、新しい頼みから作る。
fn run(weak: Weak<Inner>) {
    loop {
        let Some(inner) = weak.upgrade() else { return };
        let task = {
            let mut st = inner.scrub_strips.lock();
            let next = if inner.check_open().is_ok() {
                st.queue.pop_front()
            } else {
                st.queue.clear();
                None
            };
            match next {
                Some(t) => {
                    st.current = Some(t.file_id);
                    t
                }
                None => {
                    st.current = None;
                    st.running = false;
                    return;
                }
            }
        };
        let deferred = build(&inner, &task);
        let mut st = inner.scrub_strips.lock();
        st.current = None;
        if deferred && !st.queue.iter().any(|t| t.file_id == task.file_id) {
            st.queue.push_back(task);
        }
    }
}

/// 頼みの列に置き（新しい頼みを前に）、作るスレッドが動いていなければ動かす。
fn enqueue(inner: &Arc<Inner>, task: Task) {
    let mut st = inner.scrub_strips.lock();
    if st.current == Some(task.file_id) {
        return;
    }
    st.queue.retain(|t| t.file_id != task.file_id);
    st.queue.push_front(task);
    st.queue.truncate(MAX_QUEUED);
    if !st.running {
        st.running = true;
        let weak = Arc::downgrade(inner);
        let spawned = std::thread::Builder::new()
            .name("genzo-scrub".to_owned())
            .spawn(move || run(weak));
        if let Err(e) = spawned {
            tracing::warn!(error = %e, "スクラブ表示の作り置きのスレッドを起動できない");
            st.running = false;
        }
    }
}

/// キャッシュの回収（[`Core::collect_cache_garbage`]）の作り置きの分: 今のキーでないもの（カタログにない
/// ファイル・内容が変わったファイル・世代の違うもの）と、上限を超えた分を消す。作っている途中の動画のものは
/// 消さない。消した数を返す。
pub(crate) fn collect_garbage(inner: &Inner) -> Result<u64, ApiError> {
    let root = inner.scrub_strips.lock().dir.clone();
    let dirs = scan_dirs(&root);
    if dirs.is_empty() {
        return Ok(0);
    }
    let keys: HashSet<(FileId, String)> = inner.with_catalog_api(|c| {
        let ids: HashSet<FileId> = dirs.iter().map(|d| d.file_id).collect();
        let mut keys = HashSet::new();
        for id in ids {
            match c.file(id) {
                Ok(rec) => {
                    keys.insert((id, scrub_key(&inner.cache_generation, id, rec.revision)));
                }
                Err(genzo_catalog::CatalogError::NotFound(_)) => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(keys)
    })?;
    // 消している間は作り置きの状態のロックを持つ（作るスレッドが、消している途中に別の動画を作り始めない。
    // 作っている途中の動画のものは、どちらの段階でも消さない）。回収はアイドル時のジョブなので、その間の
    // 状況の頼みが少し待つのは許す。
    let mut st = inner.scrub_strips.lock();
    let current = st.current;
    let mut removed = 0;
    for d in &dirs {
        if Some(d.file_id) == current || keys.contains(&(d.file_id, d.key.clone())) {
            continue;
        }
        if fs::remove_dir_all(&d.path).is_ok() {
            removed += 1;
        }
    }
    removed += evict(&root, SCRUB_CACHE_CAPACITY_BYTES, current);
    if removed > 0 {
        let alive: HashSet<String> = scan_dirs(&root).into_iter().map(|d| d.key).collect();
        st.strips.retain(|_, s| alive.contains(&s.key));
    }
    Ok(removed)
}

impl Core {
    /// ライブラリの動画のスクラブ表示（VID-05）の作り置きの状況（作ったフレームの番号・キー・作っているか・作れない
    /// 理由。モジュールの doc）。まだ全部できていなければ、作るよう頼む（新しい頼みを先にする）。
    ///
    /// エラー: 動画でなければ [`ApiError::InvalidArgument`]。ffmpeg がない・作れない理由は
    /// [`VideoScrubStatus::unavailable`] に入れる（エラーにしない）。
    pub fn video_scrub_status(&self, variant_id: VariantId) -> Result<VideoScrubStatus, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        let file = crate::playback::video_file(inner, variant_id)?;
        // 元のファイルをディスクと照合してからキーを決める（外で置き換えられていれば、リビジョンが上がって
        // キーが変わり、古い内容の作り置きを使わない）。変わっていなければ大きさと更新日時を見るだけ。見つから
        // ない・確かめられないときは、カタログの記録のまま（作り置きがあれば出す。作るほうは作れない理由を返す）。
        let token = genzo_jobs::CancellationToken::new();
        let (file, source_found) = match refresh_variant_file(inner, &file, Lane::Light, &token) {
            Ok(Some(current)) => (current, true),
            Ok(None) | Err(_) => (file, false),
        };
        let key = scrub_key(&inner.cache_generation, file.file_id, file.revision);
        let dir = inner.scrub_strips.lock().strip_dir(file.file_id, &key);
        // 知らない（または内容が変わった）動画は、ディスクにある分を読む（ロックの外で）。
        let known = inner
            .scrub_strips
            .lock()
            .strips
            .get(&file.file_id)
            .is_some_and(|s| s.key == key);
        let on_disk = (!known).then(|| ready_slots_on_disk(&dir));
        // ffmpeg があるかはここでは確かめない（作っている間は画面が頼み直すので、そのたびに ffmpeg・ffprobe を
        // 起動しない）。なければ作るスレッドが作れない理由を覚え、次の状況で返す。
        let (strip, generating, wanted) = {
            let mut st = inner.scrub_strips.lock();
            let entry = st.strips.entry(file.file_id).or_insert_with(|| Strip {
                key: key.clone(),
                ready: 0,
                error: None,
                source_error: false,
                touched: None,
            });
            if entry.key != key {
                *entry = Strip {
                    key: key.clone(),
                    ready: 0,
                    error: None,
                    source_error: false,
                    touched: None,
                };
            }
            if let Some(ready) = on_disk {
                entry.ready |= ready;
            }
            if source_found {
                retry_if_source_found(entry);
            }
            let touch =
                entry.ready != 0 && entry.touched.is_none_or(|t| t.elapsed() >= TOUCH_INTERVAL);
            if touch {
                entry.touched = Some(Instant::now());
            }
            let strip = entry.clone();
            let wanted = strip.error.is_none() && strip.ready != all_ready();
            // 全部できていなければ、この後で頼む（作っている途中か、待っている）。
            let generating = wanted;
            if touch {
                touch_used(&dir);
            }
            (strip, generating, wanted)
        };
        if wanted {
            enqueue(
                inner,
                Task {
                    variant_id,
                    file_id: file.file_id,
                },
            );
        }
        Ok(VideoScrubStatus {
            variant_id,
            slots: SCRUB_SLOTS,
            ready: (0..SCRUB_SLOTS)
                .filter(|s| strip.ready & (1 << s) != 0)
                .collect(),
            key,
            generating,
            unavailable: strip.error,
        })
    }

    /// ライブラリの動画のスクラブ表示（VID-05）の、作り置きの `slot` 番目（0 から [`SCRUB_SLOTS`] − 1）の
    /// フレーム（長辺 320 の JPEG）と、作り置きのキー（[`VideoScrubStatus::key`] と同じ）。作るのは
    /// [`Core::video_scrub_status`] で、ここでは作らない。
    ///
    /// エラー: 動画でない・番号が範囲の外なら [`ApiError::InvalidArgument`]、まだ作っていなければ
    /// [`ApiError::NotFound`]。
    pub fn video_scrub_frame(
        &self,
        variant_id: VariantId,
        slot: u32,
    ) -> Result<(Vec<u8>, String), ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        if slot >= SCRUB_SLOTS {
            return Err(ApiError::InvalidArgument(format!(
                "スクラブ表示のフレームの番号は 0〜{} です",
                SCRUB_SLOTS - 1
            )));
        }
        let file = crate::playback::video_file(inner, variant_id)?;
        let key = scrub_key(&inner.cache_generation, file.file_id, file.revision);
        let path = inner
            .scrub_strips
            .lock()
            .strip_dir(file.file_id, &key)
            .join(frame_name(slot));
        match fs::read(&path) {
            Ok(jpeg) => Ok((jpeg, key)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(ApiError::NotFound(format!(
                "動画 {variant_id} のスクラブ表示の {slot} 番目"
            ))),
            Err(e) => Err(ApiError::io(&path, e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coarse_slots_spread_over_the_whole_length() {
        assert_eq!(
            coarse_slots().collect::<Vec<_>>(),
            [3, 9, 15, 21, 27, 33, 39, 45, 51, 57]
        );
        // 粗い分の時刻は、10 等分した区間の真ん中から、細かい区間の半分（100 秒の動画で 0.83 秒）以内。
        for (k, slot) in coarse_slots().enumerate() {
            let middle = 100.0 * (k as f64 + 0.5) / f64::from(SCRUB_COARSE_SLOTS);
            let half = 100.0 / f64::from(SCRUB_SLOTS) / 2.0;
            assert!((slot_position_s(100.0, slot) - middle).abs() <= half + 1e-9);
        }
        assert!((slot_position_s(60.0, 0) - 0.5).abs() < 1e-9);
        assert!((slot_position_s(60.0, SCRUB_SLOTS - 1) - 59.5).abs() < 1e-9);
    }

    #[test]
    fn failures_are_kept_only_for_the_key_that_failed() {
        let mut st = StripState::default();
        let id = FileId::new(5);
        let old = scrub_key("g", id, 1);
        let new = scrub_key("g", id, 2);
        st.strips.insert(
            id,
            Strip {
                key: new.clone(),
                ready: 0,
                error: None,
                source_error: false,
                touched: None,
            },
        );
        // 置き換える前の内容を作っていた途中の失敗は、置き換えた後の作り置きに付けない。
        record_failure(&mut st, id, &old, "古い内容の失敗".to_owned(), false);
        assert_eq!(st.strips[&id].error, None);
        record_failure(&mut st, id, &new, "今の内容の失敗".to_owned(), false);
        assert_eq!(st.strips[&id].error.as_deref(), Some("今の内容の失敗"));
        // 覚えていない動画には何もしない。
        record_failure(&mut st, FileId::new(6), &new, "x".to_owned(), false);
        assert!(!st.strips.contains_key(&FileId::new(6)));
    }

    #[test]
    fn only_source_access_failures_are_retried_when_the_source_is_found() {
        let id = FileId::new(5);
        let key = scrub_key("g", id, 1);
        let mut st = StripState::default();
        st.strips.insert(
            id,
            Strip {
                key: key.clone(),
                ready: 0,
                error: None,
                source_error: false,
                touched: None,
            },
        );
        // ドライブが一時的に見えなかった失敗は、元のファイルを照合できたら消す（作り直す）。
        record_failure(&mut st, id, &key, "見つかりません".to_owned(), true);
        let s = st.strips.get_mut(&id).unwrap();
        assert!(s.source_error);
        retry_if_source_found(s);
        assert_eq!(s.error, None);
        assert!(!s.source_error);
        // 動画そのものを読めない失敗は残す（頼まれるたびに作り直さない）。
        record_failure(&mut st, id, &key, "長さが分からない".to_owned(), false);
        let s = st.strips.get_mut(&id).unwrap();
        retry_if_source_found(s);
        assert_eq!(s.error.as_deref(), Some("長さが分からない"));
    }

    #[test]
    fn keys_follow_generation_file_and_revision() {
        let k = scrub_key("g", FileId::new(1), 1);
        assert_eq!(k.len(), 32);
        assert_eq!(k, scrub_key("g", FileId::new(1), 1));
        assert_ne!(k, scrub_key("g", FileId::new(1), 2));
        assert_ne!(k, scrub_key("g", FileId::new(2), 1));
        assert_ne!(k, scrub_key("h", FileId::new(1), 1));
    }

    #[test]
    fn directory_names_are_parsed_strictly() {
        let key = scrub_key("g", FileId::new(12), 3);
        assert_eq!(
            parse_dir_name(&dir_name(FileId::new(12), &key)),
            Some((FileId::new(12), key.clone()))
        );
        assert_eq!(parse_dir_name("0-00"), None);
        assert_eq!(parse_dir_name(&format!("x-{key}")), None);
        assert_eq!(parse_dir_name(&format!("-1-{key}")), None);
        assert_eq!(parse_dir_name("12-not-a-key"), None);
        assert_eq!(parse_dir_name("used"), None);
    }

    #[test]
    fn ready_slots_are_read_from_the_frame_files_only() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["00.jpg", "59.jpg", "60.jpg", "7.jpg", ".03.1.1.tmp", "used"] {
            fs::write(dir.path().join(name), b"x").unwrap();
        }
        assert_eq!(ready_slots_on_disk(dir.path()), 1 | (1 << 59));
        assert_eq!(ready_slots_on_disk(&dir.path().join("none")), 0);
    }

    #[test]
    fn eviction_removes_the_least_recently_used_strips() {
        let root = tempfile::tempdir().unwrap();
        let mk = |id: i64, age_s: u64| {
            let key = scrub_key("g", FileId::new(id), 1);
            let dir = root.path().join(dir_name(FileId::new(id), &key));
            fs::create_dir_all(&dir).unwrap();
            let f = dir.join("00.jpg");
            fs::write(&f, vec![0u8; 100]).unwrap();
            let t = SystemTime::now() - Duration::from_secs(age_s);
            fs::OpenOptions::new()
                .write(true)
                .open(&f)
                .unwrap()
                .set_modified(t)
                .unwrap();
            dir
        };
        let old = mk(1, 300);
        let newer = mk(2, 100);
        let newest = mk(3, 0);
        fs::write(root.path().join("other.txt"), b"keep").unwrap();
        // 上限 250 バイト: いちばん古いもの（100 バイト）だけを消す。
        assert_eq!(evict(root.path(), 250, None), 1);
        assert!(!old.exists() && newer.exists() && newest.exists());
        // 残すよう指定したファイル（作っている途中のもの）は消さない。
        assert_eq!(evict(root.path(), 50, Some(FileId::new(2))), 1);
        assert!(newer.exists() && !newest.exists());
        assert!(
            root.path().join("other.txt").exists(),
            "ほかのファイルは消さない"
        );
    }
}
