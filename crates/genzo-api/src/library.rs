//! 選別（LIB-04）・キャプションと説明のメタデータの編集（LIB-15）・メタデータの表示（LIB-14）・
//! フォルダ（LIB-06）・ファイルの状態の確認（04 の 3.3 節）。

use std::path::Path;
use std::sync::Arc;

use genzo_catalog::{FileFacts, FileRecord};
use genzo_model::{ColorLabel, FileStatus, Flag, MetadataField, Rating, VariantId};
use genzo_worker::Lane;

use crate::core::{Core, Inner};
use crate::error::ApiError;
use crate::events::{CatalogChange, Event};
use crate::import::{ProbeTarget, media_kind, probe_request};
use crate::paths::join_rel;
use crate::types::{
    CatalogSchema, CatalogStats, FileCheckReport, FileInfo, FileIssue, FolderInfo, GpsSource,
    MetadataSummary, StackInfo, VariantBrief, VariantDetails, VariantMarks, VariantSummary,
};

/// 選別の操作の後: カタログの変更を知らせ、表示中の検索結果を作り直す（変えた variant は残す。3.7 節）。
fn after_marks(inner: &Inner, change: CatalogChange, ids: &[VariantId]) {
    inner.events.emit(Event::CatalogChanged {
        change,
        variant_ids: ids.to_vec(),
        all: false,
    });
    crate::search::refresh(inner, ids);
}

impl Core {
    /// 写真の選別の印（評価・フラグ・カラーラベル）を、`variant_ids` と同じ順で返す（LIB-04。画面が変える前の
    /// 値を覚えて、選別の取り消し（Ctrl / ⌘ + Z）と評価の上げ下げに使う）。存在しない写真は飛ばす。
    pub fn variant_marks(&self, variant_ids: &[VariantId]) -> Result<Vec<VariantMarks>, ApiError> {
        self.inner.check_open()?;
        let marks = self
            .inner
            .with_catalog(|c| c.marks_of_variants(variant_ids))?;
        Ok(marks.into_iter().map(VariantMarks::from).collect())
    }

    /// 評価を一括で変える（LIB-04）。変えた variant の数を返す。
    pub fn set_rating(&self, variant_ids: &[VariantId], rating: Rating) -> Result<usize, ApiError> {
        self.inner.check_open()?;
        crate::search::keep_marked(&self.inner, variant_ids);
        let n = self
            .inner
            .with_catalog(|c| c.set_rating(variant_ids, rating))?;
        after_marks(&self.inner, CatalogChange::Marks, variant_ids);
        Ok(n)
    }

    /// フラグ（採用 / 不採用）を一括で変える（LIB-04）。
    pub fn set_flag(&self, variant_ids: &[VariantId], flag: Flag) -> Result<usize, ApiError> {
        self.inner.check_open()?;
        crate::search::keep_marked(&self.inner, variant_ids);
        let n = self.inner.with_catalog(|c| c.set_flag(variant_ids, flag))?;
        after_marks(&self.inner, CatalogChange::Marks, variant_ids);
        Ok(n)
    }

    /// カラーラベルを一括で変える（`None` でラベルなし。LIB-04）。
    pub fn set_color_label(
        &self,
        variant_ids: &[VariantId],
        label: Option<ColorLabel>,
    ) -> Result<usize, ApiError> {
        self.inner.check_open()?;
        crate::search::keep_marked(&self.inner, variant_ids);
        let n = self
            .inner
            .with_catalog(|c| c.set_color_label(variant_ids, label))?;
        after_marks(&self.inner, CatalogChange::Marks, variant_ids);
        Ok(n)
    }

