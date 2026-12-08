//! コア（[`Core`]）: 起動と終了、状態の持ち方、ロックの順序。
//!
//! # 実行モデル（04 の 1.3 節からの逸脱）
//!
//! 1.3 節はコマンド処理に tokio の非同期ランタイムを想定しているが、このコアは **同期の API ＋ 内部の
//! スレッド ＋ イベントのチャネル** で作る。
//!
//! - コマンド（[`Core::execute`] と型付きのメソッド）は呼び出したスレッドで実行し、結果を返す。
//!   ブロックしうる（現像の写真を開く・同期の描画など）ので、Tauri からは `spawn_blocking` で呼ぶ。
//! - 長い処理（取り込み・書き出し・プレビューの作り直し・詳細チェック）は genzo-jobs のスケジューラ
//!   （P3、[`crate::config::DEFAULT_BACKGROUND_THREADS`] 本）で実行し、ジョブの ID をすぐに返す。
//! - 現像のプレビュー（P0）は 1 本のスレッドのスケジューラで「最新の 1 件だけ」を処理する
//!   （`submit_latest`。6.2 節）。
//! - DB 書き込みスレッド（1.3 節）の代わりに、カタログの接続を 1 つの `Mutex` で守り、書き込みを
//!   1 つずつにする（SQLite の書き込みは 1 本しか進まないので、同じ効果）。読み取りプールはまだなく、
//!   検索結果の作り直し（3.7 節。専用のスレッド）だけが読み取り専用の接続を使う（[`Core::search`] など
//!   ほかの読み取りは同じ接続。PoC-6 で必要なら分ける）。
//! - GPU スレッド（1.3 節）は置かず、GPU を使う処理は呼び出したスレッドで行う（genzo-gpu の
//!   `GpuRenderer` はスレッド間で共有できる）。P0 と P3 の GPU の投入の順序の制御（PERF-13）は PoC-3 で
//!   GPU スレッドを置くかとあわせて決める。
//! - イベントは [`Core::subscribe`] のチャネルで送る。
//!
//! # ロックの順序（デッドロックを避ける）
//!
//! 現像のセッション → 検索の状態 → カタログ → キャッシュ（thumbs.db・previews）。それ以外のロック
//! （ジョブの記録・GPU・画面のプロファイル・削除の計画・設定）は、他のロックを持たずに短く使う。
//! 現像設定を書く操作のロック（`DevelopShared::save`）は、現像のセッションの次、カタログの前に取る。
//! 現像設定の保存の追い越しの記録のロック（`DevelopShared::save_record`）は、現像のセッションや `save`
//! を持ったまま取るが、持っている間はほかのロックを取らない（葉）。
//!
//! 例外は、設定の更新のロック（`Inner::settings_update`）。[`Core::update_settings`] だけが、ほかのロックを
//! 持たずに最初に取り、更新が終わるまで（カタログ → 設定 → 推定し直しのジョブの記録 → キャッシュの順に
//! 取りながら。推定し直しのジョブの記録は、失敗しうるキャッシュの上限の反映より前に取る）持つ。ほかの
//! 処理はこのロックを取らないので、ロックの輪はできない。
//!
//! もう 1 つの例外は、表示範囲の描画のロック（`DevelopShared::region`）。[`Core::render_region`] は、要求の
//! 番号の割り当てから、対話用のスケジューラへの投入と取り消しトークンの公開まで（1 つの区間）を、このロックを
//! 持ったまま行う（投入の順と番号の順を一致させるため）。この間に取るほかのロックは、スケジューラの内部の
//! ロックだけで、スケジューラは持っている間に API 側のロックを取らない（取り消しの通知などはロックの外で
//! 行う）。ほかの処理がこのロックを持ったまま取るロックはない。

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;

use chrono::{FixedOffset, Utc};
use genzo_catalog::{Catalog, OpenOptions, PreviewCache, ThumbStore};
use genzo_jobs::{MemoryBudget, Scheduler};
use genzo_model::VariantId;
use genzo_pipeline::{Engine, EngineConfig};
use genzo_worker::{PoolConfig, WorkerConfig, WorkerPool};
use parking_lot::Mutex;

use crate::config::{AUTO_BACKUP_INTERVAL, CoreConfig, DEFAULT_BACKGROUND_THREADS, WorkerLaunch};
use crate::delete::{PlanStore, TrashBackend, recover_file_ops};
use crate::develop::DevelopShared;
use crate::error::ApiError;
use crate::events::{Event, EventHub, WarningCode};
use crate::jobs::JobRegistry;
use crate::render::{DisplayState, GpuState};
use crate::search::SearchShared;
use crate::types::{BackupEntry, CoreSettings, PreviousShutdown, StartupReport};

/// サムネイル DB（L0）と L1 プレビューのキャッシュ。
pub(crate) struct CacheDb {
    pub thumbs: ThumbStore,
    pub previews: PreviewCache,
}

/// [`Core::open_with`] で差し替えられる部品（テスト用）。
#[derive(Clone)]
pub struct CoreHooks {
    /// OS のゴミ箱への移動（既定は trash crate。テストでは偽物を渡して OS のゴミ箱を汚さない）。
    pub trash: Arc<dyn TrashBackend>,
    /// キャッシュの回収のジョブが、L1 のフォルダを走査する直前に呼ぶ関数（テスト専用）。この間、ジョブは
    /// カタログとキャッシュのロックを持っていない。関数の中でジョブを止めておけば、「回収が終わるのを
    /// 待たずに、ほかの操作（現像設定の保存など）が終わる」ことを、時間によらずに確かめられる。
    #[doc(hidden)]
    pub before_preview_scan: Option<Arc<dyn Fn() + Send + Sync>>,
    /// 設定の更新（[`Core::update_settings`]）が途中の段階に着いたときに呼ぶ関数（テスト専用。
    /// [`SettingsUpdateStage`]）。関数の中で更新を止めておけば、「別の更新が途中の間に、もう 1 つの更新が
    /// 追い越して終わらない」ことを、時間によらずに確かめられる。
    #[doc(hidden)]
    pub on_settings_update: Option<Arc<dyn Fn(SettingsUpdateStage) + Send + Sync>>,
    /// 表示範囲の描画（[`Core::render_region`]）が途中の段階に着いたときに呼ぶ関数（テスト専用。
    /// [`RegionRequestStage`]）。関数の中で要求を止めておけば、「2 つの要求が重なっても、古い要求が新しい
    /// 要求を追い越して取り消さない」ことを、時間によらずに確かめられる。
    #[doc(hidden)]
    pub on_region_request: Option<Arc<dyn Fn(RegionRequestStage) + Send + Sync>>,
    /// 現像設定の保存（[`Core::flush_develop`]・自動保存など、現像のロックを外して書く保存）が途中の段階に
    /// 着いたときに呼ぶ関数（テスト専用。[`DevelopSaveStage`]）。関数の中で保存を止めておけば、「止まっている
    /// 間に、同じ写真の新しい設定と別の写真の設定が保存されても、古い写しで上書きしない」ことを、時間に
    /// よらずに確かめられる。
    #[doc(hidden)]
    pub on_develop_save: Option<Arc<dyn Fn(DevelopSaveStage) + Send + Sync>>,
    /// テスト専用: L0 / L1 の作り直し（1 枚ずつのバックグラウンドの処理）が始まった直後に、スケジューラの
    /// スレッドで呼ぶ（値は variant）。
    #[doc(hidden)]
    pub on_regenerate_start: Option<Arc<dyn Fn(genzo_model::VariantId) + Send + Sync>>,
    /// テスト専用: コピー取り込み（IMP-02）が途中の段階に着いたときに、ジョブのスレッドで呼ぶ
    /// （[`CopyImportStage`]。動画の書き出し（EXP-05）のコピーでも [`CopyImportStage::Written`] で呼ぶ）。`Err` を返すと、その段階の失敗（書き込み・照合の失敗、公開の後の失敗、カタログへの
    /// 登録の失敗）として扱うので、失敗したときの後始末（このジョブが作ったファイルだけを消す）を確かめられる。
    #[doc(hidden)]
    pub on_copy_import: Option<CopyImportHook>,
    /// OS のボリューム ID の問い合わせ（FILE-03。既定は [`crate::OsVolumes`]。テストでは偽物を渡して、ドライブの
    /// 付け外し・マウント先の変化を確かめる）。
    pub volumes: Arc<dyn crate::volumes::VolumeProbe>,
    /// AI マスク（DEV-20）の推論の仕組みの差し替え（`None` なら、設定のモデルのフォルダと ONNX Runtime から作る。
    /// テストでは genzo-ml の `FixedSegmenter` などを渡して、モデルなしに流れを確かめる）。
    pub segmenter: Option<Arc<dyn genzo_ml::Segmenter>>,
    /// テスト専用: アプリの中でのファイル操作（FILE-02）が途中の段階に着いたときに呼ぶ（[`FileOpStage`]）。
    /// `Err` を返すと、その段階の失敗として扱うので、途中で失敗したときの戻し方を確かめられる。
    #[doc(hidden)]
    pub on_file_op: Option<FileOpHook>,
}

