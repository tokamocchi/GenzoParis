//! XMP サイドカーの書き出し・読み込み（FILE-06）。
//!
//! - **書き出し**（[`Core::write_xmp_sidecars`]）: 選んだ写真の元のファイルの隣に `名前.xmp` を書く（評価・
//!   カラーラベル・キーワード・説明のメタデータ。現像設定は書かない。genzo-media の `xmp_sidecar`）。元の
//!   ファイルは変えない。既にサイドカーがあれば飛ばす（`overwrite` なら、元のサイドカーを `名前.xmp.bak` に
//!   残してから置き換える: 他のソフトが書いた現像設定などを失わないため。`.bak` が既にあればそれは残す）。
//! - **読み込み**（[`Core::read_xmp_sidecars`]）: 選んだ写真のサイドカーを読み、書かれている項目だけを
//!   カタログに入れる（評価・カラーラベル・キーワードの追加・説明のメタデータ。書かれていない項目は変えない。
//!   キーワードは外さない）。評価 −1 は不採用のフラグにする。写真 1 枚の分は 1 つのトランザクションで入れる
//!   （値のどれかが不正なら、その写真は何も変えずに失敗として数える）。
//! - 同じ元のファイルを持つ写真（仮想コピー）は、書き出しでは 1 回だけ書く（最初に選んだものの値）。
//! - 元のファイルの場所が分からない（オフラインのボリュームなど）写真は飛ばして数える。

use std::collections::HashSet;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use genzo_catalog::ImportedValues;
use genzo_media::{
    MAX_SIDECAR_BYTES, ProtectedFiles, SidecarData, WriteOutcome, parse_sidecar, sidecar_packet,
    sidecar_path, write_atomically,
};
use genzo_model::{ConflictPolicy, Flag, Rating, VariantId};
use serde::{Deserialize, Serialize};

use crate::Core;
use crate::error::ApiError;
use crate::events::{CatalogChange, Event};
use crate::previews::variant_file;

/// サイドカーの処理で失敗した写真。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SidecarFailure {
    /// variant。
    pub variant_id: VariantId,
    /// 元のファイルの名前。
    pub name: String,
    /// 理由。
    pub message: String,
}

/// サイドカーの書き出しの結果（[`Core::write_xmp_sidecars`]）。
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SidecarWriteReport {
    /// 書いたサイドカーの数。
    pub written: u64,
    /// そのうち、既にあったサイドカーを置き換えた数（元のものは `.xmp.bak` に残した）。
    pub replaced: u64,
    /// 既にサイドカーがあるので飛ばした数。
    pub skipped_existing: u64,
    /// 元のファイルの場所が分からないので飛ばした数。
    pub skipped_offline: u64,
    /// 失敗した写真。
    pub failed: Vec<SidecarFailure>,
}

/// サイドカーの読み込みの結果（[`Core::read_xmp_sidecars`]）。
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SidecarReadReport {
    /// サイドカーの値を入れた写真の数。
    pub applied: u64,
    /// サイドカーがなかった写真の数。
    pub missing: u64,
    /// サイドカーに読める項目がなかった写真の数。
    pub empty: u64,
    /// 元のファイルの場所が分からないので飛ばした数。
    pub skipped_offline: u64,
    /// 知らない名前のカラーラベルを読み飛ばした写真の数。
    pub unknown_labels: u64,
    /// 失敗した写真。
    pub failed: Vec<SidecarFailure>,
}

/// 写真 1 枚の、サイドカーに書く値。
struct SidecarSource {
    name: String,
    original: Option<PathBuf>,
    meta: genzo_model::IptcMetadata,
    keywords: Vec<String>,
    rating: u8,
    label: Option<genzo_model::ColorLabel>,
}