    /// キャプションを一括で変える（asset に付ける。`None` または空白だけで削除）。変えた asset の数を
    /// 返す。テキスト検索の索引も更新する（3.6 節）。
    pub fn set_caption(
        &self,
        variant_ids: &[VariantId],
        caption: Option<&str>,
    ) -> Result<usize, ApiError> {
        self.inner.check_open()?;
        let n = self.inner.with_catalog(|c| {
            let assets = c.assets_of_variants(variant_ids)?;
            for &a in &assets {
                c.set_caption(a, caption)?;
            }
            Ok(assets.len())
        })?;
        // キャプションは選別の条件ではないので、条件に合わなくなったものは残さない。
        self.inner.events.emit(Event::CatalogChanged {
            change: CatalogChange::Caption,
            variant_ids: variant_ids.to_vec(),
            all: false,
        });
        crate::search::refresh(&self.inner, &[]);
        Ok(n)
    }

    /// 説明のメタデータ（タイトル・キャプション・作成者・著作権など。LIB-15）を一括で変える（asset に付ける。
    /// 1 つのトランザクション）。
    ///
    /// `changes` は（項目、値）の並びで、並べた項目だけを変える（`None`・空白だけなら削除）。値は
    /// genzo-model の `normalize_metadata_value` で整える（前後の空白・制御文字を除く。上限 2,000 文字）。
    /// 変えた asset の数を返す（同じ asset の仮想コピーは 1 つに数える）。値が不正なら種類
    /// `invalid_input` のエラー（[`ApiError::Catalog`]）で、何も変えない。テキスト検索の索引も更新する
    /// （3.6 節）。
    /// 元のファイルには書かない。
    pub fn set_metadata(
        &self,
        variant_ids: &[VariantId],
        changes: &[(MetadataField, Option<String>)],
    ) -> Result<usize, ApiError> {
        self.inner.check_open()?;
        let changes: Vec<(MetadataField, Option<&str>)> =
            changes.iter().map(|(f, v)| (*f, v.as_deref())).collect();
        let n = self.inner.with_catalog(|c| {
            let assets = c.assets_of_variants(variant_ids)?;
            c.set_asset_metadata(&assets, &changes)
        })?;
        self.inner.events.emit(Event::CatalogChanged {
            change: CatalogChange::Metadata,
            variant_ids: variant_ids.to_vec(),
            all: false,
        });
        // テキスト検索の条件に合わなくなったものは残さない（キャプションと同じ）。
        crate::search::refresh(&self.inner, &[]);
        Ok(n)
    }

    /// 複数の写真の説明のメタデータのまとめ（項目ごとに、共通の値か、写真によって異なるか。LIB-15 の
    /// 一括編集の画面用）。
    pub fn metadata_summary(&self, variant_ids: &[VariantId]) -> Result<MetadataSummary, ApiError> {
        self.inner.check_open()?;
        self.inner.with_catalog(|c| {
            let assets = c.assets_of_variants(variant_ids)?;
            Ok(MetadataSummary::from(c.metadata_summary(&assets)?))
        })
    }

