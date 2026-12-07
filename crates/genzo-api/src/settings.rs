//! 設定（SYS-05）: キャッシュの場所と上限、書き出しの既定の色空間、既定のタイムゾーン、取り込みの既定
//! （重複と思われるもの・RAW と JPEG の扱い。IMP-04・IMP-06）、ファイルの内容のハッシュのバックグラウンドの
//! 計算（ORG-03）、動画の再生用のファイルのキャッシュの上限（VID-04）。
//!
//! カタログの設定テーブル（`setting`）に保存する。カタログに値がなければ [`CoreConfig`] の初期値、
//! それもなければ組み込みの既定値を使う。既定のタイムゾーンは、カタログに値がなければ、開いたときに
//! 決めた値（初期値、なければその時点の OS のオフセット）を保存し、以後はその値を使う
//! （[`persist_default_offset`]）。

use std::path::PathBuf;
use std::sync::Arc;

use chrono::{Local, Offset};
use genzo_catalog::Catalog;
use genzo_model::OutputColorSpace;

use crate::config::CoreConfig;
use crate::core::{Core, Inner, SettingsUpdateStage};
use crate::error::ApiError;
use crate::events::{CatalogChange, Event, EventHub, WarningCode};
use crate::jobs::spawn_job;
use crate::types::{CoreSettings, JobKind, JobResult, PairFiles, SettingsUpdate};

/// 設定テーブルのキー: L1 プレビューのキャッシュの場所。
pub const KEY_PREVIEW_CACHE_DIR: &str = "api.preview_cache_dir";
/// 設定テーブルのキー: L1 プレビューのキャッシュの上限（バイト）。
pub const KEY_PREVIEW_CACHE_BYTES: &str = "api.preview_cache_bytes";
/// 設定テーブルのキー: 書き出しの既定の色空間（JSON の文字列。`"srgb"` など）。
pub const KEY_DEFAULT_EXPORT_COLOR_SPACE: &str = "api.default_export_color_space";
/// 設定テーブルのキー: 既定のタイムゾーンのオフセット（分）。
pub const KEY_DEFAULT_UTC_OFFSET_MINUTES: &str = "api.default_utc_offset_minutes";
/// 設定テーブルのキー: 取り込みの既定で、重複と思われるものを取り込まない（`true` / `false`）。
pub const KEY_IMPORT_SKIP_DUPLICATES: &str = "api.import_skip_duplicates";
/// 設定テーブルのキー: 取り込みの既定で、RAW と同時記録の JPEG を別々の写真として取り込む（`true` / `false`）。
pub const KEY_IMPORT_SEPARATE_RAW_JPEG: &str = "api.import_separate_raw_jpeg";

/// 設定テーブルのキー: 取り込みの既定の、RAW と JPEG の組のどちらを取り込むか（`both`・`raw_only`・`jpeg_only`）。
pub const KEY_IMPORT_PAIR_FILES: &str = "api.import_pair_files";
/// 設定テーブルのキー: ファイルの内容のハッシュをバックグラウンドで計算する（`true` / `false`）。
pub const KEY_HASH_IN_BACKGROUND: &str = "api.hash_in_background";
/// 設定テーブルのキー: バックグラウンドの計算で、ネットワークのボリュームのファイルも読む（`true` / `false`）。
pub const KEY_HASH_NETWORK_VOLUMES: &str = "api.hash_network_volumes";
/// 設定テーブルのキー: 動画の再生用のファイルのキャッシュの上限（バイト。VID-04）。
pub const KEY_VIDEO_PROXY_CACHE_BYTES: &str = "api.video_proxy_cache_bytes";

/// 既定のタイムゾーンのオフセットとして受け付ける範囲（分。UTC−14:00〜UTC+14:00。現存する
/// タイムゾーンの範囲）。
pub const UTC_OFFSET_RANGE_MINUTES: std::ops::RangeInclusive<i32> = -14 * 60..=14 * 60;

/// L1 プレビューのキャッシュの上限として受け付ける最小値（**仮置き**: 100MB。これより小さいと、
/// 長辺 2560px のプレビューが数十枚しか入らない）。
pub const MIN_PREVIEW_CACHE_BYTES: u64 = 100_000_000;

fn os_offset_minutes() -> i32 {
    Local::now().offset().fix().local_minus_utc() / 60
}