/// [`CoreHooks::on_file_op`] の関数。
#[doc(hidden)]
pub type FileOpHook = Arc<dyn Fn(&FileOpStage) -> Result<(), String> + Send + Sync>;

/// アプリの中でのファイル操作の途中の段階（テスト専用のフック [`CoreHooks::on_file_op`] に渡す）。
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileOpStage {
    /// 1 つのファイルを移した（名前を変えた・コピーして公開した）直後（値は移動先）。`Err` は次のファイルの失敗。
    Moved(std::path::PathBuf),
    /// カタログを更新する直前（値は記録の ID）。`Err` はカタログの更新の失敗。
    Completing(i64),
}

/// [`CoreHooks::on_copy_import`] の関数。
#[doc(hidden)]
pub type CopyImportHook = Arc<dyn Fn(&CopyImportStage) -> Result<(), String> + Send + Sync>;

/// コピー取り込みの途中の段階（テスト専用のフック [`CoreHooks::on_copy_import`] に渡す）。
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CopyImportStage {
    /// 一時ファイルに書いて同期した後、内容の照合の前（値は一時ファイル。フックの中で書き換えると照合で
    /// 失敗する）。
    Written(std::path::PathBuf),
    /// 1 つのファイルを公開した直後（値はコピー先）。
    Published(std::path::PathBuf),
    /// カタログへの登録の直前（値は登録するファイルの数）。
    Registering(usize),
    /// カタログへの登録（コミット）の直後（値は登録したファイルの数）。`Err` は登録の後の処理の失敗（結果の
    /// 集計・サムネイルの記録の読み取りなど）として扱う。
    Registered(usize),
}

/// 現像設定の保存（現像のロックを外して書く保存）の途中の段階（テスト専用のフック
/// [`CoreHooks::on_develop_save`] に渡す）。
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevelopSaveStage {
    /// 保存する写しを取り終えて現像のロックを外した直後で、保存のロックを取る前（ロックを持たずに呼ぶ）。
    /// 値は保存する variant。
    Unlocked(genzo_model::VariantId),
}

/// 表示範囲の描画（[`Core::render_region`]）の途中の段階（テスト専用のフック
/// [`CoreHooks::on_region_request`] に渡す）。数は要求の通し番号（1 から。[`crate::types::RegionInfo::request`]）。
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegionRequestStage {
    /// 別の要求が、番号の割り当てから投入までの区間の中にいて、その終わりを待つ直前（ロックを持たずに呼ぶ）。
    Waiting,
    /// 番号を割り当てた直後で、スケジューラへ投入する前。
    Numbered(u64),
    /// スケジューラへ投入した直後で、取り消しのトークンを公開する前。
    Submitted(u64),
    /// 描画のジョブが始まった直後（スケジューラのスレッドで呼ぶ）。
    Running(u64),
}

/// 設定の更新（[`Core::update_settings`]）の途中の段階（テスト専用のフック
/// [`CoreHooks::on_settings_update`] に渡す）。
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingsUpdateStage {
    /// 別の更新が更新専用のロックを持っていて、その終わりを待つ直前。
    Waiting,
    /// カタログへの保存が終わり、メモリ上の設定とキャッシュの上限への反映の前。
    Saved,
}

impl Default for CoreHooks {
    fn default() -> Self {
        Self {
            trash: Arc::new(crate::delete::OsTrash),
            before_preview_scan: None,
            on_settings_update: None,
            on_region_request: None,
            on_develop_save: None,
            on_regenerate_start: None,
            on_copy_import: None,
            volumes: Arc::new(crate::volumes::OsVolumes),
            on_file_op: None,
            segmenter: None,
        }
    }
}

impl std::fmt::Debug for CoreHooks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CoreHooks").finish_non_exhaustive()
    }
}