    /// variant の詳細（メタデータの表示。LIB-14）。位置（`gps`）は使う位置（後から付けた位置があればそれ。
    /// LIB-21）。
    pub fn variant_details(&self, variant_id: VariantId) -> Result<VariantDetails, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        let (summary, asset, metadata, files, variants, stack) = inner.with_catalog_api(|c| {
            let s = c
                .variant_summaries(&[variant_id])?
                .pop()
                .ok_or_else(|| ApiError::NotFound(format!("variant {variant_id}")))?;
            let a = c.asset(s.asset_id)?;
            let m = c.asset_metadata(s.asset_id)?;
            let variants: Vec<VariantBrief> = c
                .variants_of_asset(s.asset_id)?
                .into_iter()
                .map(|v| VariantBrief {
                    variant_id: v.id,
                    is_master: v.is_master,
                    name: v.name,
                })
                .collect();
            let stack = c
                .stacks_of_variants(&[variant_id])?
                .pop()
                .map(StackInfo::from);
            let mut files = Vec::new();
            for f in c.files_of_asset(s.asset_id)? {
                files.push(FileInfo {
                    file_id: f.id,
                    role: f.role,
                    path: c.file_location(f.id)?.absolute_path(),
                    size: f.facts.size,
                    status: f.status,
                    status_reason: f.status_reason,
                    full_hash: f.full_hash,
                });
            }
            Ok((s, a, m, files, variants, stack))
        })?;
        let rev = inner.with_cache(|c| c.thumbs.cache_key(variant_id))?;
        // 使う位置（後から付けた位置があればそれ。LIB-21）と、カメラ（ファイル）の位置。
        let gps = asset.effective_gps();
        let gps_source = GpsSource::of(asset.assigned_gps, asset.gps);
        Ok(VariantDetails {
            summary: VariantSummary::from_catalog(summary, rev),
            camera_serial: asset.camera_serial,
            iso: asset.iso,
            aperture: asset.aperture,
            shutter_s: asset.shutter_s,
            focal_mm: asset.focal_mm,
            gps,
            gps_source,
            camera_gps: asset.gps,
            caption: asset.caption,
            metadata,
            video: asset.video,
            files,
            variants,
            stack,
        })
    }

    /// カタログの件数とスキーマの版（CLI の `catalog info` など。数え方は genzo-catalog の
    /// `Catalog::counts`）。
    pub fn catalog_stats(&self) -> Result<CatalogStats, ApiError> {
        self.inner.check_open()?;
        self.inner.with_catalog(|c| {
            let counts = c.counts()?;
            Ok(CatalogStats {
                schema_version: c.schema_version()?,
                assets: counts.assets,
                variants: counts.variants,
                files: counts.files,
                history_entries: counts.history_entries,
                stacks: c.stack_count()?,
            })
        })
    }

    /// カタログの構造（表・列・索引・ビュー・トリガーと公開ビュー。ORG-07。読むだけ）。文書は
    /// docs/catalog_schema.md。
    pub fn catalog_schema(&self) -> Result<CatalogSchema, ApiError> {
        self.inner.check_open()?;
        self.inner
            .with_catalog(|c| Ok(CatalogSchema::from(c.describe_schema()?)))
    }

    /// 登録されているフォルダ（LIB-06。ボリュームごと、相対パスの順）。ボリュームのつながり（FILE-03）・
    /// 見つからない印と見つからないファイルの数（FILE-04）を含む。
    pub fn folders(&self) -> Result<Vec<FolderInfo>, ApiError> {
        self.inner.check_open()?;
        self.inner.with_catalog(|c| {
            let mounts: std::collections::HashMap<genzo_model::VolumeId, Option<String>> = c
                .volume_records()?
                .into_iter()
                .map(|v| (v.id, v.last_mount_path))
                .collect();
            let missing = c.missing_file_counts()?;
            let mut out = Vec::new();
            for r in c.folder_records()? {
                let f = r.folder;
                let mount = mounts.get(&f.volume_id).cloned().flatten();
                out.push(FolderInfo {
                    folder_id: f.id,
                    volume_id: f.volume_id,
                    parent_id: f.parent_id,
                    path: mount
                        .as_deref()
                        .map(|m| join_rel(std::path::Path::new(m), &f.rel_path, "")),
                    online: !c.is_volume_offline(f.volume_id),
                    missing: r.status == genzo_model::FolderStatus::Missing,
                    missing_files: missing.get(&f.id).copied().unwrap_or(0),
                    rel_path: f.rel_path,
                });
            }
            Ok(out)
        })
    }

    /// 指定した variant のファイルの状態を確かめる（3.3 節「表示したときに確認」）。
    ///
    /// - 見つからなければ（NotFound。フォルダごと見えない場合を含む）`status = missing` にする。権限が
    ///   ないなど、ないと言えない理由で状態を確かめられないファイルは、状態を変えない（`report.ok` に数える）。
    /// - 見つかったら、サイズ・更新日時が変わっていればクイックハッシュを求め直し、内容の変化を検知したら
    ///   **メタデータ（寸法・撮影日時など）をワーカーで読み直して登録し直す**（取り込みと同じ経路。
    ///   リビジョンを上げてキャッシュを無効にする。4.1 節。読めなければ `status = error`）。見つからなかった
    ///   ファイルが同じ内容で戻っていれば `status = ok` に戻す（読めなかったファイルの `error` は、内容が
    ///   同じならそのまま）。読めずに登録した（メタデータが空の）asset は、戻ったときに読み直す
    ///   （implementation_status の No.45）。
    pub fn check_files(&self, variant_ids: &[VariantId]) -> Result<FileCheckReport, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        let files = inner.with_catalog_api(|c| {
            let mut out = Vec::new();
            for a in c.assets_of_variants(variant_ids)? {
                for f in c.files_of_asset(a)? {
                    let path = c.file_location(f.id)?.absolute_path();
                    out.push((f, path));
                }
            }
            Ok(out)
        })?;
        let mut report = FileCheckReport::default();
        let mut changed_assets: Vec<genzo_model::AssetId> = Vec::new();
        let token = genzo_jobs::CancellationToken::new();
        for (f, path) in files {
            report.checked += 1;
            let Some(path) = path else {
                continue;
            };
            match refresh_file(inner, &f, &path, Lane::Batch, &token) {
                Ok(Refreshed::Missing) => {
                    if f.status != FileStatus::Missing {
                        inner.with_catalog(|c| {
                            c.set_file_status(
                                f.id,
                                FileStatus::Missing,
                                Some("ファイルが見つかりません"),
                            )
                        })?;
                        changed_assets.push(f.asset_id);
                    }
                    report.missing.push(FileIssue {
                        path,
                        reason: "ファイルが見つかりません".to_owned(),
                    });
                }
                Ok(Refreshed::Unchanged) => report.ok += 1,
                Ok(Refreshed::Restored) => {
                    report.ok += 1;
                    changed_assets.push(f.asset_id);
                }
                Ok(Refreshed::Changed) => {
                    report.ok += 1;
                    report.changed.push(path);
                    changed_assets.push(f.asset_id);
                }
                // 読めない（状態を確かめられない・ハッシュを求められない）ファイルは、今の状態のまま。
                Err(ApiError::FileAccess { path, message }) => {
                    tracing::warn!(path = %path.display(), %message, "ファイルを確かめられません（状態は変えない）");
                    report.ok += 1;
                }
                Err(e) => return Err(e),
            }
        }
        after_files_changed(inner, &changed_assets)?;
        Ok(report)
    }
}

