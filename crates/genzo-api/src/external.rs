//! 外部エディタ連携（FILE-05）。
//!
//! [`Core::prepare_external_edit`] は、写真 1 枚を今の現像設定で 16bit TIFF に書き出し（元のファイルと同じ
//! フォルダ・`元の名前-edit.tif`。同じ名前があれば連番を付ける）、そのファイルだけをカタログに取り込んで、
//! 新しい写真の variant を返す。画面は返った写真を OS の既定のアプリで開く（どのアプリで開くかは OS の設定に
//! 任せる。任意の実行ファイルを起動する口は持たない）。
//!
//! - 元のファイルは変えない（書き出しは別のファイル。既にあるファイルは置き換えない）。
//! - 外部のアプリで保存した後の変化は、ファイルの変化の検知（取り込み直し・ファイルの確認）で反映される。
//! - 元のファイルの場所が分からない（オフラインのボリュームなど）写真・動画は誤りにする。
//! - 書き出しと取り込みのジョブが終わるまで待つ（呼び出しは 1 枚ずつ）。

use std::path::PathBuf;

use genzo_model::{AssetKind, ConflictPolicy, ExportFormat, ExportSettings, VariantId};
use serde::{Deserialize, Serialize};

use crate::Core;
use crate::error::ApiError;
use crate::naming::RenameRule;
use crate::previews::variant_file;
use crate::types::{ExportOutcome, ImportOptions, JobInfo, JobResult, JobState};

/// 外部エディタ用のファイルの名前のテンプレート（`{name}` は元のファイルの名前。拡張子は書き出しの形式）。
pub const EXTERNAL_EDIT_TEMPLATE: &str = "{name}-edit";

/// 外部エディタ用に作った写真（[`Core::prepare_external_edit`]）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExternalEdit {
    /// 元の写真。
    pub source_variant_id: VariantId,
    /// 新しく取り込んだ写真（16bit TIFF）。
    pub variant_id: VariantId,
    /// 作ったファイルの名前。
    pub file_name: String,
    /// 作ったファイル。
    #[serde(serialize_with = "crate::types::lossy_path")]
    pub path: PathBuf,
}

/// 終わったジョブの結果を取り出す（成功していなければ誤り）。
fn finished(info: JobInfo, what: &str) -> Result<JobResult, ApiError> {
    match info.state {
        JobState::Succeeded => info
            .result
            .ok_or_else(|| ApiError::InvalidArgument(format!("{what}の結果がありません"))),
        JobState::Cancelled => Err(ApiError::Cancelled),
        _ => Err(ApiError::InvalidArgument(match info.error {
            Some(e) => format!("{what}に失敗しました: {}", e.message),
            None => format!("{what}に失敗しました"),
        })),
    }
}

impl Core {
    /// 写真を外部エディタ用の 16bit TIFF に書き出して取り込み、新しい写真を返す（モジュールの doc）。
    pub fn prepare_external_edit(&self, variant_id: VariantId) -> Result<ExternalEdit, ApiError> {
        self.inner.check_open()?;
        let (src, folder_id) = self.inner.with_catalog_api(|c| {
            let f = variant_file(c, variant_id)?;
            let folder_id = c.file(f.file_id)?.folder_id;
            Ok((f, folder_id))
        })?;
        if src.kind != AssetKind::Photo {
            return Err(ApiError::InvalidArgument(
                "動画は外部エディタ用に書き出せません".to_owned(),
            ));
        }
        let dir = src
            .path
            .as_deref()
            .and_then(|p| p.parent())
            .map(PathBuf::from)
            .ok_or_else(|| {
                ApiError::InvalidArgument(format!(
                    "{} の元のファイルの場所が分かりません（ドライブがつながっているか確かめてください）",
                    src.name
                ))
            })?;

        // 1. 今の現像設定で 16bit TIFF に書き出す（同じ名前があれば連番。既にあるファイルは置き換えない）。
        let settings = ExportSettings {
            format: ExportFormat::Tiff16,
            on_conflict: ConflictPolicy::Sequence,
            ..ExportSettings::default()
        };
        let rule = RenameRule {
            template: EXTERNAL_EDIT_TEMPLATE.to_owned(),
            ..RenameRule::default()
        };
        let job = self.export_into(&[variant_id], &settings, &dir, Some(&rule), None)?;
        let JobResult::Export(report) = finished(self.wait_job(job, None)?, "書き出し")? else {
            return Err(ApiError::InvalidArgument(
                "書き出しの結果の種類が違います".to_owned(),
            ));
        };
        let path = match report.items.into_iter().next().map(|i| i.outcome) {
            Some(ExportOutcome::Written { path, .. }) => path,
            Some(ExportOutcome::Failed { error }) => {
                return Err(ApiError::InvalidArgument(format!(
                    "書き出しに失敗しました: {}",
                    error.message
                )));
            }
            _ => {
                return Err(ApiError::InvalidArgument(
                    "書き出したファイルがありません".to_owned(),
                ));
            }
        };
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or_else(|| {
                ApiError::InvalidArgument("書き出したファイルの名前が分かりません".to_owned())
            })?;

        // 2. 書いたファイルだけを取り込む（同じフォルダのほかのファイルには触れない）。
        let options = ImportOptions {
            only: Some(vec![file_name.clone()]),
            skip_duplicates: Some(false),
            ..ImportOptions::default()
        };
        let job = self.import_folder_with(&dir, false, &options)?;
        let JobResult::Import(import) = finished(self.wait_job(job, None)?, "取り込み")? else {
            return Err(ApiError::InvalidArgument(
                "取り込みの結果の種類が違います".to_owned(),
            ));
        };

        // 3. 新しい写真を探す（元のファイルと同じフォルダの、書いた名前のファイル）。
        let new_variant =
            self.inner
                .with_catalog_api(|c| match c.find_file(folder_id, &file_name)? {
                    Some(f) => Ok(Some(c.master_variant_of(f.asset_id)?)),
                    None => Ok(None),
                })?;
        let Some(new_variant) = new_variant else {
            let reason = import
                .not_registered
                .first()
                .map(|i| format!(": {}", i.reason))
                .unwrap_or_default();
            return Err(ApiError::InvalidArgument(format!(
                "{file_name} を書き出しましたが、取り込めませんでした{reason}"
            )));
        };
        Ok(ExternalEdit {
            source_variant_id: variant_id,
            variant_id: new_variant,
            file_name,
            path,
        })
    }
}