/// 既にあるサイドカーを `名前.xmp.bak` に写す（`.bak` が既にあれば何もしない: 最初の元のものを残す）。
fn backup_existing(sidecar: &Path) -> std::io::Result<()> {
    let mut name = sidecar.as_os_str().to_owned();
    name.push(".bak");
    let bak = PathBuf::from(name);
    if bak.exists() {
        return Ok(());
    }
    fs::copy(sidecar, &bak).map(|_| ())
}

impl Core {
    fn sidecar_source(&self, variant_id: VariantId) -> Result<SidecarSource, ApiError> {
        self.inner.with_catalog_api(|c| {
            let f = variant_file(c, variant_id)?;
            let meta = c.asset_metadata(f.asset_id)?;
            let keywords = c.export_keywords(variant_id)?;
            let marks = c.marks_of_variants(&[variant_id])?.pop();
            Ok(SidecarSource {
                name: f.name,
                original: f.path,
                meta,
                keywords,
                rating: marks.as_ref().map_or(0, |m| m.rating.get()),
                label: marks.and_then(|m| m.color_label),
            })
        })
    }

    /// 選んだ写真の XMP サイドカーを、元のファイルの隣に書く（モジュールの doc）。元のファイルは変えない。
    ///
    /// 写真ごとの失敗（書けないフォルダなど）は結果に入れて続ける。カタログを開いていなければエラー。
    pub fn write_xmp_sidecars(
        &self,
        variant_ids: &[VariantId],
        overwrite: bool,
    ) -> Result<SidecarWriteReport, ApiError> {
        self.inner.check_open()?;
        let mut report = SidecarWriteReport::default();
        let mut seen: HashSet<PathBuf> = HashSet::new();
        for &id in variant_ids {
            let src = match self.sidecar_source(id) {
                Ok(s) => s,
                Err(e) => {
                    report.failed.push(SidecarFailure {
                        variant_id: id,
                        name: String::new(),
                        message: e.to_string(),
                    });
                    continue;
                }
            };
            let Some(original) = src.original.clone() else {
                report.skipped_offline += 1;
                continue;
            };
            let target = sidecar_path(&original);
            if !seen.insert(target.clone()) {
                continue;
            }
            let fail = |report: &mut SidecarWriteReport, message: String| {
                report.failed.push(SidecarFailure {
                    variant_id: id,
                    name: src.name.clone(),
                    message,
                });
            };
            if target == original {
                fail(
                    &mut report,
                    "元のファイルが .xmp のため、サイドカーを書けません".to_owned(),
                );
                continue;
            }
            let exists = target.exists();
            if exists && !overwrite {
                report.skipped_existing += 1;
                continue;
            }
            if exists && let Err(e) = backup_existing(&target) {
                fail(
                    &mut report,
                    format!("元のサイドカーの控え（.xmp.bak）を作れません: {e}"),
                );
                continue;
            }
            let packet = sidecar_packet(&src.meta, &src.keywords, src.rating, src.label);
            let mut protected = ProtectedFiles::new();
            protected.insert(&original);
            let policy = if overwrite {
                ConflictPolicy::Overwrite
            } else {
                ConflictPolicy::Skip
            };
            let outcome = write_atomically(&target, policy, &protected, |file| {
                file.write_all(packet.as_bytes())
                    .map_err(|e| genzo_media::MediaError::Io {
                        path: Some(target.clone()),
                        source: e,
                    })
            });
            match outcome {
                Ok(WriteOutcome::Written { replaced, .. }) => {
                    report.written += 1;
                    if replaced {
                        report.replaced += 1;
                    }
                }
                Ok(WriteOutcome::Skipped { .. }) => report.skipped_existing += 1,
                Err(e) => fail(&mut report, e.to_string()),
            }
        }
        Ok(report)
    }