/// ファイルをディスクと照合した結果（[`refresh_file`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refreshed {
    /// 変化はない（読めなかったファイルで、内容が同じものを含む）。
    Unchanged,
    /// 見つからない（`metadata` が NotFound か、通常のファイルでない。状態は変えていない。呼び出し側が
    /// `status = missing` にする）。権限がないなど、ないと言えない場合は、これではなくエラーにする。
    Missing,
    /// 見つからなかったファイルが、同じ内容で戻った（`status = ok` にした。メタデータが空の asset は
    /// 読み直した。読めなければ `status = error`）。
    Restored,
    /// 内容が変わった（メタデータを読み直して登録し直した。リビジョンが上がった）。
    Changed,
}

/// 1 つのファイルをディスクと照合する（3.3 節。[`Core::check_files`]・現像を開く・書き出し・作り直しで
/// 共通）。
///
/// サイズ・更新日時が記録と同じで、見つからない印もなければ、何もしない。違えば、クイックハッシュを
/// 求め、内容が変わっていればワーカーでメタデータを読み直し、取り込みと同じ経路（`register_file`。
/// リビジョンを上げ、利用者の撮影日時の修正を引き継ぎ、読めなければ `status = error`）で登録し直す。
/// 読めることを確かめずに `error` を `ok` にしない。ファイルの状態を確かめられない（`metadata` が
/// NotFound 以外で失敗した。権限がない・フォルダの部分がフォルダでないなど）場合と、ファイルを読めない
/// （ハッシュを求められない）場合は [`ApiError::FileAccess`]（カタログの状態は変えない。ないと言えない
/// ファイルを `missing` にしない）。
pub(crate) fn refresh_file(
    inner: &Inner,
    rec: &FileRecord,
    path: &Path,
    lane: Lane,
    token: &genzo_jobs::CancellationToken,
) -> Result<Refreshed, ApiError> {
    let meta = match std::fs::metadata(path) {
        Ok(m) if m.is_file() => m,
        // 通常のファイルでない（同じ名前のフォルダになっているなど）: 元のファイルはない。
        Ok(_) => {
            same_volume_still_mounted(inner, rec, path)?;
            return Ok(Refreshed::Missing);
        }
        // 見つからない（フォルダごとなくなった・ドライブが外れた場合も含む）。`missing` は、戻れば `ok` に
        // 戻せる印なので記録してよい（ゴミ箱への移動は、フォルダごと見えなければ移さず失敗にする。移す
        // という取り消せない操作は、ないと確かめられたものだけを扱うため。delete.rs）。
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            same_volume_still_mounted(inner, rec, path)?;
            return Ok(Refreshed::Missing);
        }
        // それ以外（権限がない・フォルダの部分がフォルダでない・一時的な入出力のエラーなど）は、あるか
        // ないかが分からない。見つからないものとして記録せず（状態を変えず）、読めないエラーにする。
        Err(e) => {
            return Err(ApiError::FileAccess {
                path: path.to_path_buf(),
                message: format!("ファイルの状態を確かめられません: {e}"),
            });
        }
    };
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_nanos()).ok())
        .unwrap_or(0);
    let same = meta.len() == rec.facts.size && mtime_ns == rec.facts.mtime_ns;
    if same && rec.status != FileStatus::Missing {
        return Ok(Refreshed::Unchanged);
    }
    let facts = FileFacts::read(path).map_err(|e| ApiError::FileAccess {
        path: path.to_path_buf(),
        message: e.to_string(),
    })?;
    if !facts.differs_from(&rec.facts) {
        if rec.status != FileStatus::Missing {
            return Ok(Refreshed::Unchanged);
        }
        // 見つからなかったファイルが同じ内容で戻った。読めずに登録した（メタデータが空の）asset は、
        // ここで読み直す（implementation_status の No.45 の (b)。読めれば、取り込みと同じ経路で
        // メタデータを保存する。revision は上げない）。
        let empty = rec.role == genzo_model::FileRole::Primary
            && inner.with_catalog(|c| c.asset_metadata_is_empty(rec.asset_id))?;
        if !empty {
            inner.with_catalog(|c| c.update_file_facts(rec.id, &facts))?;
            return Ok(Refreshed::Restored);
        }
        match reread(inner, rec, path, facts.clone(), lane, token) {
            Ok(()) => {}
            Err(e) if e.is_cancelled() => return Err(e),
            Err(e) => {
                // ワーカーを使えない（ファイルの問題ではない）: 戻ったことだけを記録し、メタデータは次の
                // 取り込みで読み直す（取り込みもメタデータが空の asset を読み直す）。
                tracing::warn!(error = %e, path = %path.display(), "戻ったファイルのメタデータを読み直せません");
                inner.with_catalog(|c| c.update_file_facts(rec.id, &facts))?;
            }
        }
        return Ok(Refreshed::Restored);
    }
    // 内容が変わった: メタデータを読み直して登録し直す（マウント先に別のドライブがつながっていれば、別の写真の
    // 内容で登録し直さない）。
    same_volume_still_mounted(inner, rec, path)?;
    reread(inner, rec, path, facts, lane, token)?;
    Ok(Refreshed::Changed)
}