/// コアの状態（[`Core`] と、ジョブ・自動保存のスレッドが共有する）。
pub(crate) struct Inner {
    pub config: CoreConfig,
    /// カタログ（AI マスクのラスターを描画のときに引く [`crate::ai_masks::AiMaskStore`] と共有する）。
    pub catalog: Arc<Mutex<Option<Catalog>>>,
    pub cache: Mutex<Option<CacheDb>>,
    pub events: EventHub,
    pub workers: Mutex<Option<Arc<WorkerPool>>>,
    pub background: Scheduler,
    pub interactive: Scheduler,
    /// ファイルの内容のハッシュの計算（ORG-03。`identity` の doc）を実行する 1 本のスレッド。長くかかるので、
    /// 書き出し・プレビューの作り直しの P3 のスレッドを占めないよう分ける。
    pub maintenance: Scheduler,
    /// ファイルの内容のハッシュの計算のジョブの状態（`identity` の doc）。
    pub hash: Mutex<crate::identity::HashJobState>,
    /// 動画の再生用のファイルの作成（VID-04。`playback` の doc）を実行する 1 本のスレッド。数十秒〜数分かかるので、
    /// P3 のスレッドを占めないよう分ける。
    pub video: Scheduler,
    /// 表示に要る標準プレビュー（L1）の作成（[`Core::request_preview`]。表示中の写真は P1、先読みは P2）を
    /// 実行する 1 本のスレッド。取り込み・プレビューの一括の作り直しなどの長い P3 のジョブが P3 のスレッドを
    /// 占めていても、ルーペの写真の L1 を待たせないよう分ける。
    pub display_previews: Scheduler,
    /// ルーペに表示中の写真（[`Core::focus_preview`]）。この写真の L1 の作成を先にする。
    pub preview_focus: Mutex<Option<VariantId>>,
    /// 動画の再生用のファイルのキャッシュと、作っている途中のもの（`playback` の doc）。
    pub proxies: Mutex<crate::playback::ProxyState>,
    /// 再生用のファイルを作れるか（ffmpeg とエンコーダー。初めて要るときに 1 度だけ確かめる）。
    pub proxy_support: std::sync::OnceLock<crate::playback::ProxySupport>,
    pub engine: Engine,
    /// カメラプロファイル・ルックのライブラリ（DEV-17。`profiles` の doc。`engine` にも渡している）。
    pub profiles: Arc<crate::profiles::ProfileLibrary>,
    /// AI マスクのラスターをカタログから引く（DEV-20。`ai_masks` の doc。`engine` にも渡している）。
    pub ai_masks: Arc<crate::ai_masks::AiMaskStore>,
    /// AI マスクの推論の仕組みの差し替え（[`CoreHooks::segmenter`]）。
    pub segmenter_hook: Option<Arc<dyn genzo_ml::Segmenter>>,
    /// AI マスクの推論の仕組み（初めて要るときに 1 度だけ作る。[`Inner::segmenter`]）。
    pub segmenter: std::sync::OnceLock<Result<Arc<dyn genzo_ml::Segmenter>, String>>,
    /// 現像プリセット・書き出しプリセット（DEV-29・EXP-02。`presets` の doc。アプリのデータのフォルダ）。
    pub presets: crate::presets::PresetStore,
    pub gpu: Mutex<GpuState>,
    pub display: Mutex<DisplayState>,
    /// 検索の状態と、作り直しのスレッドとの受け渡し（`search` の doc）。
    pub search: Arc<SearchShared>,
    pub develop: Arc<DevelopShared>,
    /// 地図の表示（LIB-18）のために読んだ、表示中の検索結果の写真の位置（`map` の doc）。
    pub map: Mutex<Option<crate::map::MapCache>>,
    /// 比較表示（LIB-03）の表示範囲の描画と、展開した入力（`view` の doc）。
    pub view: crate::view::ViewShared,
    pub jobs: JobRegistry,
    pub plans: Mutex<PlanStore>,
    pub trash: Arc<dyn TrashBackend>,
    /// [`CoreHooks::before_preview_scan`]。
    pub before_preview_scan: Option<Arc<dyn Fn() + Send + Sync>>,
    /// [`CoreHooks::on_settings_update`]。
    pub on_settings_update: Option<Arc<dyn Fn(SettingsUpdateStage) + Send + Sync>>,
    /// [`CoreHooks::on_region_request`]。
    pub on_region_request: Option<Arc<dyn Fn(RegionRequestStage) + Send + Sync>>,
    /// [`CoreHooks::on_develop_save`]。
    pub on_develop_save: Option<Arc<dyn Fn(DevelopSaveStage) + Send + Sync>>,
    /// [`CoreHooks::on_regenerate_start`]。
    pub on_regenerate_start: Option<Arc<dyn Fn(VariantId) + Send + Sync>>,
    /// [`CoreHooks::on_copy_import`]。
    pub on_copy_import: Option<CopyImportHook>,
    /// [`CoreHooks::volumes`]。
    pub volume_probe: Arc<dyn crate::volumes::VolumeProbe>,
    /// ボリュームのつながりの状態（`volumes` の doc。最後に確かめたもの）。
    pub volume_states: Mutex<HashMap<genzo_model::VolumeId, crate::volumes::VolumeState>>,
    /// [`CoreHooks::on_file_op`]。
    pub on_file_op: Option<FileOpHook>,
    /// アプリの中でのファイル操作（移動・リネーム・フォルダの操作・再リンク。FILE-02・FILE-04）を 1 つずつに
    /// するロック（ほかのロックを持たずに最初に取る。持っている間にカタログ・キャッシュのロックを短く取る）。
    pub file_ops: Mutex<()>,
    /// 取り込みのジョブ（IMP-01〜06）を 1 つずつにするロック（ジョブの中で、始めから終わりまで持つ）。同時に
    /// 動く 2 つの取り込みが、どちらも登録の前に重複を確かめ、同じ内容のファイルを両方とも登録しないため
    /// （IMP-04。PR #4 の Codex の指摘）。
    pub import_run: Mutex<()>,
    /// 動画のスクラブ表示のフレームのキャッシュと、作っている間のロック（`video_frames` の doc）。
    pub scrub: crate::video_frames::ScrubState,
    /// ライブラリの動画のスクラブ表示の作り置き（`scrub_cache` の doc）。
    pub scrub_strips: Mutex<crate::scrub_cache::StripState>,
    /// 取り込む前の選択のために覚えている、最後の取り込み元の走査の結果（`import_scan` の doc）。
    pub import_scan: Mutex<Option<crate::import_scan::StoredImportScan>>,
    /// 作っている途中の、取り込み元の画像（サムネイル・プレビュー）の数（`import_scan` の doc。作っている間は、
    /// 裏の撮影情報の読み取りがワーカーを譲る）。
    pub import_images: std::sync::atomic::AtomicUsize,
    /// 見つからない写真の確認のジョブの状態（`relink` の doc）。
    pub check: Mutex<crate::relink::CheckJobState>,
    pub settings: Mutex<CoreSettings>,
    /// 設定の更新（[`Core::update_settings`]）を 1 つずつにするロック（保存・メモリ上の設定への反映・
    /// キャッシュの上限への反映を、別々のロックで行うので、更新全体を守る。ロックの順序の節）。
    pub settings_update: Mutex<()>,
    /// 最後に投入した撮影日時の推定し直しのジョブ（続けて設定を変えたときに、前のジョブを取り消す）。
    pub reresolve_job: Mutex<Option<u64>>,
    /// variant ごとの、最後に予約した L0 / L1 の作り直し（`previews` の `schedule_regenerate_with`）。
    /// 表示のための要求（[`Core::request_preview`]）が続いても、予約済み・実行中のものを置き換えない。
    pub regen_jobs: Mutex<HashMap<VariantId, crate::previews::RegenJob>>,
    /// バックグラウンドの L0 / L1 の作り直しの進み具合（[`crate::Event::BackgroundProgress`]。`previews` の
    /// `report_regen_progress`。ロックの順序: `regen_jobs` の後に取る）。
    pub regen_progress: Mutex<crate::previews::RegenProgress>,
    /// キャッシュの世代（カタログの `cache_generation`。キャッシュキーの材料。復元の後に変わる）。
    pub cache_generation: String,
    /// ワーカーの RAW デコーダの識別子（起動時に確かめる。L0 / L1 のキャッシュキーの材料。`deps` の doc）。
    pub raw_decoder: Option<String>,
    pub startup: StartupReport,
    pub closed: AtomicBool,
    pub saver: Mutex<Option<JoinHandle<()>>>,
    /// 検索結果の作り直しのスレッド（3.7 節。`search` の doc）。
    pub search_refresher: Mutex<Option<JoinHandle<()>>>,
    /// カタログのロック（閉じたら解放する）。
    pub lock: Mutex<Option<crate::lock::CatalogLock>>,
}

impl Inner {
    /// AI マスクの推論の仕組み（初めて呼んだときに作る。作れなければ理由）。
    pub(crate) fn segmenter(&self) -> Result<Arc<dyn genzo_ml::Segmenter>, String> {
        self.segmenter
            .get_or_init(|| crate::ai_masks::build_segmenter(self))
            .clone()
    }

    /// 終了していないか。
    pub(crate) fn check_open(&self) -> Result<(), ApiError> {
        if self.closed.load(Ordering::Acquire) {
            Err(ApiError::Closed)
        } else {
            Ok(())
        }
    }