/// カタログから設定を読む（壊れた値は既定値にして警告する）。
pub(crate) fn load(
    catalog: &Catalog,
    config: &CoreConfig,
    events: &EventHub,
) -> Result<CoreSettings, ApiError> {
    let bad = |key: &str, value: &str| {
        events.emit_sticky(Event::Warning {
            code: WarningCode::InvalidSetting,
            message: format!("設定 {key} の値 {value:?} を読めないため、既定値を使います"),
            variant_id: None,
            path: None,
        });
    };
    let preview_cache_dir = catalog
        .setting(KEY_PREVIEW_CACHE_DIR)?
        .map(PathBuf::from)
        .unwrap_or_else(|| config.default_preview_dir());
    let preview_cache_bytes = match catalog.setting(KEY_PREVIEW_CACHE_BYTES)? {
        Some(v) => v.parse::<u64>().unwrap_or_else(|_| {
            bad(KEY_PREVIEW_CACHE_BYTES, &v);
            default_preview_bytes(config)
        }),
        None => default_preview_bytes(config),
    };
    let video_proxy_cache_bytes = match catalog.setting(KEY_VIDEO_PROXY_CACHE_BYTES)? {
        Some(v) => match v.parse::<u64>() {
            Ok(b) if b >= crate::playback::MIN_VIDEO_PROXY_CACHE_BYTES => b,
            _ => {
                bad(KEY_VIDEO_PROXY_CACHE_BYTES, &v);
                crate::playback::DEFAULT_VIDEO_PROXY_CAPACITY_BYTES
            }
        },
        None => crate::playback::DEFAULT_VIDEO_PROXY_CAPACITY_BYTES,
    };
    let default_export_color_space = match catalog.setting(KEY_DEFAULT_EXPORT_COLOR_SPACE)? {
        Some(v) => serde_json::from_str::<OutputColorSpace>(&v).unwrap_or_else(|_| {
            bad(KEY_DEFAULT_EXPORT_COLOR_SPACE, &v);
            OutputColorSpace::default()
        }),
        None => OutputColorSpace::default(),
    };
    let fallback_offset = config
        .default_utc_offset_minutes
        .filter(|m| UTC_OFFSET_RANGE_MINUTES.contains(m))
        .unwrap_or_else(os_offset_minutes);
    let default_utc_offset_minutes = match catalog.setting(KEY_DEFAULT_UTC_OFFSET_MINUTES)? {
        Some(v) => match v.parse::<i32>() {
            Ok(m) if UTC_OFFSET_RANGE_MINUTES.contains(&m) => m,
            _ => {
                bad(KEY_DEFAULT_UTC_OFFSET_MINUTES, &v);
                fallback_offset
            }
        },
        None => fallback_offset,
    };
    let flag = |key: &str, default: bool| -> Result<bool, ApiError> {
        Ok(match catalog.setting(key)? {
            Some(v) => parse_flag(&v).unwrap_or_else(|| {
                bad(key, &v);
                default
            }),
            None => default,
        })
    };
    Ok(CoreSettings {
        preview_cache_dir,
        preview_cache_bytes,
        default_export_color_space,
        default_utc_offset_minutes,
        import_skip_duplicates: flag(KEY_IMPORT_SKIP_DUPLICATES, true)?,
        import_separate_raw_jpeg: flag(KEY_IMPORT_SEPARATE_RAW_JPEG, false)?,
        import_pair_files: match catalog.setting(KEY_IMPORT_PAIR_FILES)? {
            Some(v) => PairFiles::parse(&v).unwrap_or_else(|| {
                bad(KEY_IMPORT_PAIR_FILES, &v);
                PairFiles::Both
            }),
            None => PairFiles::Both,
        },
        hash_in_background: flag(KEY_HASH_IN_BACKGROUND, true)?,
        hash_network_volumes: flag(KEY_HASH_NETWORK_VOLUMES, false)?,
        video_proxy_cache_bytes,
    })
}