/// ファイルのボリュームのマウント先に、今も同じボリュームがつながっているか（FILE-03。最後に確かめた後に
/// ドライブを入れ替えた場合に、別のドライブのファイルで見つからない印を付けたり、登録し直したりしない）。
/// つながっていなければ [`ApiError::FileAccess`]（状態は変えない。次にボリュームを確かめ直したときに、
/// つながっていないボリュームになる）。パスから作った ID のボリュームは確かめられないので確かめない。
///
/// 確かめ方はボリュームを確かめ直すとき（`volumes::refresh_volumes`）と同じで、マウント先のボリュームの ID が
/// 違えば、つながっているボリュームの一覧からも同じ ID・同じマウント先のものを探す（macOS の起動ディスクは、
/// データのボリュームのマウント先を `/` として記録するが、`/` を問い合わせると読み取り専用のシステムの
/// ボリュームの ID が返る。検証のラウンド 1 の指摘）。
fn same_volume_still_mounted(inner: &Inner, rec: &FileRecord, path: &Path) -> Result<(), ApiError> {
    let loc = inner.with_catalog(|c| c.folder_location(rec.folder_id))?;
    if loc
        .volume_uuid
        .starts_with(crate::paths::PATH_VOLUME_PREFIX)
    {
        return Ok(());
    }
    let Some(mount) = loc.mount_path.as_deref() else {
        return Ok(());
    };
    let mount = Path::new(mount);
    let matches = |id: &crate::volumes::VolumeIdentity| {
        id.uuid == loc.volume_uuid && crate::volumes::same_path(&id.mount, mount)
    };
    // まず、ファイルそのものが記録のボリュームにあるかを、取り込みと同じ方法（パスから）で確かめる。マウント先
    // から求め直す方法だけでは、macOS の起動ディスク（データのボリュームを `/` として記録する）で一致しない
    // ことがあり、内容が変わったファイルを読み直せなかった（CI の macOS）。
    let same = inner
        .volume_probe
        .identify(path)
        .is_some_and(|id| id.uuid == loc.volume_uuid)
        || inner
            .volume_probe
            .identify(mount)
            .is_some_and(|id| matches(&id))
        || inner.volume_probe.mounted().iter().any(matches);
    if same {
        Ok(())
    } else {
        Err(ApiError::FileAccess {
            path: path.to_path_buf(),
            message: "ファイルのドライブがつながっていないか、別のドライブに入れ替わっています（ドライブを確かめ直してください）".to_owned(),
        })
    }
}