    /// カタログを使う（genzo-catalog のエラーを変換する）。
    pub(crate) fn with_catalog<T>(
        &self,
        f: impl FnOnce(&mut Catalog) -> genzo_catalog::Result<T>,
    ) -> Result<T, ApiError> {
        let mut guard = self.catalog.lock();
        let cat = guard.as_mut().ok_or(ApiError::Closed)?;
        Ok(f(cat)?)
    }

    /// カタログを使う（コア API のエラーを返す処理）。
    pub(crate) fn with_catalog_api<T>(
        &self,
        f: impl FnOnce(&mut Catalog) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let mut guard = self.catalog.lock();
        let cat = guard.as_mut().ok_or(ApiError::Closed)?;
        f(cat)
    }

    /// キャッシュ（thumbs.db・previews）を使う（エラーは [`ApiError::Cache`]。作り直せるので、カタログの
    /// 復元は案内しない）。
    pub(crate) fn with_cache<T>(
        &self,
        f: impl FnOnce(&mut CacheDb) -> genzo_catalog::Result<T>,
    ) -> Result<T, ApiError> {
        let mut guard = self.cache.lock();
        let cache = guard.as_mut().ok_or(ApiError::Closed)?;
        f(cache).map_err(|source| ApiError::Cache {
            path: self.config.thumbs_path(),
            source: Box::new(source),
        })
    }

    /// ファイル名 `name` の写真の L0 / L1 のキャッシュキーに入れる RAW デコーダの識別子（RAW 以外は `None`）。
    pub(crate) fn raw_decoder_for(&self, name: &str) -> Option<&str> {
        (genzo_catalog::pair_class(name) == genzo_catalog::PairClass::Raw)
            .then_some(self.raw_decoder.as_deref())
            .flatten()
    }

    /// ワーカーの組。
    pub(crate) fn pool(&self) -> Result<Arc<WorkerPool>, ApiError> {
        self.workers.lock().clone().ok_or(ApiError::Closed)
    }

    /// 既定のタイムゾーンのオフセット。
    pub(crate) fn default_offset(&self) -> FixedOffset {
        let minutes = self.settings.lock().default_utc_offset_minutes;
        FixedOffset::east_opt(minutes * 60).unwrap_or_else(|| FixedOffset::east_opt(0).unwrap())
    }

    /// 自動バックアップ（DATA-04）。前回から [`AUTO_BACKUP_INTERVAL`] 以上たっていれば（`force` なら
    /// 経過時間によらず）作る。世代数が 0 なら作らない。
    pub(crate) fn auto_backup(&self, force: bool) -> Result<Option<BackupEntry>, ApiError> {
        let generations = self.config.backup_generations;
        if generations == 0 {
            return Ok(None);
        }
        let dir = self.config.backup_dir();
        let owner = self.with_catalog(|c| c.backup_owner())?;
        if !force {
            let list = if dir.is_dir() {
                genzo_catalog::list_backups(&dir, &owner)?
            } else {
                Vec::new()
            };
            // このカタログのバックアップ（同じファイル名の別のカタログのもの・印のない古い形式のものは
            // 数えない。F10）のうち、今より前の日時で最も新しいもの。未来の日時のもの（時計が戻った・時計の
            // 進んだ機器で作った）は数えないので、今の状態のバックアップがなければ作る。作ったものは世代の
            // 管理で消さないので、次に開いたときは作り直さない（F09）。
            let now = Utc::now();
            let newest = list
                .iter()
                .filter(|b| owner.owns(b) && b.created_at <= now)
                .map(|b| b.created_at)
                .max();
            if let Some(newest) = newest
                && now
                    .signed_duration_since(newest)
                    .to_std()
                    .is_ok_and(|e| e < AUTO_BACKUP_INTERVAL)
            {
                return Ok(None);
            }
        }
        std::fs::create_dir_all(&dir).map_err(|e| ApiError::io(&dir, e))?;
        let info = genzo_catalog::create_backup(&self.config.catalog_path, &dir, generations)?;
        Ok(Some(info.into()))
    }
}

/// コア API（UI と CLI が共通に使う。MAINT-01）。
///
/// [`Core::open`] で開き、[`Core::close`] で閉じる（drop しても閉じる）。スレッド間で共有できる
/// （`Arc<Core>` で持つ）。
pub struct Core {
    pub(crate) inner: Arc<Inner>,
}

impl std::fmt::Debug for Core {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Core")
            .field("catalog", &self.inner.config.catalog_path)
            .field("closed", &self.inner.closed.load(Ordering::Relaxed))
            .finish_non_exhaustive()
    }
}

impl Core {
    /// カタログを開き、起動時の確認（DATA-05・DATA-07・DATA-04）をして、ワーカーを起動する。
    ///
    /// 同じカタログを別の [`Core`]（別のアプリ・CLI・同じプロセスを含む）が開いていれば
    /// [`ApiError::CatalogInUse`]（`lock` の doc）。作り直せるキャッシュ（thumbs.db・プレビューのフォルダ）
    /// を開けなくても、退避して作り直すか既定の場所に切り替えて開く（警告 [`WarningCode::CacheRebuilt`]）。
    pub fn open(config: CoreConfig) -> Result<Self, ApiError> {
        Self::open_with(config, CoreHooks::default())
    }

