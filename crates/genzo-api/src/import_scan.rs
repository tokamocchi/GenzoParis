//! 取り込む前の選択（IMP-02 の残り）と、取り込みの選別画面（IMP-10。`docs/import_review_design.md`）: 取り込み元の
//! フォルダの写真・動画を一覧にし、サムネイル・撮影情報・コピー先の見込みを見て、取り込むファイルを選べるように
//! する。ここにある処理は、どれも**何も登録しない・何も書かない**（元のファイルも、コピー先も、カタログも）。
//!
//! - [`Core::scan_import_sources`] は、取り込み元のフォルダ（複数でもよい）を走査して、取り込める写真・動画の一覧を
//!   作る（走査の規則は取り込みと同じ: 隠しファイル・リンク・アプリのデータのフォルダを飛ばす。`import` の
//!   `scan`）。重なるフォルダ（あるフォルダが別のフォルダの中にある）は、外側のフォルダにまとめる（同じファイルを
//!   2 回並べない）。多すぎるときは先頭の [`MAX_IMPORT_SCAN_FILES`] 件までにして、切り詰めたことを知らせる（その
//!   場合、選んで取り込むことはできず、フォルダの全体を取り込む）。結果はコアが覚える（最後の 1 回分だけ）。
//!   応答に入れる一覧は最初のまとまり（[`IMPORT_SCAN_PAGE`] 件）だけで、続きは [`Core::import_source_files`] で
//!   取る（大きな一覧を 1 回の応答に入れない）。[`Core::scan_import_source`] は 1 つのフォルダの一覧の全体を返す
//!   （CLI など）。
//! - [`Core::import_source_thumbnail`]・[`Core::import_source_preview`] は、覚えている一覧の 1 件のサムネイル
//!   （長辺 320）・大きいプレビュー（長辺 2560）。ワーカーで作る JPEG（RAW は埋め込みの JPEG、動画は代表フレーム。
//!   取り込みのときのサムネイルと同じ作り方）。**一覧の番号で指定する**（パスを受け取らない。画面からは、走査した
//!   フォルダの中の、取り込めるファイルしか読めない）。キャッシュには保存しない（まだカタログにないファイルなので）。
//! - [`Core::import_source_scrub_frame`] は、覚えている一覧の 1 件の動画のスクラブ表示（VID-05）のフレーム
//!   （長辺 320）。カタログの動画のスクラブ表示と同じ作り方（利用者の ffmpeg。`video_frames`）で、番号で指定する。
//! - [`Core::import_source_details`] は、一覧の範囲の撮影情報（撮影日時・カメラ・レンズ・露出・画素数・動画の
//!   長さ）と、**取り込み済みの見込み**を返す。見込みは、クイックハッシュ（大きさ ＋ 先頭と末尾の 64 KiB）と
//!   大きさが同じ、見つからない状態でない登録済みのファイルがあること（全体の照合はしない。読むのは 1 ファイルに
//!   つき最大 128 KiB。確定は取り込みのときの照合。IMP-04）。読んだ結果は覚えておく（同じ範囲を頼み直しても
//!   読み直さない）。
//! - [`Core::import_destination_plan`] は、詳細を読んだファイルの、コピー先のフォルダの見込み（取り込みと同じ
//!   [`crate::naming::FolderRule::folder_for`] で決める。RAW と JPEG の組は、取り込みと同じく組の基準の日時を
//!   使う）。[`Core::import_destination_name`] は 1 件の名前の見込み（連番は画面が数えて渡す。名前の衝突の回避は
//!   しない）。[`Core::import_destination_status`] は、コピー先の空きと、見込みのフォルダがすでにあるか。
//! - [`Core::import_source_features`] は、一覧の範囲の写真の画像の特徴（似た写真を見分ける dHash と、シャープさ。
//!   `culling` と同じ計算）を、サムネイル（長辺 320）を作って求め、覚える。[`Core::import_source_thumbnail`] で
//!   作ったサムネイルからも、ついでに求めて覚える。[`Core::import_source_groups`] は、撮影情報と特徴を読み終えた
//!   写真から、**連写のまとまり**（同じカメラで、撮影日時の順に続く、時刻が近くて見た目の近い写真。カメラの
//!   分からない写真は、同じ取り込み元の同じフォルダのものどうしだけ）と、その中で
//!   いちばんシャープな見込みの写真・ピントの甘い見込みの写真を返す（`docs/burst_and_focus_design.md`。選別支援
//!   （ORG-06）と同じ規則に、同じカメラの条件を足したもの）。RAW と JPEG の組は RAW の側だけを調べる。
//! - 選んだファイルだけを取り込むには、取り込みの設定の [`crate::ImportOptions::only`] に一覧の
//!   [`ImportSourceFile::rel_path`] を渡すか、[`crate::ImportOptions::only_scan`] に走査の番号と一覧の番号を渡す
//!   （走査し直した結果のうち、渡したものだけを取り込む。なくなっていたファイルは、結果の「登録しなかった
//!   ファイル」に入る）。

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use chrono::NaiveDateTime;
use genzo_catalog::text::path_key;
use genzo_catalog::{FileFacts, MediaMetadata, PairClass, pair_class};
use genzo_jobs::CancellationToken;
use genzo_media::CacheSpec;
use genzo_model::{AssetKind, FileStatus, FolderId};
use genzo_worker::{Lane, WorkerClientError};

use crate::copy_import::{camera_of, date_for, is_inside};
use crate::core::{Core, Inner};
use crate::culling::{Features, check_options, features_of_jpeg, group_similar, sharpest_and_soft};
use crate::error::ApiError;
use crate::import::{ProbeTarget, excluded_dirs, parallel_map, probe_request, scan};
use crate::naming::{NameInput, join_extension, render_stem, split_extension};
use crate::paths::absolute_lexical;
use crate::types::{
    CopySettings, CullingOptions, ImportDestinationEntry, ImportDestinationName,
    ImportDestinationPlan, ImportDestinationStatus, ImportFeatureProgress, ImportScanSelection,
    ImportSourceDetail, ImportSourceFile, ImportSourceGroup, ImportSourceGroups, ImportSourceScan,
};

/// 一覧に入れるファイルの数の上限（**仮置き**: 50,000。コアが覚える一覧と、画面の一覧の重さを抑える。取り込みの
/// 選別画面の一覧は仮想スクロール）。
pub const MAX_IMPORT_SCAN_FILES: usize = 50_000;

/// 一覧を返すまとまりの大きさ（**仮置き**: 2,000 件。[`Core::scan_import_sources`] の応答に入れる数と、
/// [`Core::import_source_files`]・[`Core::import_destination_plan`] が 1 回に返す数の上限）。
pub const IMPORT_SCAN_PAGE: usize = 2_000;

/// 詳細を 1 回に読む数の上限（**仮置き**: 256 件。1 回の呼び出しが長くかかりすぎないように）。
pub const MAX_IMPORT_DETAIL_BATCH: usize = 256;

/// 画像の特徴を 1 回に読む数の上限（**仮置き**: 64 件。1 件ごとにサムネイル（長辺 320）を作るので、詳細より重い）。
pub const MAX_IMPORT_FEATURE_BATCH: usize = 64;

/// コピー先の状態を確かめるフォルダの数の上限（**仮置き**: 10,000）。
pub const MAX_IMPORT_STATUS_FOLDERS: usize = 10_000;

/// 取り込み元のフォルダの数の上限（**仮置き**: 64）。
pub const MAX_IMPORT_SOURCES: usize = 64;

/// 小さなサムネイルの長辺（**仮置き**: 160。カメラが RAW・JPEG に埋め込む小さなサムネイルは通常 160 × 120。
/// 取り込みの選別画面は、これを先に出してから、長辺 320 のものに差し替える）。
pub const IMPORT_TINY_THUMBNAIL_EDGE: u32 = 160;

/// 取り込み元の画像（サムネイル・プレビュー）を作っている間、裏の撮影情報の読み取りが 1 件につき待つ上限
/// （**仮置き**: 1.5 秒。画面に見えるサムネイルを先に作る。上限を過ぎたら、待たずに読む）。
const DETAIL_YIELD_LIMIT: std::time::Duration = std::time::Duration::from_millis(1500);