/// 設定テーブルの真偽値（`true` / `false`）を読む（ほかの値は `None`）。
fn parse_flag(value: &str) -> Option<bool> {
    match value {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// 既定のタイムゾーンがカタログに保存されていなければ、決めた値（[`CoreConfig`] の初期値、なければ OS の
/// オフセット）を保存する。以後はその値だけを使う（開くたびに OS のオフセットが変わっても、オフセットの
/// ない写真の推定が取り込んだ時期ごとに混ざらないように）。新しく保存したら `true`。
///
/// 保存した値が今の OS のオフセットと違えば、警告を出す（自動では変えない）。初期値を [`CoreConfig`] で
/// 指定しているとき（OS のオフセットに頼っていないとき）は警告しない。
pub(crate) fn persist_default_offset(
    catalog: &mut Catalog,
    settings: &CoreSettings,
    config: &CoreConfig,
    events: &EventHub,
) -> Result<bool, ApiError> {
    let stored = catalog.setting(KEY_DEFAULT_UTC_OFFSET_MINUTES)?.is_some();
    if !stored {
        // 保存する値で推定し直す（終える前にアプリが終わっても、次に開いたときに推定し直す。
        // spawn_reresolve）。設定より先に印を付ける（間で終わっても、印が残る側に倒す）。
        catalog.set_capture_time_reresolve_pending(true)?;
        catalog.set_setting(
            KEY_DEFAULT_UTC_OFFSET_MINUTES,
            &settings.default_utc_offset_minutes.to_string(),
        )?;
    }
    if config.default_utc_offset_minutes.is_none()
        && let Some(message) =
            offset_mismatch_message(settings.default_utc_offset_minutes, os_offset_minutes())
    {
        events.emit_sticky(Event::Warning {
            code: WarningCode::DefaultTimeZoneDiffers,
            message,
            variant_id: None,
            path: None,
        });
    }
    Ok(!stored)
}

/// 既定のタイムゾーンと OS のオフセットが違うときの警告の文（同じなら `None`）。
fn offset_mismatch_message(saved_minutes: i32, os_minutes: i32) -> Option<String> {
    (saved_minutes != os_minutes).then(|| {
        format!(
            "既定のタイムゾーン（{}）が、今の OS のオフセット（{}）と違います。オフセットのない写真の撮影日時は既定のタイムゾーンで推定します（設定で変えられます）",
            offset_label(saved_minutes),
            offset_label(os_minutes)
        )
    })
}

/// オフセットの表示（`UTC+09:00` など）。
fn offset_label(minutes: i32) -> String {
    let sign = if minutes < 0 { '-' } else { '+' };
    let m = minutes.unsigned_abs();
    format!("UTC{sign}{:02}:{:02}", m / 60, m % 60)
}

fn default_preview_bytes(config: &CoreConfig) -> u64 {
    config
        .preview_cache_bytes
        .unwrap_or(genzo_catalog::DEFAULT_PREVIEW_CAPACITY_BYTES)
}

impl Core {
    /// 現在の設定（SYS-05）。
    pub fn settings(&self) -> CoreSettings {
        self.inner.settings.lock().clone()
    }

    /// 設定を変えてカタログに保存する。
    ///
    /// 同時に呼んでも、更新全体（保存から、メモリ上の設定・キャッシュの上限への反映まで）は 1 つずつ行う
    /// （同じ項目を同時に変えても、実行中の設定と保存された設定が食い違わない。後から順番が来た更新の値が残る）。
    ///
    /// カタログへの保存は、要求のすべての項目（と、既定のタイムゾーンを変えるときの、撮影日時の推定し直しが
    /// 済んでいない印）を 1 つのトランザクションで行う。途中で失敗したら、カタログも、実行中の設定も、更新の前の
    /// まま（エラーを返す）。
    ///
    /// - キャッシュの上限: すぐに有効（超えていれば古いものから削除する。SCL-04）。超えた分の削除が
    ///   失敗したとき（キャッシュの DB のエラー）は、[`ApiError::Cache`] を返すが、更新は保存・反映まで
    ///   済んでいる（上限の値は新しくなり、削除は次の回収でやり直す）。ほかの項目の反映（下の推定し直しの
    ///   ジョブの投入）は、この失敗の前に済ませる。動画の再生用のファイルのキャッシュの上限も同じ（すぐに有効）。
    /// - キャッシュの場所: 次に開いたときに有効（今のキャッシュは移さない）。取り込みは、開いている間、
    ///   今開いているキャッシュのフォルダと、設定した新しい場所の両方を飛ばす（`import::excluded_dirs`）。
    /// - 既定のタイムゾーン: 既定のオフセットで推定していた撮影日時を、バックグラウンドのジョブで推定し
    ///   直す（[`JobKind::ReresolveCaptureTimes`]）。
    pub fn update_settings(&self, update: &SettingsUpdate) -> Result<CoreSettings, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        if let Some(bytes) = update.preview_cache_bytes
            && bytes < MIN_PREVIEW_CACHE_BYTES
        {
            return Err(ApiError::InvalidArgument(format!(
                "プレビューのキャッシュの上限は {MIN_PREVIEW_CACHE_BYTES} バイト以上にしてください（{bytes}）"
            )));
        }
        if let Some(bytes) = update.video_proxy_cache_bytes
            && bytes < crate::playback::MIN_VIDEO_PROXY_CACHE_BYTES
        {
            return Err(ApiError::InvalidArgument(format!(
                "動画の再生用のファイルのキャッシュの上限は {} バイト以上にしてください（{bytes}）",
                crate::playback::MIN_VIDEO_PROXY_CACHE_BYTES
            )));
        }
        if let Some(m) = update.default_utc_offset_minutes
            && !UTC_OFFSET_RANGE_MINUTES.contains(&m)
        {
            return Err(ApiError::InvalidArgument(format!(
                "タイムゾーンのオフセットは −14:00〜+14:00 の範囲で指定してください（{m} 分）"
            )));
        }
        if let Some(dir) = &update.preview_cache_dir
            && !dir.is_absolute()
        {
            return Err(ApiError::InvalidArgument(format!(
                "キャッシュの場所は絶対パスで指定してください（{}）",
                dir.display()
            )));
        }
        // 更新全体（カタログへの保存 → メモリ上の設定 → キャッシュの上限）を 1 つずつにする。保存と反映は別の
        // ロックで行うので、守らないと、同じ項目を同時に変える 2 つの更新が、保存と反映で順序を入れ替えて
        // 終わり、実行中の設定が、カタログに保存された値（次に開いたときに復元される値）や、キャッシュの
        // 上限と食い違った（コア API は `Sync` で、UI の複数の経路から同時に呼べる）。「今の設定」
        // （`previous`）も、前の更新が終わった後の値で読む。
        let _serial = match inner.settings_update.try_lock() {
            Some(guard) => guard,
            None => {
                // テスト用の口（`CoreHooks::on_settings_update`）。待つ前に、ロックを持たずに呼ぶ。
                if let Some(hook) = &inner.on_settings_update {
                    hook(SettingsUpdateStage::Waiting);
                }
                inner.settings_update.lock()
            }
        };
        let previous = inner.settings.lock().clone();
        // 保存する値は、カタログに書く前にすべて作る（変換で失敗したときに、何も書かないため）。
        let mut entries: Vec<(&str, String)> = Vec::new();
        if let Some(dir) = &update.preview_cache_dir {
            let s = dir.to_str().ok_or_else(|| {
                ApiError::InvalidArgument("UTF-8 で表せないパスは使えません".to_owned())
            })?;
            entries.push((KEY_PREVIEW_CACHE_DIR, s.to_owned()));
        }
        if let Some(bytes) = update.preview_cache_bytes {
            entries.push((KEY_PREVIEW_CACHE_BYTES, bytes.to_string()));
        }
        if let Some(bytes) = update.video_proxy_cache_bytes {
            entries.push((KEY_VIDEO_PROXY_CACHE_BYTES, bytes.to_string()));
        }
        if let Some(space) = update.default_export_color_space {
            let json =
                serde_json::to_string(&space).map_err(|e| ApiError::Internal(e.to_string()))?;
            entries.push((KEY_DEFAULT_EXPORT_COLOR_SPACE, json));
        }
        if let Some(m) = update.default_utc_offset_minutes {
            entries.push((KEY_DEFAULT_UTC_OFFSET_MINUTES, m.to_string()));
        }
        if let Some(p) = update.import_pair_files {
            entries.push((KEY_IMPORT_PAIR_FILES, p.as_str().to_owned()));
        }
        for (key, value) in [
            (KEY_IMPORT_SKIP_DUPLICATES, update.import_skip_duplicates),
            (
                KEY_IMPORT_SEPARATE_RAW_JPEG,
                update.import_separate_raw_jpeg,
            ),
            (KEY_HASH_IN_BACKGROUND, update.hash_in_background),
            (KEY_HASH_NETWORK_VOLUMES, update.hash_network_volumes),
        ] {
            if let Some(v) = value {
                entries.push((key, v.to_string()));
            }
        }
        // 既定のオフセットを変えるときは、推定し直しを終える前にアプリが終わっても、次に開いたときに推定し直す
        // 印（spawn_reresolve）を、設定と同じトランザクションで付ける。
        let mark_reresolve = update
            .default_utc_offset_minutes
            .is_some_and(|m| m != previous.default_utc_offset_minutes);
        // 要求のすべての項目と印を、1 つのトランザクションで保存する。途中で失敗したら、カタログは更新の前の
        // まま（項目ごとにコミットすると、後の項目が失敗したときに、先の項目だけが保存され、実行中の設定は
        // 古い値のままなのに、次に開いたときに一部だけ適用された更新を読み込む）。失敗したときは、メモリ上の
        // 設定・キャッシュの上限も変えない（下の反映に進まずに、エラーを返す）。
        inner.with_catalog_api(|c| {
            let entries: Vec<(&str, &str)> =
                entries.iter().map(|(k, v)| (*k, v.as_str())).collect();
            c.set_settings(&entries, mark_reresolve)?;
            Ok(())
        })?;
        // テスト用の口（`CoreHooks::on_settings_update`）。更新のロックを持ったまま呼ぶ。
        if let Some(hook) = &inner.on_settings_update {
            hook(SettingsUpdateStage::Saved);
        }
        let current = {
            let mut s = inner.settings.lock();
            if let Some(dir) = &update.preview_cache_dir {
                s.preview_cache_dir = dir.clone();
            }
            if let Some(bytes) = update.preview_cache_bytes {
                s.preview_cache_bytes = bytes;
            }
            if let Some(space) = update.default_export_color_space {
                s.default_export_color_space = space;
            }
            if let Some(m) = update.default_utc_offset_minutes {
                s.default_utc_offset_minutes = m;
            }
            if let Some(v) = update.import_skip_duplicates {
                s.import_skip_duplicates = v;
            }
            if let Some(v) = update.import_separate_raw_jpeg {
                s.import_separate_raw_jpeg = v;
            }
            if let Some(v) = update.import_pair_files {
                s.import_pair_files = v;
            }
            if let Some(v) = update.hash_in_background {
                s.hash_in_background = v;
            }
            if let Some(v) = update.hash_network_volumes {
                s.hash_network_volumes = v;
            }
            if let Some(bytes) = update.video_proxy_cache_bytes {
                s.video_proxy_cache_bytes = bytes;
            }
            s.clone()
        };
        // 撮影日時の推定し直しは、失敗しうるキャッシュの上限の反映より先に投入する。ここまでで、設定は保存と
        // メモリ上の公開を終えている（新しい既定のタイムゾーンを報告する）ので、上限の反映の失敗（キャッシュの
        // DB の入出力・SQLite のエラーなど。キャッシュとは無関係な撮影日時の推定し直しを巻き込まない）で `?` が
        // 先に戻ると、ジョブが投入されないまま、撮影日時が古いタイムゾーンのまま次に開く（印を見てジョブを
        // 動かす）まで直らない。
        if current.default_utc_offset_minutes != previous.default_utc_offset_minutes {
            spawn_reresolve(inner);
        }
        // ファイルの内容のハッシュのバックグラウンドの計算（ORG-03）: 止めたら実行中の計算を取り消し、始めた
        // （ネットワークのボリュームを含めた）ら計算を頼む。
        if !current.hash_in_background && previous.hash_in_background {
            crate::identity::cancel_hashing(inner);
        } else if current.hash_in_background
            && (!previous.hash_in_background
                || (current.hash_network_volumes && !previous.hash_network_volumes))
        {
            crate::identity::request_background_hashing(inner);
        }
        // 再生用のファイルのキャッシュの上限（キャッシュを開けていなければ、値だけを保存する）。
        let proxy_capacity = update.video_proxy_cache_bytes.and_then(|bytes| {
            let mut state = inner.proxies.lock();
            let cache = state.cache.as_mut()?;
            cache.set_capacity(bytes);
            Some(
                cache
                    .evict_to(bytes, None)
                    .map_err(|e| ApiError::io(cache.dir(), e)),
            )
        });
        if let Some(bytes) = update.preview_cache_bytes {
            inner.with_cache(|c| c.previews.set_capacity_bytes(bytes))?;
        }
        if let Some(r) = proxy_capacity {
            r?;
        }
        Ok(current)
    }
}

/// 既定のタイムゾーンを変えたときに、既定のオフセットで推定していた撮影日時を推定し直すジョブ。
///
/// 続けて変えたときに、古いオフセットのジョブが後から書いて上書きしないよう、(1) オフセットはジョブの
/// 開始時ではなく、チャンクごとにカタログのロックの中で今の設定から読む（後から同じチャンクを書くジョブは
/// 必ず最新の設定を読むので、どの順で走っても最後に残る値は今の設定になる）、(2) 前のジョブは取り消す
/// （無駄な処理を省くため）。
///
/// 推定し直しが済んでいない印（genzo-catalog の `STATE_CAPTURE_TIME_RERESOLVE`。既定のタイムゾーンを
/// 変えたとき・初めて保存したとき・`utc_only` へ移行したときに付く）は、すべてのチャンクを同じオフセットで
/// 書き、それがカタログに保存された今の既定のオフセットと同じときだけ、カタログのロックの中で外す
/// （途中で設定が変わった場合は外さず、後のジョブに任せる）。取り消し・失敗では外さないので、終える前に
/// アプリが終わっても、次に開いたときに推定し直す（[`crate::core`] の起動時の確認）。
pub(crate) fn spawn_reresolve(inner: &Arc<Inner>) -> u64 {
    let mut last = inner.reresolve_job.lock();
    if let Some(previous) = last.take() {
        inner.jobs.cancel(previous);
        inner.jobs.reap_unrun(inner);
    }
    let id = spawn_job(
        inner,
        JobKind::ReresolveCaptureTimes,
        "撮影日時の推定し直し",
        |ctx| {
            let inner = ctx.inner;
            // 一覧を作ったときのオフセット（一覧の後に取り込んだものは、取り込みが今の設定で推定する）。
            let (assets, start_offset) = inner.with_catalog(|c| {
                let variants = c.all_variant_ids()?;
                Ok((c.assets_of_variants(&variants)?, inner.default_offset()))
            })?;
            let total = assets.len() as u64;
            let mut updated = 0u64;
            // 一覧を作ったとき・各チャンクを書いたときのオフセットがすべて同じなら、その値（途中で設定が
            // 変わったら None）。
            let mut used = Some(start_offset);
            for (i, chunk) in assets.chunks(256).enumerate() {
                if ctx.is_cancelled() {
                    return Err(ApiError::Cancelled);
                }
                updated += inner.with_catalog_api(|c| {
                    // 今の設定（このチャンクを書く直前）のオフセット。
                    let offset = inner.default_offset();
                    if used != Some(offset) {
                        used = None;
                    }
                    let mut n = 0;
                    for &a in chunk {
                        let current = c.capture_time(a)?;
                        let next = current
                            .with_default_offset(offset)
                            .map_err(|e| ApiError::Internal(e.to_string()))?;
                        if next != current {
                            c.set_capture_time(a, &next)?;
                            n += 1;
                        }
                    }
                    Ok(n)
                })?;
                ctx.progress(((i + 1) * 256).min(assets.len()) as u64, total);
            }
            if ctx.is_cancelled() {
                return Err(ApiError::Cancelled);
            }
            inner.with_catalog_api(|c| {
                // カタログに保存された今の既定のオフセット（設定を変えたときは、保存と同じロックの中で
                // 印を付け直すので、ここで外しても後のジョブの分は残る）。
                // 保存された値を読めなければ、使っている値（読み込みの代わりの値）と比べる。
                let current = c
                    .setting(KEY_DEFAULT_UTC_OFFSET_MINUTES)?
                    .and_then(|v| v.parse::<i32>().ok())
                    .and_then(|m| chrono::FixedOffset::east_opt(m * 60))
                    .unwrap_or_else(|| inner.default_offset());
                if used == Some(current) {
                    c.set_capture_time_reresolve_pending(false)?;
                }
                Ok(())
            })?;
            if updated > 0 {
                inner.events.emit(Event::CatalogChanged {
                    change: CatalogChange::CaptureTime,
                    variant_ids: Vec::new(),
                    all: true,
                });
                crate::search::refresh(inner, &[]);
            }
            Ok(JobResult::ReresolveCaptureTimes { updated })
        },
    );
    *last = Some(id);
    id
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_are_read_only_from_true_and_false() {
        assert_eq!(parse_flag("true"), Some(true));
        assert_eq!(parse_flag("false"), Some(false));
        for bad in ["", "1", "TRUE", " true"] {
            assert_eq!(parse_flag(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn offset_mismatch_is_reported_with_both_offsets() {
        assert_eq!(offset_mismatch_message(540, 540), None);
        let m = offset_mismatch_message(540, 60).unwrap();
        assert!(m.contains("UTC+09:00") && m.contains("UTC+01:00"), "{m}");
        assert_eq!(offset_label(-210), "UTC-03:30");
        assert_eq!(offset_label(0), "UTC+00:00");
    }
}