    /// 部品を差し替えて開く（テスト用。[`CoreHooks`]）。
    pub fn open_with(config: CoreConfig, hooks: CoreHooks) -> Result<Self, ApiError> {
        std::fs::create_dir_all(&config.data_dir).map_err(|e| ApiError::io(&config.data_dir, e))?;
        if let Some(parent) = config.catalog_path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|e| ApiError::io(parent, e))?;
        }
        let events = EventHub::default();

        // カタログの排他（1 つのカタログは 1 つのアプリだけが開く。`lock` の doc）。
        let lock = match crate::lock::acquire(&config.catalog_path)? {
            crate::lock::Acquired::Locked(l) => l,
            crate::lock::Acquired::Unsupported(l, reason) => {
                events.emit_sticky(Event::Warning {
                    code: WarningCode::CatalogLockUnavailable,
                    message: format!(
                        "このボリュームではファイルロックが使えないため、カタログを同時に開くことを防げません（{reason}）"
                    ),
                    variant_id: None,
                    path: Some(config.catalog_path.clone()),
                });
                l
            }
        };

        // カタログ（マイグレーションの前のバックアップは、自動バックアップと同じ場所に置く）。
        let backup_dir = config.backup_dir();
        std::fs::create_dir_all(&backup_dir).map_err(|e| ApiError::io(&backup_dir, e))?;
        let mut catalog = Catalog::open_with_options(
            &config.catalog_path,
            &OpenOptions {
                migration_backup_dir: Some(backup_dir),
            },
        )?;
        let report = catalog.open_report().clone();
        let previous_shutdown = match report.previous_shutdown {
            genzo_catalog::PreviousShutdown::FirstOpen => PreviousShutdown::FirstOpen,
            genzo_catalog::PreviousShutdown::Clean => PreviousShutdown::Clean,
            genzo_catalog::PreviousShutdown::Unclean => PreviousShutdown::Unclean,
        };
        if previous_shutdown == PreviousShutdown::Unclean {
            events.emit_sticky(Event::Warning {
                code: WarningCode::UncleanShutdown,
                message:
                    "前回は正常に終了しませんでした。詳細チェック（整合性の確認）をおすすめします"
                        .to_owned(),
                variant_id: None,
                path: Some(config.catalog_path.clone()),
            });
        }
        let migrated_from = report.migrated_from.filter(|&v| v > 0);
        if let Some(from) = migrated_from {
            events.emit_sticky(Event::Warning {
                code: WarningCode::CatalogMigrated,
                message: format!(
                    "カタログのスキーマを版 {from} から {} へ移行しました（移行の前のバックアップ: {:?}）",
                    report.schema_version, report.migration_backup
                ),
                variant_id: None,
                path: report.migration_backup.clone(),
            });
        }

        // ここから先で失敗したら、カタログを閉じてから返す（開いたままにすると、次に開いたときに
        // 「前回は正常に終了しなかった」と報告してしまうため）。
        let parts = match build_parts(&mut catalog, &config, &events, hooks.volumes.as_ref()) {
            Ok(p) => p,
            Err(e) => {
                if let Err(close_err) = catalog.close() {
                    tracing::warn!(error = %close_err, "起動の失敗の後にカタログを閉じられない");
                }
                return Err(e);
            }
        };
        let Parts {
            recovered,
            volume_states,
            reresolve_capture_times,
            cache_generation,
            raw_decoder,
            settings,
            thumbs,
            previews,
            pool,
            background,
            interactive,
            maintenance,
            video,
            display_previews,
            profiles,
            display,
        } = parts;
        // カメラプロファイル・ルック（DEV-17）と AI マスクのラスター（DEV-20）: 描画のたびに、現像設定の参照から
        // ライブラリ・カタログを引く。
        let catalog = Arc::new(Mutex::new(Some(catalog)));
        let ai_masks = Arc::new(crate::ai_masks::AiMaskStore::new(catalog.clone()));
        let engine = Engine::new(EngineConfig::default())?.with_profile_resolver(Arc::new(
            crate::ai_masks::Resolvers {
                profiles: profiles.clone(),
                ai_masks: ai_masks.clone(),
            },
        ));
        let proxies = crate::playback::ProxyState::open(&config.data_dir, &settings);
        let scrub_strips = crate::scrub_cache::StripState::open(&config.data_dir);
        // プリセット（DEV-29・EXP-02）: アプリのデータのフォルダ（読むだけならフォルダを作らない）。
        let presets = crate::presets::PresetStore::new(
            config
                .presets_dir
                .clone()
                .or_else(crate::presets::default_presets_dir),
        );

        let inner = Arc::new(Inner {
            config,
            catalog,
            cache: Mutex::new(Some(CacheDb { thumbs, previews })),
            events,
            workers: Mutex::new(Some(Arc::new(pool))),
            background,
            interactive,
            maintenance,
            hash: Mutex::new(crate::identity::HashJobState::default()),
            video,
            display_previews,
            proxies: Mutex::new(proxies),
            proxy_support: std::sync::OnceLock::new(),
            engine,
            profiles,
            ai_masks,
            segmenter_hook: hooks.segmenter,
            segmenter: std::sync::OnceLock::new(),
            presets,
            gpu: Mutex::new(GpuState::default()),
            display: Mutex::new(display),
            search: Arc::new(SearchShared::default()),
            develop: Arc::new(DevelopShared::default()),
            map: Mutex::new(None),
            view: crate::view::ViewShared::default(),
            jobs: JobRegistry::default(),
            plans: Mutex::new(PlanStore::default()),
            trash: hooks.trash,
            before_preview_scan: hooks.before_preview_scan,
            on_settings_update: hooks.on_settings_update,
            on_region_request: hooks.on_region_request,
            on_develop_save: hooks.on_develop_save,
            on_regenerate_start: hooks.on_regenerate_start,
            on_copy_import: hooks.on_copy_import,
            volume_probe: hooks.volumes,
            volume_states: Mutex::new(volume_states),
            on_file_op: hooks.on_file_op,
            file_ops: Mutex::new(()),
            import_run: Mutex::new(()),
            import_scan: Mutex::new(None),
            import_images: std::sync::atomic::AtomicUsize::new(0),
            scrub: crate::video_frames::ScrubState::default(),
            scrub_strips: Mutex::new(scrub_strips),
            check: Mutex::new(crate::relink::CheckJobState::default()),
            settings: Mutex::new(settings),
            settings_update: Mutex::new(()),
            reresolve_job: Mutex::new(None),
            regen_jobs: Mutex::new(HashMap::new()),
            regen_progress: Mutex::new(crate::previews::RegenProgress::default()),
            preview_focus: Mutex::new(None),
            cache_generation,
            raw_decoder,
            startup: StartupReport {
                previous_shutdown,
                migrated_from,
                recovered_file_ops: recovered,
                backup: None,
            },
            closed: AtomicBool::new(false),
            saver: Mutex::new(None),
            search_refresher: Mutex::new(None),
            lock: Mutex::new(Some(lock)),
        });

        // 自動バックアップ（DATA-04。前回から 1 日以上たっていれば）。失敗しても起動は続ける。
        let backup = match inner.auto_backup(false) {
            Ok(b) => b,
            Err(e) => {
                inner.events.emit_sticky(Event::Warning {
                    code: WarningCode::BackupFailed,
                    message: format!("自動バックアップに失敗しました: {e}"),
                    variant_id: None,
                    path: Some(inner.config.backup_dir()),
                });
                None
            }
        };
        // 起動の報告にバックアップを入れる（Inner は作った直後で、他に共有していない）。
        let mut inner = inner;
        if let Some(i) = Arc::get_mut(&mut inner) {
            i.startup.backup = backup;
        }

        // 現像設定の自動保存のスレッド（DATA-03）。
        match crate::develop::spawn_saver(&inner) {
            Ok(saver) => *inner.saver.lock() = Some(saver),
            Err(e) => {
                let _ = close_inner(&inner, CloseMode::LastChance);
                return Err(e);
            }
        }
        // 検索結果の作り直しのスレッド（3.7 節）。
        match crate::search::spawn_refresher(&inner) {
            Ok(h) => *inner.search_refresher.lock() = Some(h),
            Err(e) => {
                let _ = close_inner(&inner, CloseMode::LastChance);
                return Err(e);
            }
        }
        if reresolve_capture_times {
            crate::settings::spawn_reresolve(&inner);
        }
        // 前回作り直せなかった L0 / L1（編集の直後に終了したなど）を作り直す。
        crate::previews::regenerate_pending(&inner);
        // 見つからない写真を確かめる（FILE-04。アプリが許したときだけ）。内容のハッシュの計算と同じ 1 本の
        // スレッドで、先に動かす（ハッシュの計算は見つからないファイルを飛ばすため）。
        crate::relink::request_background_check(&inner);
        // ファイルの内容のハッシュのまだないファイル（版 10 より前から移行したカタログを含む）を、バックグラウンド
        // で計算する（ORG-03。アプリが許し、設定が有効なときだけ）。
        crate::identity::request_background_hashing(&inner);
        Ok(Self { inner })
    }

    /// 終了する: 保存待ちの現像設定を保存し、ジョブを取り消して終わるのを待ち、ワーカーを終了させ、
    /// 必要なら自動バックアップを作り、カタログに「正常に終了した」印を付けて閉じる（DATA-05）。
    ///
    /// 2 回目以降は何もしない。
    ///
    /// **保存待ちの現像設定を保存できなかったとき**（ディスクの空き容量の不足など）は、そのエラーを返し、
    /// **何も閉じない**: コアは開いたままで（[`Core::is_closed`] は `false`）、未保存の設定もメモリに残り、
    /// 自動保存も試し直す。原因を取り除いてから、もう一度 `close` を呼べる。閉じられないまま終わる（drop
    /// する）と、最後にもう一度だけ保存を試し、できなければ、保存待ちの設定を捨てて、カタログに「正常に
    /// 終了した」印を付けずに閉じる（次に開いたとき、前回の異常終了として警告する）ので、UI は、エラーを
    /// 利用者に知らせ、再試行か破棄かを選ばせること。保存の後の段階（ワーカーの終了・カタログを閉じるなど）
    /// のエラーは、閉じた後（`is_closed` が `true`）に返り、閉じ直しはできない。
    pub fn close(&self) -> Result<(), ApiError> {
        close_inner(&self.inner, CloseMode::Normal)
    }

    /// 保存待ちの現像設定を保存できなくても閉じる（[`Core::close`] が保存できずに失敗した後、利用者が
    /// 「保存せずに閉じる」を選んだとき）。最後にもう一度だけ保存を試し、できなければ保存待ちの設定を捨てて、
    /// カタログに「正常に終了した」印を付けずに閉じる（drop と同じ。次に開いたとき、前回の異常終了として
    /// 警告する）。ほかのスレッドがコアを持っていても、この呼び出しの中で閉じる。
    ///
    /// 戻ったときは常に閉じている（[`Core::is_closed`] が `true`）。エラーは、保存の後の段階（ワーカーの
    /// 終了・カタログを閉じるなど）で起きたものだけ（捨てると決めた設定の保存の失敗は返さない。ログには残す）。
    pub fn close_discarding(&self) -> Result<(), ApiError> {
        close_inner(&self.inner, CloseMode::Discard)
    }

    /// 終了しているか。[`Core::close`] が、保存待ちの現像設定の保存を終えて終了の処理に入った後（その後の段階で
    /// エラーになった場合を含む）と、drop の後は `true`。`close` がエラーを返したとき、これが `false` なら、
    /// コアは開いたままで、もう一度 `close` できる。
    pub fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::Acquire)
    }

    /// イベントの受け取り側を作る（04 の 1.5 節）。起動時の警告は、後から作った受け取り側にも届く。
    pub fn subscribe(&self) -> crossbeam_channel::Receiver<Event> {
        self.inner.events.subscribe()
    }

    /// 起動時の確認の結果。
    pub fn startup_report(&self) -> StartupReport {
        self.inner.startup.clone()
    }

    /// 起動時の警告（後から購読しても受け取れるもの）。
    pub fn startup_warnings(&self) -> Vec<Event> {
        self.inner.events.sticky()
    }

    /// 設定。
    pub fn config(&self) -> &CoreConfig {
        &self.inner.config
    }

    /// カタログのパス。
    pub fn catalog_path(&self) -> &Path {
        &self.inner.config.catalog_path
    }

    /// バックグラウンドのジョブ（P3）・ファイルの内容のハッシュの計算・現像のプレビュー（P0）・表示に要る L1 の作成がすべて終わるまで
    /// 待つ（CLI・テスト用）。
    ///
    /// ジョブの中で投入されたジョブ（取り込みの後のプレビューの作り直しなど）も待つ。内容のハッシュを
    /// バックグラウンドで計算する設定（[`CoreConfig::background_hashing`]）では、すべてのファイルを読み終える
    /// まで待つことになる。
    pub fn wait_idle(&self) {
        let schedulers = [
            &self.inner.background,
            &self.inner.interactive,
            &self.inner.maintenance,
            &self.inner.display_previews,
        ];
        loop {
            for s in schedulers {
                s.wait_idle();
            }
            if schedulers
                .iter()
                .all(|s| s.queued_count() == 0 && s.running_count() == 0)
            {
                break;
            }
        }
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        // 閉じ直せない最後の機会（保存できなくても、閉じるしかない）。
        if !self.inner.closed.load(Ordering::Acquire)
            && let Err(e) = close_inner(&self.inner, CloseMode::LastChance)
        {
            tracing::warn!(error = %e, "コアを閉じるときにエラーが起きました");
        }
    }
}