/// 作っている取り込み元の画像の数を数える（作り終えたら戻す）。
struct ImageInFlight<'a>(&'a std::sync::atomic::AtomicUsize);

impl<'a> ImageInFlight<'a> {
    fn begin(counter: &'a std::sync::atomic::AtomicUsize) -> Self {
        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Self(counter)
    }
}

impl Drop for ImageInFlight<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// 取り込み元の画像を作っている間は、少し待つ（[`DETAIL_YIELD_LIMIT`] まで）。
fn yield_to_images(inner: &Inner) {
    let started = std::time::Instant::now();
    while inner
        .import_images
        .load(std::sync::atomic::Ordering::SeqCst)
        > 0
        && started.elapsed() < DETAIL_YIELD_LIMIT
    {
        std::thread::sleep(std::time::Duration::from_millis(4));
    }
}

/// 覚えている一覧の 1 件。
#[derive(Debug)]
struct StoredFile {
    path: PathBuf,
    file: ImportSourceFile,
    /// 読んだ詳細（[`Core::import_source_details`]）。
    detail: Option<ImportSourceDetail>,
    /// 画像の特徴（[`Core::import_source_features`]）。
    features: FeatureState,
}

/// 画像の特徴を読んだか。
#[derive(Debug, Clone, Copy, PartialEq)]
enum FeatureState {
    /// まだ読んでいない。
    Unread,
    /// 読んだ。
    Known(Features),
    /// 読めなかった（サムネイルを作れない・小さすぎる）。
    Failed,
}

/// 連写のまとまりで調べるファイルか: 写真で、RAW と JPEG の組なら RAW の側（組の JPEG は、RAW と同じ場面なので
/// 調べない。作るサムネイルの数も減る）。
fn analyzed_for_groups(f: &ImportSourceFile) -> bool {
    f.kind == AssetKind::Photo && !(f.pair.is_some() && pair_class(&f.name) == PairClass::Jpeg)
}

/// 覚えている走査の結果（サムネイル・詳細を番号で引くため）。
#[derive(Debug)]
pub(crate) struct StoredImportScan {
    id: u64,
    roots: Vec<PathBuf>,
    truncated: bool,
    files: Vec<StoredFile>,
}