    /// サイドカーから読んだ値を写真に入れる（書かれている項目だけ。1 つのトランザクション: 値のどれかが不正
    /// なら何も変えない）。
    fn apply_sidecar(&self, id: VariantId, data: &SidecarData) -> Result<(), ApiError> {
        // 階層キーワードの葉と同じ名前の、階層のないキーワードは重ねて作らない。
        let mut paths = data.keyword_paths.clone();
        for k in &data.keywords {
            if !paths.iter().any(|p| p.last() == Some(k)) {
                paths.push(vec![k.clone()]);
            }
        }
        let values = ImportedValues {
            rating: data.rating.and_then(Rating::new),
            flag: data.rejected.then_some(Flag::Rejected),
            color_label: data.label,
            keyword_paths: paths,
            metadata: data.fields.iter().map(|(f, v)| (*f, v.clone())).collect(),
        };
        let marks =
            values.rating.is_some() || values.flag.is_some() || values.color_label.is_some();
        let ids = [id];
        if marks {
            // 選別の印を変える写真は、表示中の結果に残す（書く前に。set_rating などと同じ）。
            crate::search::keep_marked(&self.inner, &ids);
        }
        self.inner
            .with_catalog(|c| c.apply_imported_values(id, &values))?;
        let mut changes = Vec::new();
        if marks {
            changes.push(CatalogChange::Marks);
        }
        if !values.keyword_paths.is_empty() {
            changes.push(CatalogChange::Keywords);
        }
        if !values.metadata.is_empty() {
            changes.push(CatalogChange::Metadata);
        }
        for change in changes {
            self.inner.events.emit(Event::CatalogChanged {
                change,
                variant_ids: ids.to_vec(),
                all: false,
            });
        }
        crate::search::refresh(&self.inner, if marks { &ids } else { &[] });
        Ok(())
    }

    /// 選んだ写真の XMP サイドカーを読み、書かれている項目をカタログに入れる（モジュールの doc）。
    ///
    /// 写真ごとの失敗（読めない XML など）は結果に入れて続ける。カタログを開いていなければエラー。
    pub fn read_xmp_sidecars(
        &self,
        variant_ids: &[VariantId],
    ) -> Result<SidecarReadReport, ApiError> {
        self.inner.check_open()?;
        let mut report = SidecarReadReport::default();
        for &id in variant_ids {
            let file = match self.inner.with_catalog_api(|c| variant_file(c, id)) {
                Ok(f) => f,
                Err(e) => {
                    report.failed.push(SidecarFailure {
                        variant_id: id,
                        name: String::new(),
                        message: e.to_string(),
                    });
                    continue;
                }
            };
            let Some(original) = file.path else {
                report.skipped_offline += 1;
                continue;
            };
            let target = sidecar_path(&original);
            let fail = |report: &mut SidecarReadReport, message: String| {
                report.failed.push(SidecarFailure {
                    variant_id: id,
                    name: file.name.clone(),
                    message,
                });
            };
            let size = match fs::metadata(&target) {
                Ok(m) if m.is_file() => m.len(),
                Ok(_) => {
                    report.missing += 1;
                    continue;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    report.missing += 1;
                    continue;
                }
                Err(e) => {
                    fail(&mut report, format!("サイドカーを確かめられません: {e}"));
                    continue;
                }
            };
            if target == original {
                report.missing += 1;
                continue;
            }
            if size > MAX_SIDECAR_BYTES {
                fail(
                    &mut report,
                    format!("サイドカーが大きすぎます（{size} バイト）"),
                );
                continue;
            }
            let text = match fs::read_to_string(&target) {
                Ok(t) => t,
                Err(e) => {
                    fail(&mut report, format!("サイドカーを読めません: {e}"));
                    continue;
                }
            };
            let data = match parse_sidecar(&text) {
                Ok(d) => d,
                Err(e) => {
                    fail(&mut report, e);
                    continue;
                }
            };
            if data.unknown_label.is_some() {
                report.unknown_labels += 1;
            }
            if data.is_empty() {
                report.empty += 1;
                continue;
            }
            match self.apply_sidecar(id, &data) {
                Ok(()) => report.applied += 1,
                Err(e) => fail(&mut report, e.to_string()),
            }
        }
        Ok(report)
    }
}