/// ワーカーでメタデータを読み直し、取り込みと同じ経路（`register_file`）で登録し直す。
fn reread(
    inner: &Inner,
    rec: &FileRecord,
    path: &Path,
    facts: FileFacts,
    lane: Lane,
    token: &genzo_jobs::CancellationToken,
) -> Result<(), ApiError> {
    let pool = inner.pool()?;
    let target = ProbeTarget {
        path,
        kind: media_kind(&rec.name).unwrap_or(genzo_model::AssetKind::Photo),
        folder: rec.folder_id,
        name: &rec.name,
    };
    let mut request = probe_request(&pool, &target, facts, inner.default_offset(), lane, token)?;
    inner.with_catalog_api(|c| {
        // 既定のタイムゾーンで推定する撮影日時は、登録の直前の設定で推定し直す（取り込みと同じ）。
        if request.capture.uses_default_offset() {
            request.capture = request
                .capture
                .with_default_offset(inner.default_offset())
                .map_err(|e| ApiError::Internal(e.to_string()))?;
        }
        c.register_file(&request)?;
        Ok(())
    })
}

/// ファイルの状態・内容が変わった asset について: カタログの変更を知らせ、表示中の検索結果を作り直し、
/// L0 / L1 の作り直しを予約する。
pub(crate) fn after_files_changed(
    inner: &Arc<Inner>,
    assets: &[genzo_model::AssetId],
) -> Result<(), ApiError> {
    if assets.is_empty() {
        return Ok(());
    }
    let mut variants: Vec<VariantId> = Vec::new();
    for &a in assets {
        variants.extend(variant_ids_of(inner, a)?);
    }
    variants.sort();
    variants.dedup();
    inner.events.emit(Event::CatalogChanged {
        change: CatalogChange::FileStatus,
        variant_ids: variants.clone(),
        all: false,
    });
    crate::search::refresh(inner, &[]);
    for v in variants {
        crate::previews::schedule_regenerate(inner, v);
    }
    Ok(())
}

fn variant_ids_of(inner: &Inner, asset: genzo_model::AssetId) -> Result<Vec<VariantId>, ApiError> {
    Ok(inner
        .with_catalog(|c| c.variants_of_asset(asset))?
        .into_iter()
        .map(|v| v.id)
        .collect())
}