/// 取り込み元のフォルダからの相対パス（区切りは `/`）。フォルダの外・UTF-8 で表せなければ `None`。
pub(crate) fn rel_path_of(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for c in rel.components() {
        match c {
            Component::Normal(s) => parts.push(s.to_str()?),
            _ => return None,
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// 相対パス（区切りは `/`）の、フォルダの部分（ファイルが取り込み元の直下なら空文字列）。
fn dir_of_rel(rel_path: &str) -> &str {
    rel_path.rsplit_once('/').map_or("", |(dir, _)| dir)
}

/// 重なる取り込み元をまとめる: 同じフォルダは 1 つにし、サブフォルダも走査するときは、別の取り込み元の中にある
/// フォルダを除く（外側のフォルダの走査に含まれるため）。順は渡した順のまま。
fn merge_roots(roots: Vec<PathBuf>, recursive: bool) -> Vec<PathBuf> {
    let same = |a: &Path, b: &Path| {
        a == b
            || matches!(
                (std::fs::canonicalize(a), std::fs::canonicalize(b)),
                (Ok(x), Ok(y)) if x == y
            )
    };
    let mut unique: Vec<PathBuf> = Vec::new();
    for r in roots {
        if !unique.iter().any(|u| same(u, &r)) {
            unique.push(r);
        }
    }
    if !recursive {
        return unique;
    }
    let all = unique.clone();
    unique.retain(|r| !all.iter().any(|outer| is_inside(r, outer)));
    unique
}

/// RAW と同時記録の JPEG の組の相手を入れる（同じ取り込み元の同じフォルダで、拡張子を除いた名前の比較キーが
/// 同じもの。1 つの RAW に 1 つの JPEG。コピー取り込みの `make_groups` と同じ規則）。
fn mark_pairs(files: &mut [StoredFile]) {
    let key = |f: &ImportSourceFile| {
        let (stem, _) = split_extension(&f.name);
        (f.source, dir_of_rel(&f.rel_path).to_owned(), path_key(stem))
    };
    let mut raw_of: HashMap<(u32, String, String), usize> = HashMap::new();
    let mut jpeg_of: HashMap<(u32, String, String), usize> = HashMap::new();
    for (i, f) in files.iter().enumerate() {
        match pair_class(&f.file.name) {
            PairClass::Raw => {
                raw_of.entry(key(&f.file)).or_insert(i);
            }
            PairClass::Jpeg => {
                jpeg_of.entry(key(&f.file)).or_insert(i);
            }
            PairClass::Other => {}
        }
    }
    for (k, &r) in &raw_of {
        if let Some(&j) = jpeg_of.get(k) {
            files[r].file.pair = Some(j as u32);
            files[j].file.pair = Some(r as u32);
        }
    }
}

/// 読むファイル（ロックの外で使う写し）。
struct DetailTask {
    index: u32,
    path: PathBuf,
    kind: AssetKind,
    name: String,
}

/// 何も読めていない詳細（日時なし・撮影情報なし）。
fn blank_detail(index: u32) -> ImportSourceDetail {
    ImportSourceDetail {
        index,
        when: None,
        by_file_time: false,
        camera: None,
        lens: None,
        iso: None,
        aperture: None,
        shutter_s: None,
        focal_mm: None,
        width: None,
        height: None,
        duration_s: None,
        imported: false,
        error: None,
    }
}

/// 1 件の詳細を読む（撮影情報と、取り込み済みの見込み）。取り消し・ワーカーを起動できない場合は `Err`。
fn read_detail(inner: &Inner, t: &DetailTask) -> Result<ImportSourceDetail, ApiError> {
    let mut detail = blank_detail(t.index);
    let facts = match FileFacts::read(&t.path) {
        Ok(f) => f,
        Err(e) => {
            detail.error = Some(format!("ファイルを読めません: {e}"));
            return Ok(detail);
        }
    };
    let mtime = std::fs::metadata(&t.path)
        .and_then(|m| m.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH);
    // 取り込み済みの見込み（クイックハッシュと大きさが同じ登録済みのファイル。全体は読まない）。
    detail.imported = inner.with_catalog(|c| {
        Ok(c.files_with_quick_hash(&facts.quick_hash)?
            .into_iter()
            .any(|rec| rec.status != FileStatus::Missing && rec.facts.size == facts.size))
    })?;
    let pool = inner.pool()?;
    let offset = inner.default_offset();
    let target = ProbeTarget {
        path: &t.path,
        kind: t.kind,
        folder: FolderId::new(0),
        name: &t.name,
    };
    // 画面に見えるサムネイルを作っている間は、そちらにワーカーを譲る。
    yield_to_images(inner);
    let request = match probe_request(
        &pool,
        &target,
        facts,
        offset,
        Lane::Light,
        &CancellationToken::new(),
    ) {
        Ok(r) => r,
        Err(WorkerClientError::Cancelled) => return Err(ApiError::Cancelled),
        Err(e) => return Err(e.into()),
    };
    let (when, by_file_time) = date_for(&request, mtime, offset);
    detail.when = Some(when);
    detail.by_file_time = by_file_time;
    detail.error = request.error.clone();
    match &request.metadata {
        MediaMetadata::Photo(p) => {
            detail.camera = camera_of(&request);
            detail.lens = p.lens.clone().filter(|s| !s.trim().is_empty());
            detail.iso = p.iso;
            detail.aperture = p.aperture;
            detail.shutter_s = p.shutter_s;
            detail.focal_mm = p.focal_mm;
            detail.width = p.width;
            detail.height = p.height;
        }
        MediaMetadata::Video(v) => {
            detail.camera = v
                .model
                .as_deref()
                .or(v.make.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            detail.width = v.width;
            detail.height = v.height;
            detail.duration_s = v.duration_s;
        }
        MediaMetadata::None => {}
    }
    Ok(detail)
}

impl StoredImportScan {
    /// 組の基準（フォルダ・名前に使う日時とカメラ。コピー取り込みの `Group::basis` と同じ: 主（RAW）と相手のうち、
    /// 撮影日時の分かる最初のもの。なければ主）。`index` の詳細をまだ読んでいなければ `None`。相手の詳細を
    /// まだ読んでいなければ、自分の詳細を使う（見込み）。
    ///
    /// `alone` なら、組の相手を見ずに自分の詳細を使う（相手を取り込まないとき。取り込みは、選んだファイルだけで
    /// 組を作るので、相手がいなければ自分が基準になる）。
    fn basis(&self, index: usize, alone: bool) -> Option<&ImportSourceDetail> {
        let f = self.files.get(index)?;
        let own = f.detail.as_ref()?;
        if alone {
            return Some(own);
        }
        let Some(pair) = f.file.pair.map(|p| p as usize) else {
            return Some(own);
        };
        // 読めなかったファイル（日時がない）は、基準にしない: 取り込みは読めないファイルを落として、残りの
        // ファイルだけで組を作る。自分が読めなかったときは、自分の詳細のまま（見込みは出さない）。相手が
        // 読めなかった・まだ読んでいないときは、自分が基準。
        let other = self
            .files
            .get(pair)
            .and_then(|p| p.detail.as_ref())
            .filter(|d| d.when.is_some());
        let (Some(other), true) = (other, own.when.is_some()) else {
            return Some(own);
        };
        // 主は RAW（組の最初）。
        let (first, second) = if pair_class(&f.file.name) == PairClass::Raw {
            (own, other)
        } else {
            (other, own)
        };
        Some(if !first.by_file_time || second.by_file_time {
            first
        } else {
            second
        })
    }

    /// コピー先のフォルダの中の相対パスの見込み（`alone` は [`StoredImportScan::basis`] と同じ）。詳細を読んだ
    /// ファイルだけ（まだなら `None`）。
    fn folder_for(&self, index: usize, settings: &CopySettings, alone: bool) -> Option<String> {
        let when = self.basis(index, alone)?.when?;
        // 組は同じフォルダにあるので、元のフォルダは自分のもので決まる。
        let source_rel = dir_of_rel(&self.files[index].file.rel_path);
        Some(settings.folder_rule.folder_for(when, source_rel))
    }

    /// 詳細をまだ読んでいないファイルの、コピー先のフォルダの仮の見込み: ファイルの更新日時（走査のときに
    /// 読んである）を、既定のタイムゾーン `offset` で読んだ日時で決める（取り込みが、撮影日時の分からない
    /// ファイルに使う日時と同じ決め方）。カメラが書いたファイルは更新日時と撮影日時がほぼ同じなので、撮影情報を
    /// 読む前に、コピー先の内訳を出せる。更新日時が分からなければ `None`。
    fn estimated_folder_for(
        &self,
        index: usize,
        settings: &CopySettings,
        offset: chrono::FixedOffset,
    ) -> Option<String> {
        let f = &self.files.get(index)?.file;
        let when = f.modified?.with_timezone(&offset).naive_local();
        Some(
            settings
                .folder_rule
                .folder_for(when, dir_of_rel(&f.rel_path)),
        )
    }
}

impl Core {
    /// 取り込み元のフォルダ（複数でもよい）を走査して、取り込める写真・動画の一覧を作る（何も登録しない。
    /// モジュールの doc）。応答の一覧は最初のまとまり（[`IMPORT_SCAN_PAGE`] 件）だけ。
    ///
    /// エラー: フォルダを読めなければ [`ApiError::FileAccess`]、フォルダでない・アプリのデータのフォルダ・
    /// フォルダが多すぎる・ないなら [`ApiError::InvalidArgument`]。
    pub fn scan_import_sources(
        &self,
        paths: &[PathBuf],
        recursive: bool,
    ) -> Result<ImportSourceScan, ApiError> {
        self.scan_sources(paths, recursive, IMPORT_SCAN_PAGE)
    }

    /// 1 つの取り込み元のフォルダを走査して、取り込める写真・動画の一覧の全体を返す（何も登録しない。
    /// [`Core::scan_import_sources`] と同じ走査で、応答に一覧の全体を入れる）。
    pub fn scan_import_source(
        &self,
        path: &Path,
        recursive: bool,
    ) -> Result<ImportSourceScan, ApiError> {
        self.scan_sources(&[path.to_path_buf()], recursive, usize::MAX)
    }

    fn scan_sources(
        &self,
        paths: &[PathBuf],
        recursive: bool,
        page: usize,
    ) -> Result<ImportSourceScan, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        if paths.is_empty() {
            return Err(ApiError::InvalidArgument(
                "取り込むフォルダを指定してください".to_owned(),
            ));
        }
        if paths.len() > MAX_IMPORT_SOURCES {
            return Err(ApiError::InvalidArgument(format!(
                "取り込むフォルダが多すぎます（{MAX_IMPORT_SOURCES} 個まで）"
            )));
        }
        let excluded = excluded_dirs(inner);
        let mut roots = Vec::with_capacity(paths.len());
        for path in paths {
            let root = absolute_lexical(path)?;
            let meta = std::fs::metadata(&root).map_err(|e| ApiError::FileAccess {
                path: root.clone(),
                message: e.to_string(),
            })?;
            if !meta.is_dir() {
                return Err(ApiError::InvalidArgument(format!(
                    "フォルダではありません: {}",
                    root.display()
                )));
            }
            if excluded.contains(&root, std::fs::canonicalize(&root).ok().as_deref()) {
                return Err(ApiError::InvalidArgument(format!(
                    "アプリのデータのフォルダ（プレビューのキャッシュ・バックアップ）は取り込めません: {}",
                    root.display()
                )));
            }
            roots.push(root);
        }
        let roots = merge_roots(roots, recursive);
        let mut total = 0u64;
        let mut unreadable = 0u64;
        let mut skipped_links = 0u64;
        let mut stored: Vec<StoredFile> = Vec::new();
        for (source, root) in roots.iter().enumerate() {
            // 走査の相対パスは使わない（ここでは取り込み元のフォルダからの相対パスを求め直す）。
            let scanned = scan(root, "", recursive, &excluded, &CancellationToken::new());
            total += scanned.files.len() as u64;
            unreadable += scanned.unreadable.len() as u64;
            skipped_links += scanned.skipped_links;
            for c in scanned.files {
                if stored.len() >= MAX_IMPORT_SCAN_FILES {
                    break;
                }
                let Some(rel_path) = rel_path_of(root, &c.path) else {
                    continue;
                };
                let meta = std::fs::metadata(&c.path).ok();
                stored.push(StoredFile {
                    file: ImportSourceFile {
                        index: stored.len() as u32,
                        rel_path,
                        name: c.name,
                        kind: c.kind,
                        size: meta.as_ref().map(std::fs::Metadata::len),
                        modified: meta
                            .and_then(|m| m.modified().ok())
                            .map(chrono::DateTime::<chrono::Utc>::from),
                        source: source as u32,
                        pair: None,
                    },
                    path: c.path,
                    detail: None,
                    features: FeatureState::Unread,
                });
            }
        }
        mark_pairs(&mut stored);
        let truncated = total > stored.len() as u64;
        let listed = stored.len() as u64;
        let files: Vec<ImportSourceFile> =
            stored.iter().take(page).map(|f| f.file.clone()).collect();
        let scan_id = {
            let mut slot = inner.import_scan.lock();
            // 番号は、前の走査より大きく、アプリを起動し直しても重ならない値にする（今の時刻のミリ秒。JavaScript の
            // 数で正確に表せる範囲）。画面はサムネイルを走査の番号と一覧の番号の URI でキャッシュするので、
            // 別の走査の同じ番号の画像を取り違えないようにする。
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(1, |d| d.as_millis().min(1 << 52) as u64);
            let id = slot.as_ref().map_or(now, |s| now.max(s.id + 1));
            *slot = Some(StoredImportScan {
                id,
                roots: roots.clone(),
                truncated,
                files: stored,
            });
            id
        };
        Ok(ImportSourceScan {
            scan_id,
            root: roots[0].clone(),
            roots,
            files,
            listed,
            truncated,
            total,
            unreadable,
            skipped_links,
        })
    }

    /// 覚えている走査の結果を使う（走査が新しいものに変わっていれば [`ApiError::NotFound`]）。
    fn with_import_scan<T>(
        &self,
        scan_id: u64,
        f: impl FnOnce(&mut StoredImportScan) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let mut slot = self.inner.import_scan.lock();
        let scan = slot
            .as_mut()
            .filter(|s| s.id == scan_id)
            .ok_or_else(|| ApiError::NotFound(format!("取り込み元の一覧 {scan_id}")))?;
        f(scan)
    }

    /// 覚えている一覧の、`offset` 番目から最大 `limit` 件（[`IMPORT_SCAN_PAGE`] 件まで）。
    pub fn import_source_files(
        &self,
        scan_id: u64,
        offset: u32,
        limit: u32,
    ) -> Result<Vec<ImportSourceFile>, ApiError> {
        self.inner.check_open()?;
        self.with_import_scan(scan_id, |scan| {
            Ok(scan
                .files
                .iter()
                .skip(offset as usize)
                .take((limit as usize).min(IMPORT_SCAN_PAGE))
                .map(|f| f.file.clone())
                .collect())
        })
    }

    /// 覚えている一覧の、`offset` 番目から最大 `limit` 件（[`MAX_IMPORT_DETAIL_BATCH`] 件まで）の詳細（撮影情報と、
    /// 取り込み済みの見込み。モジュールの doc）。読んだ結果は覚えておく。
    ///
    /// エラー: 走査の結果が新しいものに変わっていれば [`ApiError::NotFound`]。ワーカーを起動できなければ、その
    /// エラー（1 件ごとのファイル・撮影情報の読み取りの失敗は、詳細の `error` に入れる）。
    pub fn import_source_details(
        &self,
        scan_id: u64,
        offset: u32,
        limit: u32,
    ) -> Result<Vec<ImportSourceDetail>, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        let limit = (limit as usize).min(MAX_IMPORT_DETAIL_BATCH);
        let (mut known, tasks) = self.with_import_scan(scan_id, |scan| {
            let mut known = Vec::new();
            let mut tasks = Vec::new();
            for f in scan.files.iter().skip(offset as usize).take(limit) {
                match &f.detail {
                    Some(d) => known.push(d.clone()),
                    None => tasks.push(DetailTask {
                        index: f.file.index,
                        path: f.path.clone(),
                        kind: f.file.kind,
                        name: f.file.name.clone(),
                    }),
                }
            }
            Ok((known, tasks))
        })?;
        if tasks.is_empty() {
            return Ok(known);
        }
        // 軽い処理用のワーカーの半分まで使う（残りは、画面に見えるサムネイルのために空けておく）。
        let threads = (inner.pool()?.worker_count(Lane::Light) / 2).max(1);
        let read = parallel_map(&tasks, threads, |t| read_detail(inner, t));
        // 1 件の失敗（ワーカーが落ちた・起動できなかったなど）で、同じまとまりの読めた結果を捨てない: 読めた分は
        // 覚えて返し、失敗した分は理由を入れた詳細（日時なし）を返す。失敗した分は覚えないので、同じ範囲を
        // 頼み直せば読み直す。
        let mut fresh = Vec::with_capacity(read.len());
        let mut failed = Vec::new();
        for (task, r) in tasks.iter().zip(read) {
            match r {
                Ok(detail) => fresh.push(detail),
                Err(e) => failed.push(ImportSourceDetail {
                    error: Some(format!("撮影情報を読めません: {e}")),
                    ..blank_detail(task.index)
                }),
            }
        }
        // 走査が新しいものに変わっていたら、覚えない（結果も返さない。番号が別のファイルを指す）。
        self.with_import_scan(scan_id, |scan| {
            for d in &fresh {
                if let Some(f) = scan.files.get_mut(d.index as usize) {
                    f.detail = Some(d.clone());
                }
            }
            Ok(())
        })?;
        known.extend(fresh);
        known.extend(failed);
        known.sort_by_key(|d| d.index);
        Ok(known)
    }

    /// 覚えている一覧の、`offset` 番目から最大 `limit` 件（[`IMPORT_SCAN_PAGE`] 件まで）の、コピー先のフォルダの
    /// 見込み（モジュールの doc）。詳細をまだ読んでいないファイルは、ファイルの更新日時からの仮の見込み
    /// （`estimated` が真）を返す。撮影情報を読む前に内訳を出し、読めたところから置き換えられる。
    pub fn import_destination_plan(
        &self,
        scan_id: u64,
        settings: &CopySettings,
        offset: u32,
        limit: u32,
    ) -> Result<ImportDestinationPlan, ApiError> {
        self.inner.check_open()?;
        let zone = self.inner.default_offset();
        self.with_import_scan(scan_id, |scan| {
            let end = (offset as usize)
                .saturating_add((limit as usize).min(IMPORT_SCAN_PAGE))
                .min(scan.files.len());
            let entries = (offset as usize..end)
                .filter_map(|i| {
                    if scan.files[i].detail.is_none() {
                        return scan.estimated_folder_for(i, settings, zone).map(|folder| {
                            ImportDestinationEntry {
                                index: i as u32,
                                folder,
                                folder_alone: None,
                                estimated: true,
                            }
                        });
                    }
                    let folder = scan.folder_for(i, settings, false)?;
                    // 組の相手を取り込まないときのフォルダ（組のときと違う場合だけ入れる）。
                    let folder_alone = scan.files[i]
                        .file
                        .pair
                        .and_then(|_| scan.folder_for(i, settings, true))
                        .filter(|alone| *alone != folder);
                    Some(ImportDestinationEntry {
                        index: i as u32,
                        folder,
                        folder_alone,
                        estimated: false,
                    })
                })
                .collect();
            Ok(ImportDestinationPlan { entries })
        })
    }

    /// 覚えている一覧の `index` 番目のファイルの、コピー先での名前の見込み（連番は `sequence`。開始番号を足した
    /// 後の値を画面が数えて渡す。名前の衝突の回避（`-1` など）はしない）。`alone` は、RAW と JPEG の組の相手を
    /// 取り込まないとき（選んでいない・重複のため取り込まない見込み）に真にする: 取り込みは選んだファイルだけで
    /// 組を作るので、日時・カメラ・元の名前は自分のものになる。
    ///
    /// エラー: 詳細をまだ読んでいない・番号が範囲の外なら [`ApiError::NotFound`]、テンプレートの誤りは
    /// [`ApiError::InvalidArgument`]。
    pub fn import_destination_name(
        &self,
        scan_id: u64,
        settings: &CopySettings,
        index: u32,
        sequence: u64,
        alone: bool,
    ) -> Result<ImportDestinationName, ApiError> {
        self.inner.check_open()?;
        let parts = settings
            .rename
            .as_ref()
            .map(crate::naming::RenameRule::parse)
            .transpose()?;
        self.with_import_scan(scan_id, |scan| {
            let i = index as usize;
            let missing =
                || ApiError::NotFound(format!("取り込み元の一覧 {scan_id} の {index} 番目の詳細"));
            let basis = scan.basis(i, alone).ok_or_else(missing)?;
            let when: NaiveDateTime = basis.when.ok_or_else(missing)?;
            let folder = scan.folder_for(i, settings, alone).ok_or_else(missing)?;
            let f = &scan.files[i].file;
            // 名前は、組の主（RAW）の元の名前から作る（取り込みと同じ）。拡張子は自分のもの。
            let main = match f.pair {
                Some(p) if !alone && pair_class(&f.name) != PairClass::Raw => scan
                    .files
                    .get(p as usize)
                    .map_or(f.name.as_str(), |m| m.file.name.as_str()),
                _ => f.name.as_str(),
            };
            let (original_stem, _) = split_extension(main);
            let (_, ext) = split_extension(&f.name);
            let stem = match (&settings.rename, &parts) {
                (Some(rule), Some(parts)) => render_stem(
                    parts,
                    rule,
                    &NameInput {
                        original_stem,
                        when,
                        camera: basis.camera.as_deref(),
                        sequence,
                    },
                ),
                _ => original_stem.to_owned(),
            };
            Ok(ImportDestinationName {
                folder,
                name: join_extension(&stem, ext),
            })
        })
    }

    /// コピー先のフォルダ `destination` のあるドライブの空きと、その中のフォルダ `folders`（相対パス。区切りは
    /// `/`）がすでにあるか（渡した順。[`MAX_IMPORT_STATUS_FOLDERS`] 個まで）。コピー先の外を指す相対パス（`..`・
    /// 絶対パスなど）は「ない」とする。何も作らない。
    pub fn import_destination_status(
        &self,
        destination: &Path,
        folders: &[String],
    ) -> Result<ImportDestinationStatus, ApiError> {
        self.inner.check_open()?;
        if folders.len() > MAX_IMPORT_STATUS_FOLDERS {
            return Err(ApiError::InvalidArgument(format!(
                "確かめるフォルダが多すぎます（{MAX_IMPORT_STATUS_FOLDERS} 個まで）"
            )));
        }
        if destination.as_os_str().is_empty() {
            return Ok(ImportDestinationStatus {
                free_bytes: None,
                existing: vec![false; folders.len()],
            });
        }
        let destination = absolute_lexical(destination)?;
        let existing = folders
            .iter()
            .map(|rel| {
                if rel.is_empty() {
                    return destination.is_dir();
                }
                let inside = rel.split('/').all(|part| {
                    let mut components = Path::new(part).components();
                    matches!(components.next(), Some(Component::Normal(_)))
                        && components.next().is_none()
                });
                inside && destination.join(rel).is_dir()
            })
            .collect();
        Ok(ImportDestinationStatus {
            free_bytes: crate::volumes::free_space(&destination),
            existing,
        })
    }

    /// 走査の結果の番号で選んだファイル（[`crate::ImportOptions::only_scan`]）を、取り込むフォルダ `path` からの
    /// 相対パスの一覧（[`crate::ImportOptions::only`]）に直す。
    ///
    /// エラー（[`ApiError::InvalidArgument`]）: 走査の結果が新しいものに変わっている・一覧を切り詰めている・
    /// `path` が走査した取り込み元でない。
    pub(crate) fn resolve_scan_selection(
        &self,
        path: &Path,
        selection: &ImportScanSelection,
    ) -> Result<Vec<String>, ApiError> {
        let root = absolute_lexical(path)?;
        let slot = self.inner.import_scan.lock();
        let Some(scan) = slot.as_ref().filter(|s| s.id == selection.scan_id) else {
            return Err(ApiError::InvalidArgument(
                "取り込み元の一覧が変わっています。取り込むファイルを選び直してください".to_owned(),
            ));
        };
        if scan.truncated {
            return Err(ApiError::InvalidArgument(
                "取り込めるファイルが多すぎるため、選んで取り込めません（フォルダを分けてください）"
                    .to_owned(),
            ));
        }
        let Some(source) = scan.roots.iter().position(|r| *r == root) else {
            return Err(ApiError::InvalidArgument(format!(
                "選んだ一覧の取り込み元ではありません: {}",
                root.display()
            )));
        };
        Ok(selection
            .indexes
            .iter()
            .filter_map(|&i| scan.files.get(i as usize))
            .filter(|f| f.file.source as usize == source)
            .map(|f| f.file.rel_path.clone())
            .collect())
    }

    /// 覚えている走査の結果（[`Core::scan_import_sources`]）の `index` 番目のファイルのサムネイル（JPEG。長辺 320）。
    ///
    /// エラー: 走査の結果が新しいものに変わっている・番号が範囲の外なら [`ApiError::NotFound`]。ファイルを
    /// 読めない・サムネイルを作れなければ、ワーカーのエラー。
    pub fn import_source_thumbnail(&self, scan_id: u64, index: u32) -> Result<Vec<u8>, ApiError> {
        self.import_source_image(scan_id, index, CacheSpec::L0_THUMBNAIL, Lane::Light)
    }

    /// 覚えている走査の結果の `index` 番目のファイルの、小さなサムネイル（JPEG。長辺
    /// [`IMPORT_TINY_THUMBNAIL_EDGE`] まで）。カメラが埋め込んだ小さなサムネイルがあれば、ファイルの先頭だけを
    /// 読んでそれを使う（RAW は埋め込みの小さな画像、JPEG は Exif のサムネイル。大きなプレビュー・画像の全体を
    /// 読まないので速い）。上下・左右に黒い帯が付いていることがある。一覧に先に出して、
    /// [`Core::import_source_thumbnail`] に差し替える。エラーは [`Core::import_source_thumbnail`] と同じ。
    pub fn import_source_thumbnail_tiny(
        &self,
        scan_id: u64,
        index: u32,
    ) -> Result<Vec<u8>, ApiError> {
        let spec = CacheSpec {
            long_edge: IMPORT_TINY_THUMBNAIL_EDGE,
            quality: CacheSpec::L0_THUMBNAIL.quality,
        };
        self.import_source_image(scan_id, index, spec, Lane::Light)
    }

    /// 覚えている走査の結果の `index` 番目のファイルの大きいプレビュー（JPEG。長辺 2560。取り込みの選別画面の
    /// 1 枚表示。RAW は埋め込みの JPEG から作る。現像はしない）。エラーは [`Core::import_source_thumbnail`] と同じ。
    ///
    /// 対話用のワーカーで作る（バッチ用のワーカーは、裏で読んでいる撮影情報・サムネイルで埋まっていることがあり、
    /// その後ろで待たせない。選別画面を開いている間は、現像・表示が対話用のワーカーを使っていない）。
    pub fn import_source_preview(&self, scan_id: u64, index: u32) -> Result<Vec<u8>, ApiError> {
        self.import_source_image(scan_id, index, CacheSpec::L1_PREVIEW, Lane::Interactive)
    }

    fn import_source_image(
        &self,
        scan_id: u64,
        index: u32,
        spec: CacheSpec,
        lane: Lane,
    ) -> Result<Vec<u8>, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        let (path, kind) = {
            let slot = inner.import_scan.lock();
            slot.as_ref()
                .filter(|s| s.id == scan_id)
                .and_then(|s| s.files.get(index as usize))
                .map(|f| (f.path.clone(), f.file.kind))
                .ok_or_else(|| {
                    ApiError::NotFound(format!("取り込み元の一覧 {scan_id} の {index} 番目"))
                })?
        };
        let pool = inner.pool()?;
        let token = CancellationToken::new();
        // 作っている間は、裏の撮影情報の読み取りが待つ（[`yield_to_images`]）。
        let _in_flight = ImageInFlight::begin(&inner.import_images);
        let thumb = match kind {
            AssetKind::Photo => pool.thumbnail(lane, &path, spec, &token)?,
            AssetKind::Video => pool.video_thumbnail(lane, &path, spec, &token)?,
        };
        // 長辺 320 のサムネイルを作ったら、ついでに画像の特徴を求めて覚える（連写のまとまりのために、同じ画像を
        // もう 1 回作らない）。走査が新しいものに変わっていたら、覚えない。
        if kind == AssetKind::Photo && spec == CacheSpec::L0_THUMBNAIL {
            let unread = self
                .with_import_scan(scan_id, |scan| {
                    Ok(scan.files.get(index as usize).is_some_and(|f| {
                        f.features == FeatureState::Unread && analyzed_for_groups(&f.file)
                    }))
                })
                .unwrap_or(false);
            if unread {
                let state =
                    features_of_jpeg(&thumb.jpeg).map_or(FeatureState::Failed, FeatureState::Known);
                let _ = self.with_import_scan(scan_id, |scan| {
                    if let Some(f) = scan.files.get_mut(index as usize) {
                        f.features = state;
                    }
                    Ok(())
                });
            }
        }
        Ok(thumb.jpeg)
    }

    /// 覚えている走査の結果の `index` 番目の動画の、スクラブ表示（VID-05）の `frame` 番目（0 から
    /// [`crate::SCRUB_FRAMES`] − 1）のフレーム（長辺 320 の JPEG）。作り方・キャッシュ・「1 度に 1 枚」は
    /// [`Core::video_scrub_frame`] と同じ（`video_frames` のモジュールの doc）。作っている間は、裏の撮影情報の
    /// 読み取りが待つ（サムネイル・プレビューと同じ。カーソルを載せている動画を先にする）。
    ///
    /// エラー: 走査の結果が新しいものに変わっている・番号が範囲の外なら [`ApiError::NotFound`]、動画でない・
    /// フレームの番号が範囲の外・長さの分からない動画の 1 番目以降・ffmpeg がなければ
    /// [`ApiError::InvalidArgument`]、ほかのフレームを作っている間は [`ApiError::Cancelled`]。
    pub fn import_source_scrub_frame(
        &self,
        scan_id: u64,
        index: u32,
        frame: u32,
    ) -> Result<std::sync::Arc<Vec<u8>>, ApiError> {
        use crate::video_frames::{ScrubKey, scrub_jpeg, tools};
        let inner = &self.inner;
        inner.check_open()?;
        if frame >= crate::SCRUB_FRAMES {
            return Err(ApiError::InvalidArgument(format!(
                "スクラブ表示のフレームの番号は 0〜{} です",
                crate::SCRUB_FRAMES - 1
            )));
        }
        let (path, kind) = self.with_import_scan(scan_id, |scan| {
            scan.files
                .get(index as usize)
                .map(|f| (f.path.clone(), f.file.kind))
                .ok_or_else(|| {
                    ApiError::NotFound(format!("取り込み元の一覧 {scan_id} の {index} 番目"))
                })
        })?;
        if kind != AssetKind::Video {
            return Err(ApiError::InvalidArgument(
                "スクラブ表示は動画だけです".to_owned(),
            ));
        }
        let key = ScrubKey::Source(scan_id, index, frame);
        if let Some(jpeg) = inner.scrub.cache.lock().get(key) {
            return Ok(jpeg);
        }
        // 1 度に 1 枚だけ作る（待たない）。
        let Some(_one) = inner.scrub.busy.try_lock() else {
            return Err(ApiError::Cancelled);
        };
        let tools = tools(inner)?;
        let _in_flight = ImageInFlight::begin(&inner.import_images);
        let jpeg = std::sync::Arc::new(scrub_jpeg(&tools, &path, frame)?);
        inner
            .scrub
            .cache
            .lock()
            .put(key, std::sync::Arc::clone(&jpeg));
        Ok(jpeg)
    }

    /// 覚えている一覧の、`offset` 番目から最大 `limit` 件（[`MAX_IMPORT_FEATURE_BATCH`] 件まで）の写真の画像の
    /// 特徴を読んで覚える（モジュールの doc。サムネイル（長辺 320）を作って求める）。すでに読んだもの・動画・
    /// RAW と JPEG の組の JPEG は飛ばす。戻り値は、この呼び出しで読んだ数（読めなかったものを含む）と、範囲に
    /// 残っている、まだ読んでいない数（0 でなければ、同じ範囲を頼み直すと読み直す）。
    ///
    /// エラー: 走査の結果が新しいものに変わっていれば [`ApiError::NotFound`]。ワーカーを起動できなければ、その
    /// エラー（1 件ごとの失敗は「読めなかった」と覚える。ワーカーが落ちた・時間切れ・取り消しは覚えず、
    /// 「まだ読んでいない数」に入る）。
    pub fn import_source_features(
        &self,
        scan_id: u64,
        offset: u32,
        limit: u32,
    ) -> Result<ImportFeatureProgress, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        let limit = (limit as usize).min(MAX_IMPORT_FEATURE_BATCH);
        let tasks: Vec<(u32, PathBuf)> = self.with_import_scan(scan_id, |scan| {
            Ok(scan
                .files
                .iter()
                .skip(offset as usize)
                .take(limit)
                .filter(|f| f.features == FeatureState::Unread && analyzed_for_groups(&f.file))
                .map(|f| (f.file.index, f.path.clone()))
                .collect())
        })?;
        if tasks.is_empty() {
            return Ok(ImportFeatureProgress::default());
        }
        let pool = inner.pool()?;
        // 詳細と同じく、軽い処理用のワーカーの半分まで使う（残りは、画面に見えるサムネイルのために空けておく）。
        let threads = (pool.worker_count(Lane::Light) / 2).max(1);
        let read = parallel_map(&tasks, threads, |(_, path)| {
            // 画面に見えるサムネイルを作っている間は、そちらにワーカーを譲る。
            yield_to_images(inner);
            match pool.thumbnail(
                Lane::Light,
                path,
                CacheSpec::L0_THUMBNAIL,
                &CancellationToken::new(),
            ) {
                Ok(thumb) => Some(
                    features_of_jpeg(&thumb.jpeg).map_or(FeatureState::Failed, FeatureState::Known),
                ),
                Err(e) => feature_failure(&e),
            }
        });
        let mut progress = ImportFeatureProgress::default();
        self.with_import_scan(scan_id, |scan| {
            for ((index, _), state) in tasks.iter().zip(read) {
                let Some(f) = scan.files.get_mut(*index as usize) else {
                    continue;
                };
                // 待っている間に、画面のサムネイルの側で読めていたら、そちらを残す。
                if let (Some(state), FeatureState::Unread) = (state, f.features) {
                    f.features = state;
                }
                if f.features == FeatureState::Unread {
                    progress.unread += 1;
                } else {
                    progress.read += 1;
                }
            }
            Ok(())
        })?;
        Ok(progress)
    }

    /// 覚えている一覧の、連写のまとまり（モジュールの doc。何も変えない）。撮影情報（[`Core::import_source_details`]）と
    /// 画像の特徴（[`Core::import_source_features`]）を読み終えた写真だけから作る。
    ///
    /// エラー: 走査の結果が新しいものに変わっていれば [`ApiError::NotFound`]、設定が範囲外なら
    /// [`ApiError::InvalidArgument`]。
    pub fn import_source_groups(
        &self,
        scan_id: u64,
        options: &CullingOptions,
    ) -> Result<ImportSourceGroups, ApiError> {
        self.inner.check_open()?;
        check_options(options)?;
        self.with_import_scan(scan_id, |scan| Ok(scan.groups(options)))
    }
}