/// 終了の処理のしかた（[`close_inner`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseMode {
    /// [`Core::close`]: 保存待ちの現像設定を保存できなければ、何も閉じずにエラーを返す。
    Normal,
    /// drop: 閉じ直せない最後の機会。保存できなければ、未保存の設定を捨てて閉じ、保存のエラーも返す。
    LastChance,
    /// [`Core::close_discarding`]: 利用者が破棄を選んだ。保存できなければ捨てて閉じ、保存のエラーは返さない。
    Discard,
}

/// 終了の処理（[`Core::close`]・[`Core::close_discarding`]・drop）。`mode` が [`CloseMode::Normal`] 以外
/// なら、保存待ちの現像設定を保存できなかったときに、閉じるのをやめて、もう一度閉じられるようにせず、
/// 未保存の設定を捨てて閉じる（[`Core::close`] の doc）。
fn close_inner(inner: &Arc<Inner>, mode: CloseMode) -> Result<(), ApiError> {
    use crate::develop::ShutdownOutcome;

    let last_chance = mode != CloseMode::Normal;

    let mut first_err: Option<ApiError> = None;
    // 保存待ちの現像設定を保存できなかったか（できなければ、正常に終了した印を付けない）。
    let mut unsaved = false;
    // 1. 保存待ちの現像設定を保存する。保存できたら（または最後の機会なら）、コアを終了済みにして、自動保存
    //    のスレッドを止める。保存できずに、閉じ直せるなら、何も閉じずに戻る。
    match crate::develop::shutdown(inner, last_chance) {
        ShutdownOutcome::AlreadyClosed => return Ok(()),
        ShutdownOutcome::Kept(e) => {
            tracing::warn!(error = %e, "保存待ちの現像設定を保存できないため、閉じない");
            return Err(e);
        }
        ShutdownOutcome::Saved => {}
        ShutdownOutcome::Abandoned(e) => {
            tracing::warn!(error = %e, "保存待ちの現像設定を保存できないまま閉じる");
            unsaved = true;
            if mode != CloseMode::Discard {
                first_err = Some(e);
            }
        }
    }
    let mut keep = |r: Result<(), ApiError>| {
        if let Err(e) = r {
            tracing::warn!(error = %e, "終了の処理でエラー");
            first_err.get_or_insert(e);
        }
    };
    if let Some(h) = inner.saver.lock().take() {
        let _ = h.join();
    }
    // 2. ジョブを取り消して、終わるのを待つ（比較表示の描画・展開も取り消し、展開した入力を捨てる）。
    inner.jobs.cancel_all();
    inner.view.release();
    inner.background.shutdown_now();
    inner.interactive.shutdown_now();
    inner.maintenance.shutdown_now();
    inner.video.shutdown_now();
    inner.display_previews.shutdown_now();
    // キューから実行されずに外れたジョブも、取り消しとして記録して知らせる。
    inner.jobs.reap_unrun(inner);
    // 検索結果の作り直しのスレッドを止める（読み取り専用の接続を閉じる。カタログを閉じる前に）。
    let refresher = inner.search_refresher.lock().take();
    crate::search::stop_refresher(inner, refresher);
    // 3. ワーカーを終了させる（他に参照が残っていれば drop で強制終了する）。
    if let Some(pool) = inner.workers.lock().take()
        && let Ok(pool) = Arc::try_unwrap(pool)
    {
        keep(pool.shutdown().map_err(ApiError::from));
    }
    // 4. 自動バックアップ（DATA-04。1 日以上たっていれば、または終了時に必ず作る設定なら）。
    match inner.auto_backup(inner.config.backup_on_close) {
        Ok(_) => {}
        Err(e) => {
            inner.events.warn(
                WarningCode::BackupFailed,
                format!("自動バックアップに失敗しました: {e}"),
                None,
                Some(inner.config.backup_dir()),
            );
        }
    }
    // 5. キャッシュとカタログを閉じる（カタログに「正常に終了した」印を付ける）。
    if let Some(cache) = inner.cache.lock().take() {
        drop(cache.previews);
        keep(cache.thumbs.close().map_err(ApiError::from));
    }
    if let Some(cat) = inner.catalog.lock().take() {
        if unsaved {
            // 保存できなかった編集があるので、「正常に終了した」印は付けずに、接続だけを閉じる（次に開いたとき、
            // 前回の異常終了として警告する。DATA-05）。
            drop(cat);
        } else {
            keep(cat.close().map_err(ApiError::from));
        }
    }
    // カタログを閉じてから、ロックを解放する。
    inner.lock.lock().take();
    *inner.gpu.lock() = GpuState::closed();
    match first_err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

/// カタログを開いた後に用意する部品。
struct Parts {
    recovered: u64,
    volume_states: HashMap<genzo_model::VolumeId, crate::volumes::VolumeState>,
    reresolve_capture_times: bool,
    cache_generation: String,
    raw_decoder: Option<String>,
    settings: CoreSettings,
    thumbs: ThumbStore,
    previews: PreviewCache,
    pool: WorkerPool,
    background: Scheduler,
    interactive: Scheduler,
    maintenance: Scheduler,
    video: Scheduler,
    display_previews: Scheduler,
    profiles: Arc<crate::profiles::ProfileLibrary>,
    display: DisplayState,
}

/// 起動時の確認と部品の用意（[`Core::open_with`]）。
fn build_parts(
    catalog: &mut Catalog,
    config: &CoreConfig,
    events: &EventHub,
    probe: &dyn crate::volumes::VolumeProbe,
) -> Result<Parts, ApiError> {
    // ボリューム（FILE-03）: 以前の形式（パスから作った ID）のボリュームのフォルダを、見えるものから OS の
    // ボリューム ID のボリュームへ移し、つながっているかを確かめる（つながっていないボリュームのファイルの場所は
    // 分からないものとして扱う。ファイル操作の確定も、今のマウント先で確かめる）。
    match crate::volumes::rebind_path_volumes(catalog, probe) {
        Ok(Some(r)) => events.emit_sticky(Event::Warning {
            code: WarningCode::VolumesRebound,
            message: crate::volumes::rebind_message(&r),
            variant_id: None,
            path: None,
        }),
        Ok(None) => {}
        Err(e) => events.emit_sticky(Event::Warning {
            code: WarningCode::VolumesRebound,
            message: format!(
                "以前の形式のボリュームのフォルダを、ドライブの ID で識別するように移せませんでした（次に開いたときに試し直します）: {e}"
            ),
            variant_id: None,
            path: None,
        }),
    }
    let volume_states = crate::volumes::refresh_volumes(catalog, probe)?;
    // 終わっていないファイル操作の確定（6.4 節。DATA-07）。
    let recovered = recover_file_ops(catalog, events)?;
    // 設定（SYS-05）。既定のタイムゾーンは、まだ保存していなければ保存する。
    let settings = crate::settings::load(catalog, config, events)?;
    let offset_newly_saved =
        crate::settings::persist_default_offset(catalog, &settings, config, events)?;
    // 保存していなかった既存のカタログでは、取り込んだ時期ごとに推定のオフセットが混ざっていうるので、
    // 保存した値で推定し直す（写真がなければ不要）。
    // スキーマの版 4（utc_only）より前から移行したカタログでは、移行で utc_only にした asset（UTC の印
    // `Z` だけの撮影日時）の表示のオフセットが +00:00 のままなので、既定のタイムゾーンにする
    // （UTC は変わらない。implementation_status の No.32）。
    // どちらも、推定し直しが済んでいない印（移行では同じトランザクションで、既定のタイムゾーンの保存では
    // 保存の前に付く。genzo-catalog の STATE_CAPTURE_TIME_RERESOLVE）で判断する。推定し直しのジョブは終えたときに印を
    // 外すので、前回はジョブを終える前に終わった（強制終了・途中で閉じた）場合も、ここで推定し直す。
    let pending = catalog.capture_time_reresolve_pending()?;
    let reresolve_capture_times = if offset_newly_saved || pending {
        let has_assets = catalog.counts()?.assets > 0;
        if !has_assets {
            // 推定し直すものがない。
            catalog.set_capture_time_reresolve_pending(false)?;
        }
        has_assets
    } else {
        false
    };
    // キャッシュ（作り直せるので、開けなくてもカタログは開く。DATA-03b）。
    let (mut thumbs, mut previews) = open_caches(config, &settings, events)?;
    // キャッシュがこのカタログ（の今の世代）のものでなければ捨てる（復元の後・別のカタログ・データの
    // フォルダを残したままの catalog init。ID が再利用されるため）。
    let cache_generation = catalog.cache_generation()?;
    adopt_caches(
        &mut thumbs,
        &mut previews,
        &cache_generation,
        &config.thumbs_path(),
        events,
    )?;
    // ワーカー。RAW デコーダの識別子を確かめる（L0 / L1 のキャッシュキーの材料。確かめられなければ、
    // 本体の識別子（同じ build のワーカーなら同じ）を使う）。
    let pool = WorkerPool::new(pool_config(config)?)?;
    let raw_decoder = pool
        .ping(genzo_worker::Lane::Batch)
        .map(|p| p.raw_decoder)
        .unwrap_or_else(|_| genzo_raw::decoder_id());
    // スケジューラ（P3 と P0 で 1 つのメモリの予算を分け合う。6.1 節）。
    let budget = MemoryBudget::new(genzo_jobs::DEFAULT_NORMAL_BUDGET_BYTES);
    let background = Scheduler::with_budget(
        config
            .background_threads
            .unwrap_or(DEFAULT_BACKGROUND_THREADS)
            .max(1),
        "genzo-p3",
        budget.clone(),
    )
    .map_err(|e| ApiError::Job(e.to_string()))?;
    let interactive = Scheduler::with_budget(1, "genzo-p0", budget.clone())
        .map_err(|e| ApiError::Job(e.to_string()))?;
    // ファイルの内容のハッシュの計算（ORG-03）。読み込みの小さなバッファだけを使う（メモリの予算の枠は取らない）。
    let maintenance = Scheduler::with_budget(1, "genzo-hash", budget.clone())
        .map_err(|e| ApiError::Job(e.to_string()))?;
    // 表示に要る L1 の作成（P3 の長いジョブに待たされないよう分ける。Inner の display_previews）。
    let display_previews = Scheduler::with_budget(1, "genzo-l1", budget.clone())
        .map_err(|e| ApiError::Job(e.to_string()))?;
    // 動画の再生用のファイルの作成（VID-04）。変換は ffmpeg の子プロセスが行う（本体のメモリの予算の枠は取らない）。
    let video = Scheduler::with_budget(1, "genzo-video", budget)
        .map_err(|e| ApiError::Job(e.to_string()))?;
    // カメラプロファイル・ルック（DEV-17）: 描画のたびに、現像設定の ID からデータのフォルダのライブラリを引く
    // （エンジンに渡すのは Core::open_with。AI マスクのラスターの引き方と合わせる）。
    let profiles = Arc::new(crate::profiles::ProfileLibrary::new(&config.data_dir));
    let display = DisplayState::assumed_srgb()?;
    Ok(Parts {
        recovered,
        volume_states,
        reresolve_capture_times,
        cache_generation,
        raw_decoder,
        settings,
        thumbs,
        previews,
        pool,
        background,
        interactive,
        maintenance,
        video,
        display_previews,
        profiles,
        display,
    })
}

/// サムネイル DB（thumbs.db）とプレビューのキャッシュを開く。
///
/// - thumbs.db が壊れている・別のファイル・版が合わない場合は、`-wal`・`-shm` とともに
///   `thumbs.db.broken-<UTC の時刻>` の名前に変えて退避し（削除しない）、作り直す。ディスクの容量不足・
///   権限などのエラーでは退避しない（[`ApiError::Cache`] を返す）。
/// - 設定したプレビューのフォルダを使えない（外付けのドライブを外したなど）場合は、既定の場所
///   （`data_dir/previews`）に切り替える（起動した後に設定を変えられるように）。
/// - どちらも警告（[`WarningCode::CacheRebuilt`]）を出す。
fn open_caches(
    config: &CoreConfig,
    settings: &CoreSettings,
    events: &EventHub,
) -> Result<(ThumbStore, PreviewCache), ApiError> {
    let thumbs_path = config.thumbs_path();
    let cache_err = |path: &Path, source| ApiError::Cache {
        path: path.to_path_buf(),
        source: Box::new(source),
    };
    let thumbs = match ThumbStore::open(&thumbs_path) {
        Ok(t) => t,
        Err(e) if e.indicates_broken_database() => {
            let moved_to = move_cache_db_aside(&thumbs_path)?;
            events.emit_sticky(Event::Warning {
                code: WarningCode::CacheRebuilt,
                message: format!(
                    "サムネイルのキャッシュ（{}）を開けないため、{} に退避して作り直します（{e}）",
                    thumbs_path.display(),
                    moved_to.display()
                ),
                variant_id: None,
                path: Some(moved_to),
            });
            ThumbStore::open(&thumbs_path).map_err(|e| cache_err(&thumbs_path, e))?
        }
        Err(e) => return Err(cache_err(&thumbs_path, e)),
    };
    let previews = match PreviewCache::open(
        &settings.preview_cache_dir,
        &thumbs_path,
        settings.preview_cache_bytes,
    ) {
        Ok(p) => p,
        Err(e @ genzo_catalog::CatalogError::Io { .. })
            if settings.preview_cache_dir != config.default_preview_dir() =>
        {
            let fallback = config.default_preview_dir();
            events.emit_sticky(Event::Warning {
                code: WarningCode::CacheRebuilt,
                message: format!(
                    "プレビューのフォルダ {} を使えないため、既定の場所 {} を使います（設定で変えられます。{e}）",
                    settings.preview_cache_dir.display(),
                    fallback.display()
                ),
                variant_id: None,
                path: Some(settings.preview_cache_dir.clone()),
            });
            PreviewCache::open(&fallback, &thumbs_path, settings.preview_cache_bytes)
                .map_err(|e| cache_err(&fallback, e))?
        }
        Err(e) => return Err(cache_err(&settings.preview_cache_dir, e)),
    };
    Ok((thumbs, previews))
}

/// thumbs.db に記録する、キャッシュを作ったカタログの世代のキー。
const CACHE_META_CATALOG_GENERATION: &str = "catalog_generation";

/// キャッシュ（L0・L1・作り直し待ちの印）が、カタログの世代 `generation` のものか確かめ、違えば捨てて
/// 世代を記録する。
fn adopt_caches(
    thumbs: &mut ThumbStore,
    previews: &mut PreviewCache,
    generation: &str,
    thumbs_path: &Path,
    events: &EventHub,
) -> Result<(), ApiError> {
    let cache_err = |source| ApiError::Cache {
        path: thumbs_path.to_path_buf(),
        source: Box::new(source),
    };
    let owner = thumbs
        .meta(CACHE_META_CATALOG_GENERATION)
        .map_err(cache_err)?;
    if owner.as_deref() == Some(generation) {
        return Ok(());
    }
    let removed = thumbs.clear().map_err(cache_err)?;
    previews.reconcile().map_err(cache_err)?;
    let evicted = previews.evict_to(0, None).map_err(cache_err)?;
    thumbs
        .set_meta(CACHE_META_CATALOG_GENERATION, generation)
        .map_err(cache_err)?;
    if owner.is_some() && (removed > 0 || evicted.removed > 0) {
        events.emit_sticky(Event::Warning {
            code: WarningCode::CacheRebuilt,
            message: format!(
                "サムネイル・プレビューのキャッシュは別のカタログ（または復元の前のカタログ）のものだったため、捨てて作り直します（サムネイル {removed} 件・プレビュー {} 件）",
                evicted.removed
            ),
            variant_id: None,
            path: Some(thumbs_path.to_path_buf()),
        });
    }
    Ok(())
}

/// 壊れたキャッシュの DB（と `-wal`・`-shm`）を、`<名前>.broken-<UTC の時刻>` に変えて退避する（削除・
/// 上書きはしない）。本体の退避先を返す。
fn move_cache_db_aside(path: &Path) -> Result<std::path::PathBuf, ApiError> {
    let ts = Utc::now().format("%Y%m%dT%H%M%S%3fZ");
    let with_suffix = |p: &Path, suffix: &str| {
        let mut s = p.as_os_str().to_owned();
        s.push(suffix);
        std::path::PathBuf::from(s)
    };
    let target = with_suffix(path, &format!(".broken-{ts}"));
    if target.exists() {
        return Err(ApiError::InvalidArgument(format!(
            "退避先 {} が既にあります",
            target.display()
        )));
    }
    // 付随するファイルを先に移す（本体だけを移して `-wal` が残ると、新しい DB に適用されうるため）。
    for suffix in ["-wal", "-shm", "-journal"] {
        let from = with_suffix(path, suffix);
        if std::fs::symlink_metadata(&from).is_ok() {
            let to = with_suffix(&target, suffix);
            std::fs::rename(&from, &to).map_err(|e| ApiError::io(&from, e))?;
        }
    }
    std::fs::rename(path, &target).map_err(|e| ApiError::io(path, e))?;
    Ok(target)
}

/// ワーカーの組の設定（[`WorkerLaunch`] から）。
fn pool_config(config: &CoreConfig) -> Result<PoolConfig, ApiError> {
    let (executable, args) = match &config.worker {
        WorkerLaunch::Executable { path } => (path.clone(), Vec::new()),
        WorkerLaunch::SelfSubcommand {
            executable,
            subcommand,
        } => {
            let exe = match executable {
                Some(p) => p.clone(),
                None => std::env::current_exe().map_err(|e| {
                    ApiError::Internal(format!("本体の実行ファイルの場所が分かりません: {e}"))
                })?,
            };
            (Some(exe), vec![subcommand.into()])
        }
    };
    let mut worker = WorkerConfig {
        executable,
        args,
        test_hooks: config.worker_test_hooks,
        shm_root: config.worker_shm_dir.clone(),
        env: config.worker_env.clone(),
        ..WorkerConfig::default()
    };
    if let Some(t) = config.worker_timeouts {
        worker.timeouts = t;
    }
    if let Some(t) = config.worker_startup_timeout {
        worker.startup_timeout = t;
    }
    let mut pool = PoolConfig {
        worker,
        ..PoolConfig::default()
    };
    if let Some(n) = config.batch_workers {
        pool.batch_workers = n;
    }
    if let Some(n) = config.light_workers {
        pool.light_workers = n;
    }
    Ok(pool)
}