/// サムネイルを作れなかったときの、特徴の扱い: ファイルの側の理由（壊れている・対応していない形式・続けて
/// 失敗したのでスキップした）は「読めなかった」と覚える。それ以外（ワーカーが落ちた・起動できない・取り消し・
/// 時間切れ・ワーカーの応答や受け取ったバッファが不正）は、ワーカーの側の失敗なので覚えない（ワーカーは
/// 起動し直されている。頼み直せば読み直す）。
fn feature_failure(e: &WorkerClientError) -> Option<FeatureState> {
    matches!(
        e,
        WorkerClientError::Job(_) | WorkerClientError::Skipped { .. }
    )
    .then_some(FeatureState::Failed)
}

/// 連写のまとまりを分ける鍵（[`StoredImportScan::groups`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum CameraKey<'a> {
    /// カメラの機種（なければメーカー）。
    Known(&'a str),
    /// カメラが分からない: 取り込み元の番号と、その中のフォルダ。
    Unknown(u32, &'a str),
}

impl StoredImportScan {
    /// 連写のまとまり（[`Core::import_source_groups`]）。
    fn groups(&self, options: &CullingOptions) -> ImportSourceGroups {
        let mut out = ImportSourceGroups::default();
        // カメラごとに、(撮影日時（現地の時刻のミリ秒）, 一覧の番号, 特徴)。別のカメラの写真を挟んでも、まとまりが
        // 切れない・混ざらないように分ける。カメラの分からない写真は、「同じカメラ」とみなさない: 同じ取り込み元の
        // 同じフォルダのものどうしだけを比べる（別の取り込み元・別のフォルダの、関係のない写真を 1 つのまとまりに
        // しない）。
        let mut by_camera: HashMap<CameraKey<'_>, Vec<(i64, u32, Features)>> = HashMap::new();
        for f in self.files.iter().filter(|f| analyzed_for_groups(&f.file)) {
            let Some(detail) = &f.detail else {
                out.pending += 1;
                continue;
            };
            // 撮影日時が分からない（更新日時で代えた・読めなかった）写真は、まとまりにしない。
            let Some(when) = detail.when.filter(|_| !detail.by_file_time) else {
                out.skipped += 1;
                continue;
            };
            match f.features {
                FeatureState::Unread => out.pending += 1,
                FeatureState::Failed => out.skipped += 1,
                FeatureState::Known(features) => {
                    out.analyzed += 1;
                    let key = match detail.camera.as_deref() {
                        Some(camera) => CameraKey::Known(camera),
                        None => CameraKey::Unknown(f.file.source, dir_of_rel(&f.file.rel_path)),
                    };
                    by_camera.entry(key).or_default().push((
                        when.and_utc().timestamp_millis(),
                        f.file.index,
                        features,
                    ));
                }
            }
        }
        // (先頭の写真の撮影日時, 先頭の番号, まとまり)
        let mut found: Vec<(i64, u32, ImportSourceGroup)> = Vec::new();
        for mut photos in by_camera.into_values() {
            // 撮影日時の順（同じ時刻は一覧の番号の順）。
            photos.sort_by_key(|(t, i, _)| (*t, *i));
            let items: Vec<(i64, Features)> = photos.iter().map(|(t, _, f)| (*t, *f)).collect();
            let groups = group_similar(
                &items,
                i64::from(options.max_gap_seconds) * 1000,
                options.max_distance,
            );
            for g in groups {
                let (best_at, soft_at) = sharpest_and_soft(&items, &g, options.soft_ratio);
                let mut indexes = Vec::with_capacity(g.len());
                for &i in &g {
                    let index = photos[i].1;
                    indexes.push(index);
                    // 組の相手（JPEG）を、RAW のすぐ後に入れる。
                    if let Some(pair) = self.files[index as usize].file.pair {
                        indexes.push(pair);
                    }
                }
                found.push((
                    photos[g[0]].0,
                    photos[g[0]].1,
                    ImportSourceGroup {
                        indexes,
                        sharpest: photos[best_at].1,
                        soft: soft_at.iter().map(|&i| photos[i].1).collect(),
                    },
                ));
            }
        }
        found.sort_by_key(|(t, i, _)| (*t, *i));
        out.groups = found.into_iter().map(|(_, _, g)| g).collect();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_paths_use_forward_slashes_and_stay_inside_the_root() {
        let root = Path::new("/photos/card");
        assert_eq!(
            rel_path_of(root, &root.join("DCIM").join("100MSDCF").join("A.ARW")).as_deref(),
            Some("DCIM/100MSDCF/A.ARW")
        );
        assert_eq!(
            rel_path_of(root, &root.join("B.jpg")).as_deref(),
            Some("B.jpg")
        );
        assert_eq!(rel_path_of(root, root), None);
        assert_eq!(rel_path_of(root, Path::new("/photos/other/C.jpg")), None);
        assert_eq!(rel_path_of(root, &root.join("..").join("C.jpg")), None);
    }

    #[test]
    fn folder_part_of_a_relative_path() {
        assert_eq!(dir_of_rel("DCIM/100MSDCF/A.ARW"), "DCIM/100MSDCF");
        assert_eq!(dir_of_rel("B.jpg"), "");
    }

    #[test]
    fn nested_and_repeated_roots_are_merged_only_when_recursive() {
        let dir = tempfile::tempdir().unwrap();
        let outer = dir.path().join("card");
        let inner = outer.join("DCIM");
        let other = dir.path().join("other");
        for d in [&inner, &other] {
            std::fs::create_dir_all(d).unwrap();
        }
        let all = vec![inner.clone(), outer.clone(), other.clone(), outer.clone()];
        assert_eq!(
            merge_roots(all.clone(), true),
            vec![outer.clone(), other.clone()]
        );
        assert_eq!(merge_roots(all, false), vec![inner, outer, other]);
    }

    fn stored(index: u32, source: u32, rel_path: &str) -> StoredFile {
        let name = rel_path.rsplit('/').next().unwrap().to_owned();
        StoredFile {
            path: PathBuf::from(rel_path),
            file: ImportSourceFile {
                index,
                rel_path: rel_path.to_owned(),
                name,
                kind: AssetKind::Photo,
                size: None,
                modified: None,
                source,
                pair: None,
            },
            detail: None,
            features: FeatureState::Unread,
        }
    }

    #[test]
    fn raw_and_jpeg_pair_within_the_same_source_and_folder() {
        let mut files = vec![
            stored(0, 0, "a/DSC1.ARW"),
            stored(1, 0, "a/DSC1.JPG"),
            stored(2, 0, "b/DSC1.JPG"),
            stored(3, 1, "a/DSC1.JPG"),
            stored(4, 0, "a/DSC2.ARW"),
        ];
        mark_pairs(&mut files);
        let pairs: Vec<Option<u32>> = files.iter().map(|f| f.file.pair).collect();
        assert_eq!(pairs, vec![Some(1), Some(0), None, None, None]);
    }

    fn detail(index: u32, when: &str, by_file_time: bool) -> ImportSourceDetail {
        ImportSourceDetail {
            index,
            when: Some(when.parse().unwrap()),
            by_file_time,
            camera: None,
            lens: None,
            iso: None,
            aperture: None,
            shutter_s: None,
            focal_mm: None,
            width: None,
            height: None,
            duration_s: None,
            imported: false,
            error: None,
        }
    }

    #[test]
    fn destination_folders_follow_the_rule_and_the_pair_basis() {
        let mut files = vec![
            stored(0, 0, "DCIM/DSC1.ARW"),
            stored(1, 0, "DCIM/DSC1.JPG"),
            stored(2, 0, "DCIM/DSC2.JPG"),
        ];
        mark_pairs(&mut files);
        // RAW は撮影日時が分からず（更新日時）、JPEG は分かる: 組の基準は JPEG の日時。
        files[0].detail = Some(detail(0, "2026-11-23T09:00:00", true));
        files[1].detail = Some(detail(1, "2026-11-21T10:42:07", false));
        let scan = StoredImportScan {
            id: 1,
            roots: vec![PathBuf::from("/card")],
            truncated: false,
            files,
        };
        let settings = |folder_rule| CopySettings {
            destination: PathBuf::from("/photos"),
            folder_rule,
            rename: None,
        };
        let by_date = settings(crate::naming::FolderRule::YearDate);
        assert_eq!(
            scan.folder_for(0, &by_date, false).as_deref(),
            Some("2026/2026-11-21")
        );
        assert_eq!(
            scan.folder_for(1, &by_date, false).as_deref(),
            Some("2026/2026-11-21")
        );
        // 詳細をまだ読んでいないファイルは、見込みを出さない。
        assert_eq!(scan.folder_for(2, &by_date, false), None);
        // 詳細を読む前の仮の見込みは、更新日時を既定のタイムゾーンで読んだ日付（更新日時が分からなければ出さない）。
        let jst = chrono::FixedOffset::east_opt(9 * 3600).unwrap();
        assert_eq!(scan.estimated_folder_for(2, &by_date, jst), None);
        let mut with_time = stored(0, 0, "DCIM/DSC9.JPG");
        // UTC の 11-21 20:00 は、日本時間の 11-22 05:00。
        with_time.file.modified = Some("2026-11-21T20:00:00Z".parse().unwrap());
        let timed = StoredImportScan {
            id: 2,
            roots: vec![PathBuf::from("/card")],
            truncated: false,
            files: vec![with_time],
        };
        assert_eq!(
            timed.estimated_folder_for(0, &by_date, jst).as_deref(),
            Some("2026/2026-11-22")
        );
        assert_eq!(
            timed
                .estimated_folder_for(0, &by_date, chrono::FixedOffset::east_opt(0).unwrap())
                .as_deref(),
            Some("2026/2026-11-21")
        );
        // 読めなかった相手（日時がない）は、組の基準にしない: 読めたほうの日時で決める。
        let mut broken = StoredImportScan {
            id: 3,
            roots: vec![PathBuf::from("/card")],
            truncated: false,
            files: vec![stored(0, 0, "DCIM/DSC1.ARW"), stored(1, 0, "DCIM/DSC1.JPG")],
        };
        mark_pairs(&mut broken.files);
        let mut unreadable = detail(0, "2026-11-23T09:00:00", false);
        unreadable.when = None;
        unreadable.error = Some("読めません".to_owned());
        broken.files[0].detail = Some(unreadable);
        broken.files[1].detail = Some(detail(1, "2026-11-22T08:00:00", true));
        assert_eq!(
            broken.folder_for(1, &by_date, false).as_deref(),
            Some("2026/2026-11-22")
        );
        assert_eq!(broken.folder_for(0, &by_date, false), None);
        // 組の相手を取り込まないときは、自分の日時（RAW は更新日時の 11-23）。
        assert_eq!(
            scan.folder_for(0, &by_date, true).as_deref(),
            Some("2026/2026-11-23")
        );
        assert_eq!(
            scan.folder_for(1, &by_date, true).as_deref(),
            Some("2026/2026-11-21")
        );
        assert_eq!(
            scan.folder_for(0, &settings(crate::naming::FolderRule::Source), false)
                .as_deref(),
            Some("DCIM")
        );
    }

    /// 撮影情報（時刻・カメラ）と特徴（dHash・シャープさ）を読んだ写真。
    fn shot(
        index: u32,
        name: &str,
        time: &str,
        camera: &str,
        hash: u64,
        sharpness: f32,
    ) -> StoredFile {
        let mut f = stored(index, 0, name);
        f.detail = Some(ImportSourceDetail {
            camera: Some(camera.to_owned()),
            ..detail(index, &format!("2026-11-21T{time}"), false)
        });
        f.features = FeatureState::Known(Features { hash, sharpness });
        f
    }

    fn scan_of(mut files: Vec<StoredFile>) -> StoredImportScan {
        mark_pairs(&mut files);
        StoredImportScan {
            id: 1,
            roots: vec![PathBuf::from("/card")],
            truncated: false,
            files,
        }
    }

    #[test]
    fn bursts_are_grouped_per_camera_and_the_soft_ones_are_found() {
        let scan = scan_of(vec![
            // カメラ A の連写 3 枚（2 枚目が甘い）。間に、カメラ B の写真が挟まる。
            shot(0, "A1.JPG", "10:00:00", "A", 0b1111, 10.0),
            shot(1, "B1.JPG", "10:00:01", "B", 0b1111, 10.0),
            shot(2, "A2.JPG", "10:00:02", "A", 0b1110, 4.0),
            shot(3, "A3.JPG", "10:00:04", "A", 0b1111, 12.0),
            // 同じカメラ・近い時刻でも、見た目が違う。
            shot(4, "A4.JPG", "10:00:06", "A", u64::MAX, 10.0),
            // 時刻が離れている。
            shot(5, "A5.JPG", "11:00:00", "A", 0b1111, 10.0),
        ]);
        let got = scan.groups(&CullingOptions::default());
        assert_eq!(
            got.groups,
            vec![ImportSourceGroup {
                indexes: vec![0, 2, 3],
                sharpest: 3,
                soft: vec![2],
            }]
        );
        assert_eq!((got.analyzed, got.pending, got.skipped), (6, 0, 0));
    }

    #[test]
    fn only_failures_of_the_file_itself_are_remembered_as_unreadable_features() {
        use genzo_worker::{WorkerError, WorkerErrorKind};
        // ファイルの側の理由: 「読めなかった」と覚える。
        assert_eq!(
            feature_failure(&WorkerClientError::Job(WorkerError::new(
                WorkerErrorKind::Decode,
                "x"
            ))),
            Some(FeatureState::Failed)
        );
        assert_eq!(
            feature_failure(&WorkerClientError::Skipped {
                path: PathBuf::from("a.jpg"),
                failures: 3,
            }),
            Some(FeatureState::Failed)
        );
        // ワーカーの側の失敗: 覚えない（頼み直せば読み直す）。
        for e in [
            WorkerClientError::Protocol("x".to_owned()),
            WorkerClientError::Cancelled,
            WorkerClientError::Spawn("x".to_owned()),
            WorkerClientError::Crashed {
                detail: "x".to_owned(),
                stderr_tail: String::new(),
            },
        ] {
            assert_eq!(feature_failure(&e), None, "{e:?}");
        }
    }

    #[test]
    fn photos_without_a_camera_are_grouped_only_within_the_same_source_folder() {
        let mut files = vec![
            // 同じ取り込み元の同じフォルダ（カメラなし）: まとまる。
            shot(0, "scan/a1.jpg", "10:00:00", "", 3, 10.0),
            shot(1, "scan/a2.jpg", "10:00:01", "", 3, 10.0),
            // 別のフォルダ・別の取り込み元（カメラなし）: 時刻と見た目が近くても、混ぜない。
            shot(2, "other/b1.jpg", "10:00:02", "", 3, 10.0),
            shot(3, "scan/c1.jpg", "10:00:03", "", 3, 10.0),
        ];
        for f in &mut files {
            f.detail.as_mut().unwrap().camera = None;
        }
        files[3].file.source = 1;
        let got = scan_of(files).groups(&CullingOptions::default());
        assert_eq!(
            got.groups,
            vec![ImportSourceGroup {
                indexes: vec![0, 1],
                sharpest: 0,
                soft: vec![],
            }]
        );
        assert_eq!((got.analyzed, got.pending, got.skipped), (4, 0, 0));
    }

    #[test]
    fn pairs_are_analyzed_by_the_raw_side_and_unread_photos_are_pending() {
        let mut files = vec![
            // RAW と JPEG の組が 2 つ続く（JPEG の側は調べない。まとまりには、RAW のすぐ後に入る）。
            shot(0, "DSC1.ARW", "10:00:00", "A", 7, 10.0),
            stored(1, 0, "DSC1.JPG"),
            shot(2, "DSC2.ARW", "10:00:01", "A", 7, 9.0),
            stored(3, 0, "DSC2.JPG"),
            // 撮影情報をまだ読んでいない・特徴をまだ読んでいない。
            stored(4, 0, "DSC3.ARW"),
            shot(5, "DSC4.ARW", "10:00:03", "A", 7, 10.0),
            // 撮影日時が分からない（更新日時で代えた）・サムネイルを作れなかった・動画。
            shot(6, "DSC5.ARW", "10:00:04", "A", 7, 10.0),
            shot(7, "DSC6.ARW", "10:00:05", "A", 7, 10.0),
            shot(8, "C0001.MP4", "10:00:06", "A", 7, 10.0),
        ];
        files[5].features = FeatureState::Unread;
        files[6].detail.as_mut().unwrap().by_file_time = true;
        files[7].features = FeatureState::Failed;
        files[8].file.kind = AssetKind::Video;
        let mut scan = scan_of(files);
        let got = scan.groups(&CullingOptions::default());
        assert_eq!(
            got.groups,
            vec![ImportSourceGroup {
                indexes: vec![0, 1, 2, 3],
                sharpest: 0,
                soft: vec![],
            }]
        );
        assert_eq!((got.analyzed, got.pending, got.skipped), (2, 2, 2));

        // 読み進むと、まとまりが伸びる。
        scan.files[5].features = FeatureState::Known(Features {
            hash: 7,
            sharpness: 20.0,
        });
        let got = scan.groups(&CullingOptions::default());
        assert_eq!(got.groups.len(), 1);
        assert_eq!(got.groups[0].indexes, vec![0, 1, 2, 3, 5]);
        assert_eq!(got.groups[0].sharpest, 5);
        // 20 の 0.7 倍（14）に満たない 2 枚が、甘い見込み。
        assert_eq!(got.groups[0].soft, vec![0, 2]);
        assert_eq!((got.analyzed, got.pending, got.skipped), (3, 1, 2));
    }
}
