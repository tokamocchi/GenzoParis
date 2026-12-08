//! 取り込み・検索・表示・選別・サムネイル・削除のコマンド（IMP-01、LIB-04・07・08・14、PRV-02、
//! FILE-01。01 のストーリー 1〜3）。

use std::collections::BTreeSet;
use std::path::Path;

use chrono::FixedOffset;
use genzo_api::{
    ApiError, AssetKind, DeleteKind, DeletePlan, DeleteReport, FileStatus, Flag, GpsSource,
    JobResult, Rating, SearchFilter, SearchSort, VariantDetails, VariantId, VariantSummary,
};
use genzo_model::{MetadataField, format_coordinates};
use serde_json::json;

use crate::Status;
use crate::args::{
    FilterArgs, FlagArg, GlobalArgs, ImportArgs, KindArg, LabelArg, SearchArgs, ThumbsCommand,
    direction,
};
use crate::error::{CliError, CliResult};
use crate::output::{Output, Table, json_value, key_values, one_line};
use crate::session::{OpenOptions, Session};

/// 指定した variant がすべてあるか確かめる（変更の前に。一部だけ変えて失敗しないため）。
pub fn ensure_variants(s: &Session, ids: &[VariantId]) -> CliResult<()> {
    let unique: BTreeSet<VariantId> = ids.iter().copied().collect();
    for v in unique {
        s.core.variant_details(v)?;
    }
    Ok(())
}

/// 重複を除いた ID（指定の順を保つ）。
pub fn unique_ids(ids: &[VariantId]) -> Vec<VariantId> {
    let mut seen = BTreeSet::new();
    ids.iter().copied().filter(|v| seen.insert(*v)).collect()
}

// ---------------------------------------------------------------------------
// 取り込み
// ---------------------------------------------------------------------------

/// `import`。
pub fn import(g: &GlobalArgs, out: Output, a: ImportArgs) -> CliResult<Status> {
    if !a.dir.is_dir() {
        return Err(CliError::Api(ApiError::NotFound(format!(
            "フォルダ {}",
            a.dir.display()
        ))));
    }
    // 取り込み時の現像プリセット（IMP-07。ID か名前。カタログを開く前に探す）。
    let mut options = a.options();
    if let Some(r) = &a.develop_preset {
        let store = crate::preset::store(g);
        let p = crate::preset::resolve(
            &store,
            Some(genzo_api::PresetKind::Develop),
            r,
            a.develop_preset_folder.as_deref(),
        )?;
        options.develop_preset = Some(p.id);
    }
    let s = Session::open(
        g,
        out,
        &OpenOptions {
            // 既定は作り直さない（genzo-api の既定。implementation_status の No.24）。
            render_previews_after_import: Some(a.previews && !a.no_previews),
            ..Default::default()
        },
    )?;
    if a.list {
        // 取り込まずに、取り込めるファイルの一覧を出す（取り込む前の選択。--only に渡す相対パス）。
        let scan = s.core.scan_import_source(&a.dir, !a.no_recursive);
        s.close()?;
        let scan = scan?;
        if out.json {
            out.print_json(&scan);
        } else {
            let mut t = Table::new(["相対パス", "種別", "大きさ（バイト）"]);
            for f in &scan.files {
                t.row([
                    f.rel_path.clone(),
                    match f.kind {
                        genzo_api::AssetKind::Photo => "写真",
                        genzo_api::AssetKind::Video => "動画",
                    }
                    .to_owned(),
                    f.size.map(|n| n.to_string()).unwrap_or_default(),
                ]);
            }
            out.table(&t);
            out.line(format!(
                "取り込めるファイル: {} 件{}",
                scan.total,
                if scan.truncated {
                    format!("（先頭の {} 件だけを出しています）", scan.files.len())
                } else {
                    String::new()
                }
            ));
        }
        return Ok(Status::Success);
    }
    let job = s
        .core
        .import_folder_with(&a.dir, !a.no_recursive, &options)?;
    let info = s.wait_job_ok(job, "取り込み")?;
    let Some(JobResult::Import(report)) = info.result else {
        return Err(CliError::other("取り込みの結果がありません"));
    };
    s.close()?;
    // 読めずに登録できなかったファイルがある・途中で取り消された場合は終了コード 3（書き出しの一部の
    // 失敗と同じ扱い）。メタデータを読めずに status = error で登録したファイルは、登録はできているので 0。
    let failed = !report.not_registered.is_empty() || report.cancelled;
    if out.json {
        out.print_json(&report);
    } else {
        out.line(format!(
            "取り込み: {}（対象 {} 件、新規 {} 件、更新 {} 件、変化なし {} 件、サムネイル {} 件）",
            report.root.display(),
            report.files_found,
            report.added,
            report.updated,
            report.unchanged,
            report.thumbnails
        ));
        for e in &report.errors {
            out.line(format!(
                "  読めないファイル（status = error で登録）: {}: {}",
                e.path.display(),
                one_line(&e.reason)
            ));
        }
        for e in &report.not_registered {
            out.line(format!(
                "  登録できなかったファイル: {}: {}",
                e.path.display(),
                one_line(&e.reason)
            ));
        }
        for e in &report.thumbnail_failures {
            out.line(format!(
                "  サムネイルを作れなかったファイル: {}: {}",
                e.path.display(),
                one_line(&e.reason)
            ));
        }
        if let Some(copy) = report.copy.as_deref() {
            out.line(format!(
                "  コピー先: {}（{} 件{}。コピーした大きさ {} バイト）",
                copy.destination.display(),
                copy.copied.len(),
                if copy.dry_run {
                    "の予定。コピー・登録はしていません"
                } else {
                    ""
                },
                copy.bytes_copied
            ));
            for c in &copy.copied {
                let what = if copy.dry_run {
                    if c.existing {
                        "予定（同じ内容が既にあり、それを登録）"
                    } else {
                        "予定"
                    }
                } else if c.existing {
                    "既にあった同じ内容のファイルを登録"
                } else {
                    "コピー"
                };
                out.line(format!(
                    "  {what}: {} → {}",
                    c.source.display(),
                    c.destination.display()
                ));
            }
            if copy.dated_by_file_time > 0 {
                out.line(format!(
                    "  撮影日時が分からず、ファイルの更新日時で日付を決めたファイル: {} 件",
                    copy.dated_by_file_time
                ));
            }
        }
        if report.tagged > 0 {
            out.line(format!(
                "  キーワード・メタデータを付けた写真: {} 枚",
                report.tagged
            ));
        }
        if let Some(p) = &report.develop_preset {
            out.line(format!(
                "  現像プリセット「{}」を当てた写真: {} 枚",
                p.name, p.applied
            ));
        }
        if report.paired > 0 {
            out.line(format!(
                "  RAW と組にした JPEG: {} 件（1 枚の写真にまとめました）",
                report.paired
            ));
        }
        if report.skipped_pair_files > 0 {
            let side = match report.pair_files {
                genzo_api::PairFiles::JpegOnly => "RAW",
                _ => "JPEG",
            };
            out.line(format!(
                "  RAW と JPEG の両方があり、取り込まなかった {side}: {} 件",
                report.skipped_pair_files
            ));
        }
        for d in &report.duplicates {
            let existing = d
                .existing_path
                .as_deref()
                .map_or_else(|| "場所不明".to_owned(), |p| p.display().to_string());
            let photo = d
                .existing_variant_id
                .map(|v| format!("、写真 {v}"))
                .unwrap_or_default();
            out.line(format!(
                "  {}: {}（同じ内容: {existing}{photo}）",
                if d.skipped {
                    "重複のため取り込まなかったファイル"
                } else {
                    "重複（別の写真として登録）"
                },
                d.path.display()
            ));
        }
        if report.skipped_links > 0 {
            out.line(format!(
                "  たどらなかったリンク: {} 件",
                report.skipped_links
            ));
        }
        if report.cancelled {
            out.line("  途中で取り消されました（もう一度取り込むと続きから処理します）");
        }
    }
    Ok(if failed {
        Status::Partial
    } else {
        Status::Success
    })
}

// ---------------------------------------------------------------------------
// 検索
// ---------------------------------------------------------------------------

/// 検索の条件を作る（日付はカタログの既定のタイムゾーンで解釈する）。
pub(crate) fn filter_of(s: &Session, a: &FilterArgs) -> CliResult<SearchFilter> {
    let minutes = s.core.settings().default_utc_offset_minutes;
    let offset = FixedOffset::east_opt(minutes * 60)
        .ok_or_else(|| CliError::other(format!("既定のタイムゾーンが不正です（{minutes} 分）")))?;
    let bad_date = || CliError::Usage("日時を UTC に変換できません".to_owned());
    let folder_id = match &a.folder {
        Some(p) => Some(find_folder(s, p)?),
        None => None,
    };
    // キーワード（パスか id:N。下の階層を含む）・保存していないスマートコレクションの条件（LIB-09・LIB-11）。
    let keywords = if a.keyword.is_empty() {
        Vec::new()
    } else {
        let list = s.core.keyword_tree()?;
        a.keyword
            .iter()
            .map(|k| crate::organize::resolve_keyword(&list, k))
            .collect::<CliResult<Vec<_>>>()?
    };
    let smart_rule = a
        .rule
        .as_deref()
        .map(crate::organize::read_rule)
        .transpose()?;
    Ok(SearchFilter {
        rating_min: a.min_rating.and_then(Rating::new),
        rating_max: a.max_rating.and_then(Rating::new),
        flags: (!a.flag.is_empty()).then(|| a.flag.iter().map(|&f| Flag::from(f)).collect()),
        color_labels: (!a.label.is_empty()).then(|| a.label.iter().map(|l| l.to_label()).collect()),
        captured_from: match a.from {
            Some(d) => Some(d.to_utc(offset, false).ok_or_else(bad_date)?),
            None => None,
        },
        captured_until: match a.to {
            Some(d) => Some(d.to_utc(offset, true).ok_or_else(bad_date)?),
            None => None,
        },
        cameras: (!a.camera.is_empty()).then(|| a.camera.clone()),
        lenses: (!a.lens.is_empty()).then(|| a.lens.clone()),
        kind: a.kind.map(|k| match k {
            KindArg::Photo => AssetKind::Photo,
            KindArg::Video => AssetKind::Video,
        }),
        long_edge_min: a.min_long_edge,
        long_edge_max: a.max_long_edge,
        duration_min_s: a.min_duration,
        duration_max_s: a.max_duration,
        fps_min: a.min_fps,
        fps_max: a.max_fps,
        codecs: (!a.codec.is_empty()).then(|| a.codec.clone()),
        text: a.text.clone(),
        folder_id,
        include_subfolders: !a.no_subfolders,
        masters_only: a.masters_only,
        file_statuses: a.missing.then(|| vec![genzo_api::FileStatus::Missing]),
        keywords,
        collection_id: a.collection,
        smart_rule,
        location_bounds: a.bounds,
        has_location: if a.located {
            Some(true)
        } else if a.no_location {
            Some(false)
        } else {
            None
        },
        ..Default::default()
    })
}

/// フォルダのパスからカタログのフォルダを探す（パスのままと、リンクを解決したものの両方で比べる）。
pub(crate) fn find_folder(s: &Session, path: &Path) -> CliResult<genzo_model::FolderId> {
    let mut candidates = Vec::new();
    if let Ok(p) = std::path::absolute(path) {
        candidates.push(p);
    }
    if let Ok(p) = std::fs::canonicalize(path) {
        candidates.push(p);
    }
    let folders = s.core.folders()?;
    // まずパスのままで比べ、見つからなければカタログの側のリンクも解決して比べる（フォルダが多いと
    // 解決に時間がかかるため）。
    for f in &folders {
        if let Some(fp) = &f.path
            && candidates.iter().any(|c| same_path(c, fp))
        {
            return Ok(f.folder_id);
        }
    }
    for f in &folders {
        let Some(fc) = f.path.as_ref().and_then(|p| std::fs::canonicalize(p).ok()) else {
            continue;
        };
        if candidates.iter().any(|c| same_path(c, &fc)) {
            return Ok(f.folder_id);
        }
    }
    Err(CliError::Api(ApiError::NotFound(format!(
        "カタログのフォルダ {}",
        path.display()
    ))))
}

/// 末尾の区切りの違いを除いて同じパスか。
fn same_path(a: &Path, b: &Path) -> bool {
    a.components().eq(b.components())
}

/// 撮影日時の表示（撮影地のオフセットでの日時）。
pub fn capture_text(v: &VariantSummary) -> String {
    match v.capture.local() {
        Some(t) => t.format("%Y-%m-%d %H:%M:%S%:z").to_string(),
        None => "—".to_owned(),
    }
}

fn flag_text(f: Flag) -> &'static str {
    match f {
        Flag::Picked => "採用",
        Flag::Rejected => "不採用",
        Flag::None => "",
    }
}

fn kind_text(k: AssetKind) -> &'static str {
    match k {
        AssetKind::Photo => "写真",
        AssetKind::Video => "動画",
    }
}

fn name_text(v: &VariantSummary) -> String {
    match (&v.variant_name, v.is_master) {
        (Some(n), false) => format!("{}（{n}）", v.file_name),
        (None, false) => format!("{}（仮想コピー）", v.file_name),
        _ => v.file_name.clone(),
    }
}

/// スタック（LIB-12）の表示（折りたたみは「3 枚（折りたたみ）」、展開は「2/3」。入っていなければ空）。
pub(crate) fn stack_text(v: &VariantSummary) -> String {
    match v.stack {
        Some(b) if b.collapsed => format!("{} 枚（折りたたみ）", b.count),
        Some(b) => format!("{}/{}", b.position, b.count),
        None => String::new(),
    }
}

fn status_text(s: FileStatus) -> &'static str {
    match s {
        FileStatus::Ok => "",
        FileStatus::Missing => "見つからない",
        FileStatus::Error => "読めない",
    }
}

/// `stats`（撮影の統計）: 条件に合う写真・動画を、カメラ・レンズ・焦点距離・ISO・絞り・撮影年ごとに数える
/// （genzo-api の [`genzo_api::Core::shooting_stats`]）。JSON の出力は [`genzo_api::ShootingStats`] そのまま。
pub fn stats(g: &GlobalArgs, out: Output, a: &crate::args::StatsArgs) -> CliResult<Status> {
    let s = Session::open(g, out, &OpenOptions::default())?;
    let r = filter_of(&s, &a.filter).and_then(|f| Ok(s.core.shooting_stats(&f)?));
    s.close()?;
    let stats = r?;
    if out.json {
        out.print_json(&stats);
        return Ok(Status::Success);
    }
    out.line(format!(
        "写真 {} 枚、動画 {} 本（仮想コピーは重ねて数えません）",
        stats.photos, stats.videos
    ));
    for (title, b) in [
        ("カメラ", &stats.cameras),
        ("レンズ（写真）", &stats.lenses),
        ("焦点距離（写真）", &stats.focal_lengths),
        ("ISO（写真）", &stats.isos),
        ("絞り（写真）", &stats.apertures),
        ("撮影年", &stats.years),
    ] {
        for line in stats_lines(title, b, a.top) {
            out.line(line);
        }
    }
    Ok(Status::Success)
}

/// `cull`（選別支援。ORG-06）: 条件に合う写真から、似た写真のグループと、その中でピントの甘い見込みの写真を
/// 見つける（genzo-api の [`genzo_api::Core::culling_assist`]。何も変えない）。`--stack` なら、グループを、いちばん
/// シャープな見込みの写真を一番上にしてスタックにまとめる。JSON の出力: `{"report": 結果, "stacked": 数}`。
pub fn cull(g: &GlobalArgs, out: Output, a: &crate::args::CullArgs) -> CliResult<Status> {
    let s = Session::open(g, out, &OpenOptions::default())?;
    let r = cull_in(&s, out, a);
    s.close()?;
    r
}

fn cull_in(s: &Session, out: Output, a: &crate::args::CullArgs) -> CliResult<Status> {
    // 折りたたんだスタックの中の写真も調べる。
    let filter = SearchFilter {
        expand_stacks: true,
        ..filter_of(s, &a.filter)?
    };
    let found = s.core.search(&filter, SearchSort::default())?;
    let ids = s.core.result_ids(found.generation)?;
    let options = genzo_api::CullingOptions {
        max_gap_seconds: a.gap,
        max_distance: a.distance,
        soft_ratio: a.soft_ratio,
    };
    let job = s.core.culling_assist(&ids, &options)?;
    let info = s.wait_job_ok(job, "選別支援")?;
    let Some(JobResult::CullingAssist(report)) = info.result else {
        return Err(CliError::other("選別支援の結果がありません"));
    };
    let mut stacked = 0u64;
    if a.stack && !report.cancelled {
        for group in &report.groups {
            s.core
                .create_stack(&group.variant_ids, Some(group.sharpest))?;
            stacked += 1;
        }
    }
    if out.json {
        out.print_json(&json!({ "report": json_value(&report), "stacked": stacked }));
    } else {
        for line in cull_lines(&report) {
            out.line(line);
        }
        if a.stack {
            out.line(format!("{stacked} 組をスタックにまとめました"));
        }
    }
    Ok(if report.cancelled {
        Status::Partial
    } else {
        Status::Success
    })
}

/// 選別支援の結果の表示の行。
fn cull_lines(r: &genzo_api::CullingReport) -> Vec<String> {
    let ids = |v: &[VariantId]| {
        v.iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(" ")
    };
    let mut lines = vec![format!(
        "{} 枚を調べました: 似た写真のグループ {} 組（{} 枚）、ピントの甘い見込み {} 枚",
        r.analyzed,
        r.groups.len(),
        r.grouped,
        r.soft
    )];
    for (i, g) in r.groups.iter().enumerate() {
        let soft = if g.soft.is_empty() {
            String::new()
        } else {
            format!("、甘い見込み: {}", ids(&g.soft))
        };
        lines.push(format!(
            "  {}: {}（いちばんシャープな見込み: {}{soft}）",
            i + 1,
            ids(&g.variant_ids),
            g.sharpest
        ));
    }
    for (n, text) in [
        (r.skipped_videos, "動画のため飛ばしました"),
        (r.without_time, "撮影日時がないため調べていません"),
        (r.without_thumbnail, "サムネイルがないため調べていません"),
        (r.missing, "見つかりませんでした"),
    ] {
        if n > 0 {
            lines.push(format!("{n} 件は{text}"));
        }
    }
    if r.cancelled {
        lines.push("途中で取り消されました".to_owned());
    }
    lines
}

/// 統計の 1 つの項目の表示の行（見出し・値ごとの数・省いた数・不明の数）。値も不明もなければ空。
fn stats_lines(title: &str, b: &genzo_api::StatBreakdown, top: usize) -> Vec<String> {
    if b.items.is_empty() && b.unknown == 0 {
        return Vec::new();
    }
    let shown = if top == 0 {
        b.items.len()
    } else {
        top.min(b.items.len())
    };
    let mut lines = vec![format!("{title}:")];
    lines.extend(
        b.items[..shown]
            .iter()
            .map(|c| format!("  {:>8}  {}", c.count, c.label)),
    );
    if shown < b.items.len() {
        let rest: u64 = b.items[shown..].iter().map(|c| c.count).sum();
        lines.push(format!(
            "  {rest:>8}  （ほか {} 種類）",
            b.items.len() - shown
        ));
    }
    if b.unknown > 0 {
        lines.push(format!("  {:>8}  （不明）", b.unknown));
    }
    lines
}

/// `search`。
pub fn search(g: &GlobalArgs, out: Output, a: SearchArgs) -> CliResult<Status> {
    let s = Session::open(g, out, &OpenOptions::default())?;
    let filter = SearchFilter {
        expand_stacks: a.expand_stacks,
        ..filter_of(&s, &a.filter)?
    };
    let sort = SearchSort {
        key: a.sort.key(),
        direction: direction(a.desc),
    };
    let result = s.core.search(&filter, sort)?;
    let end = if a.limit == 0 {
        result.count
    } else {
        a.offset.saturating_add(a.limit).min(result.count)
    };
    let mut items: Vec<VariantSummary> = Vec::new();
    let mut start = a.offset.min(result.count);
    while start < end {
        let len = (end - start).min(genzo_api::MAX_RANGE_LEN);
        let page = s.core.range(result.generation, start, len)?;
        items.extend(page.items);
        start += len;
    }
    s.close()?;
    if out.json {
        out.print_json(&json!({
            "generation": result.generation,
            "count": result.count,
            "hidden_in_stacks": result.hidden,
            "offset": a.offset,
            "limit": a.limit,
            "items": json_value(&items),
        }));
    } else if a.ids {
        for v in &items {
            out.line(v.variant_id.to_string());
        }
    } else {
        let mut t = Table::new([
            "ID",
            "名前",
            "種別",
            "評価",
            "フラグ",
            "ラベル",
            "撮影日時",
            "カメラ",
            "スタック",
            "状態",
        ]);
        for v in &items {
            t.row([
                v.variant_id.to_string(),
                name_text(v),
                kind_text(v.kind).to_owned(),
                v.rating.get().to_string(),
                flag_text(v.flag).to_owned(),
                v.color_label
                    .map(|l| l.as_str().to_owned())
                    .unwrap_or_default(),
                capture_text(v),
                v.camera.clone().unwrap_or_default(),
                stack_text(v),
                status_text(v.file_status).to_owned(),
            ]);
        }
        out.table(&t);
        out.line(format!(
            "{} 件中 {} 件を表示（先頭から {} 件を飛ばした）",
            result.count,
            items.len(),
            a.offset.min(result.count)
        ));
        if result.hidden > 0 {
            out.line(format!(
                "ほかに、折りたたんだスタックの中に条件に合う写真が {} 枚あります（--expand-stacks で表示）",
                result.hidden
            ));
        }
    }
    Ok(Status::Success)
}

// ---------------------------------------------------------------------------
// 表示
// ---------------------------------------------------------------------------

/// `show`。
pub fn show(g: &GlobalArgs, out: Output, variant: VariantId) -> CliResult<Status> {
    let s = Session::open(g, out, &OpenOptions::default())?;
    let details = s.core.variant_details(variant)?;
    let settings = s.core.develop_settings(variant)?;
    let history = s.core.history(variant)?;
    s.close()?;
    if out.json {
        out.print_json(&json!({
            "details": json_value(&details),
            "develop": json_value(&settings),
            "history_entries": history.len(),
        }));
        return Ok(Status::Success);
    }
    let v = &details.summary;
    let opt = |o: Option<String>| o.unwrap_or_else(|| "—".to_owned());
    let mut items = vec![
        ("ID", v.variant_id.to_string()),
        ("名前", name_text(v)),
        ("種別", kind_text(v.kind).to_owned()),
        ("評価", v.rating.get().to_string()),
        (
            "フラグ",
            opt(Some(flag_text(v.flag).to_owned()).filter(|s| !s.is_empty())),
        ),
        ("ラベル", opt(v.color_label.map(|l| l.as_str().to_owned()))),
        ("撮影日時", capture_text(v)),
        ("カメラ", opt(v.camera.clone())),
        ("レンズ", opt(v.lens.clone())),
        (
            "寸法",
            match (v.width, v.height) {
                (Some(w), Some(h)) => format!("{w} × {h}（向き {}）", v.orientation as u8),
                _ => "—".to_owned(),
            },
        ),
        ("ISO", opt(details.iso.map(|x| x.to_string()))),
        ("絞り", opt(details.aperture.map(|x| format!("F{x:.1}")))),
        ("シャッター速度", opt(details.shutter_s.map(shutter_text))),
        (
            "焦点距離",
            opt(details.focal_mm.map(|x| format!("{x:.0} mm"))),
        ),
        ("GPS", gps_text(&details)),
        ("キャプション", opt(details.caption.clone())),
    ];
    // 説明のメタデータ（LIB-15。値のある項目だけ。キャプションは上）。
    items.extend(
        details
            .metadata
            .entries()
            .filter(|(f, _)| *f != MetadataField::Caption)
            .map(|(f, v)| (f.label(), v.to_owned())),
    );
    items.push(("現像の履歴", format!("{} 件", history.len())));
    // 同じ写真のマスターと仮想コピー（LIB-13）・入っているスタック（LIB-12）。
    if details.variants.len() > 1 {
        let list: Vec<String> = details
            .variants
            .iter()
            .map(|b| match (&b.name, b.is_master) {
                (_, true) => format!("{}（マスター）", b.variant_id),
                (Some(n), false) => format!("{}（{n}）", b.variant_id),
                (None, false) => format!("{}（仮想コピー）", b.variant_id),
            })
            .collect();
        items.push(("マスター・仮想コピー", list.join("、")));
    }
    if let Some(st) = &details.stack {
        let pos = st
            .members
            .iter()
            .position(|&m| m == v.variant_id)
            .map_or(0, |i| i + 1);
        let members: Vec<String> = st.members.iter().map(|m| m.to_string()).collect();
        items.push((
            "スタック",
            format!(
                "ID {}・{} 枚中 {pos} 枚目・{}（写真: {}）",
                st.stack_id,
                st.members.len(),
                if st.collapsed {
                    "折りたたみ"
                } else {
                    "展開"
                },
                members.join(", ")
            ),
        ));
    }
    if let Some(video) = &details.video {
        items.extend(video_items(video));
    }
    out.line(key_values(&items).trim_end());
    for f in &details.files {
        out.line(format!(
            "ファイル（{}）: {}  {} バイト  {}",
            f.role.as_str(),
            f.path
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "（場所が分かりません）".to_owned()),
            f.size,
            f.status.as_str()
        ));
    }
    // 動画は現像しない（EXP-05 は v1）ので、現像設定は表示しない（JSON には含める）。
    if v.kind == AssetKind::Photo {
        out.line("現像設定:");
        out.line(serde_json::to_string_pretty(&settings).unwrap_or_default());
    }
    Ok(Status::Success)
}

/// `show` の GPS の行（使う位置。後から付けた位置（LIB-21）なら、カメラ（ファイル）の位置を注記に添える）。
fn gps_text(d: &VariantDetails) -> String {
    let Some(g) = d.gps else {
        return "—".to_owned();
    };
    let text = format_coordinates(g);
    match d.gps_source {
        Some(GpsSource::Assigned) => format!(
            "{text}（後から付けた位置。カメラの位置: {}）",
            d.camera_gps
                .map_or_else(|| "なし".to_owned(), format_coordinates)
        ),
        _ => text,
    }
}

/// 動画のメタデータの表示（`show`・`info`）。
pub fn video_items(m: &genzo_model::VideoMetadata) -> Vec<(&'static str, String)> {
    let opt = |o: Option<String>| o.unwrap_or_else(|| "—".to_owned());
    vec![
        ("長さ", opt(m.duration_s.map(|d| format!("{d:.2} 秒")))),
        ("フレームレート", opt(m.fps.map(|f| format!("{f:.3} fps")))),
        ("コーデック", opt(m.codec.clone())),
        ("ビット深度", opt(m.bit_depth.map(|b| format!("{b} bit")))),
        (
            "伝達関数・原色",
            format!(
                "{} / {}",
                m.color_transfer.as_deref().unwrap_or("—"),
                m.color_primaries.as_deref().unwrap_or("—")
            ),
        ),
        ("作成日時（記録の値）", opt(m.creation_time.clone())),
    ]
}

/// シャッター速度の表示（1 秒未満は 1/n 秒、1 秒以上は小数 1 桁まで。`show`・`info`）。
pub fn shutter_text(x: f64) -> String {
    if x > 0.0 && x < 1.0 {
        format!("1/{:.0} 秒", 1.0 / x)
    } else {
        let t = format!("{x:.1}");
        format!("{} 秒", t.strip_suffix(".0").unwrap_or(&t))
    }
}

// ---------------------------------------------------------------------------
// 選別
// ---------------------------------------------------------------------------

/// 選別の操作の種類。
pub enum Mark {
    /// 評価。
    Rating(u8),
    /// フラグ。
    Flag(FlagArg),
    /// カラーラベル。
    Label(LabelArg),
}

/// `rate` / `flag` / `label`。
pub fn mark(g: &GlobalArgs, out: Output, ids: &[VariantId], m: Mark) -> CliResult<Status> {
    let ids = unique_ids(ids);
    let s = Session::open(g, out, &OpenOptions::default())?;
    ensure_variants(&s, &ids)?;
    let n = match m {
        Mark::Rating(r) => s.core.set_rating(
            &ids,
            Rating::new(r).ok_or_else(|| CliError::Usage(format!("評価は 0〜5 です（{r}）")))?,
        )?,
        Mark::Flag(f) => s.core.set_flag(&ids, f.into())?,
        Mark::Label(l) => s.core.set_color_label(&ids, l.to_label())?,
    };
    s.close()?;
    print_updated(out, n);
    Ok(Status::Success)
}

fn print_updated(out: Output, n: usize) {
    if out.json {
        out.print_json(&json!({ "updated": n }));
    } else {
        out.line(format!("{n} 件を変更しました"));
    }
}

/// `caption`（空の文字列で削除）。
pub fn caption(g: &GlobalArgs, out: Output, v: VariantId, text: &str) -> CliResult<Status> {
    let s = Session::open(g, out, &OpenOptions::default())?;
    ensure_variants(&s, &[v])?;
    let caption = (!text.trim().is_empty()).then_some(text);
    let n = s.core.set_caption(&[v], caption)?;
    s.close()?;
    print_updated(out, n);
    Ok(Status::Success)
}

/// `metadata`（説明のメタデータ。LIB-15）: `--set`・`--clear` があれば一括で変え、なければ項目ごとの値を
/// 表示する（写真によって異なれば「複数の値」）。
pub fn metadata(
    g: &GlobalArgs,
    out: Output,
    ids: &[VariantId],
    set: Vec<(MetadataField, String)>,
    clear: Vec<MetadataField>,
) -> CliResult<Status> {
    let ids = unique_ids(ids);
    if let Some(f) = clear.iter().find(|f| set.iter().any(|(s, _)| s == *f)) {
        return Err(CliError::Usage(format!(
            "同じ項目（{f}）に --set と --clear を指定しています"
        )));
    }
    let s = Session::open(g, out, &OpenOptions::default())?;
    ensure_variants(&s, &ids)?;
    if set.is_empty() && clear.is_empty() {
        let summary = s.core.metadata_summary(&ids);
        s.close()?;
        let summary = summary?;
        if out.json {
            out.print_json(&json!(summary));
        } else {
            let items: Vec<(&str, String)> = summary
                .fields
                .iter()
                .map(|f| {
                    let v = if f.mixed {
                        "（複数の値）".to_owned()
                    } else {
                        f.value.clone().unwrap_or_else(|| "—".to_owned())
                    };
                    (f.field.label(), v)
                })
                .collect();
            out.line(format!(
                "{} 枚（元の写真 {} 件）",
                ids.len(),
                summary.assets
            ));
            out.line(key_values(&items).trim_end());
        }
        return Ok(Status::Success);
    }
    let changes: Vec<(MetadataField, Option<String>)> = set
        .into_iter()
        .map(|(f, v)| (f, Some(v)))
        .chain(clear.into_iter().map(|f| (f, None)))
        .collect();
    let n = s.core.set_metadata(&ids, &changes);
    s.close()?;
    print_updated(out, n?);
    Ok(Status::Success)
}

// ---------------------------------------------------------------------------
// サムネイル
// ---------------------------------------------------------------------------

/// `thumbs`。
pub fn thumbs(g: &GlobalArgs, out: Output, cmd: ThumbsCommand) -> CliResult<Status> {
    let ThumbsCommand::Regenerate { variants } = cmd;
    let s = Session::open(g, out, &OpenOptions::default())?;
    let ids = if variants.is_empty() {
        let r = s
            .core
            .search(&SearchFilter::default(), SearchSort::default())?;
        s.core.result_ids(r.generation)?
    } else {
        let ids = unique_ids(&variants);
        ensure_variants(&s, &ids)?;
        ids
    };
    let job = s.core.regenerate_previews(&ids)?;
    let info = s.wait_job_ok(job, "サムネイルの作り直し")?;
    let Some(JobResult::RegeneratePreviews(report)) = info.result else {
        return Err(CliError::other("サムネイルの作り直しの結果がありません"));
    };
    s.close()?;
    let failed = !report.failed.is_empty();
    if out.json {
        out.print_json(&report);
    } else {
        out.line(format!(
            "サムネイル・プレビューを作り直しました: {} 件（対象外 {} 件、失敗 {} 件）",
            report.rendered,
            report.skipped,
            report.failed.len()
        ));
        for f in &report.failed {
            out.line(format!(
                "  variant {}: {}",
                f.variant_id,
                one_line(&f.reason)
            ));
        }
        for w in &report.warnings {
            out.line(format!(
                "  variant {}（警告）: {}",
                w.variant_id,
                one_line(&w.reason)
            ));
        }
    }
    Ok(if failed {
        Status::Partial
    } else {
        Status::Success
    })
}

// ---------------------------------------------------------------------------
// 削除
// ---------------------------------------------------------------------------

/// 削除の計画を表示する（6.4 節: 影響するファイルと variant の一覧）。`main` なら結果として標準出力に、
/// そうでなければ進捗として標準エラーに出す。
fn print_plan(out: Output, plan: &DeletePlan, main: bool) {
    let emit = |text: String| {
        if main {
            out.line(text);
        } else {
            out.progress(text);
        }
    };
    let what = match plan.kind {
        DeleteKind::VirtualCopies => "仮想コピーの削除",
        DeleteKind::RemoveFromCatalog => "カタログからの除去（元ファイルは変更しない）",
        DeleteKind::Trash => "ゴミ箱へ移動（元ファイルを OS のゴミ箱へ移し、カタログから除く）",
        DeleteKind::TrashRaw => "RAW だけをゴミ箱へ移動（写真は同時記録の JPEG で残す）",
        DeleteKind::TrashJpeg => "同時記録の JPEG だけをゴミ箱へ移動（写真は RAW で残す）",
    };
    emit(format!(
        "{what}: asset {} 件・variant {} 件・ファイル {} 件",
        plan.assets.len(),
        plan.variants.len(),
        plan.files.len()
    ));
    for v in &plan.variants {
        let kind = if v.is_master {
            "マスター"
        } else {
            "仮想コピー"
        };
        let name = v.name.as_deref().unwrap_or("");
        emit(format!("  variant {}（{kind}）{name}", v.variant_id));
    }
    for f in &plan.files {
        emit(format!(
            "  ファイル（{}）: {}",
            f.role.as_str(),
            f.path
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "（場所が分かりません）".to_owned())
        ));
    }
}

fn print_delete_report(out: Output, plan: &DeletePlan, report: &DeleteReport) {
    if out.json {
        // 中止したとき（`executed: false`）と同じ形にする。
        out.print_json(&json!({ "plan": plan, "report": report, "executed": true }));
        return;
    }
    out.line(format!(
        "variant {} 件・asset {} 件をカタログから除きました",
        report.removed_variants.len(),
        report.removed_assets.len()
    ));
    for p in &report.trashed_files {
        out.line(format!("  ゴミ箱へ移しました: {}", p.display()));
    }
    for p in &report.skipped_missing {
        out.line(format!(
            "  元の場所になかったため、移しませんでした: {}",
            p.display()
        ));
    }
    for f in &report.failed {
        out.line(format!(
            "  失敗: {}: {}",
            f.path.display(),
            one_line(&f.reason)
        ));
    }
}

/// 削除の計画を作って実行する。
pub fn delete(
    g: &GlobalArgs,
    out: Output,
    kind: DeleteKind,
    ids: &[VariantId],
    confirmed: bool,
) -> CliResult<Status> {
    let ids = unique_ids(ids);
    let s = Session::open(g, out, &OpenOptions::default())?;
    ensure_variants(&s, &ids)?;
    let plan = s.core.plan_delete(kind, &ids)?;
    let to_trash = matches!(
        kind,
        DeleteKind::Trash | DeleteKind::TrashRaw | DeleteKind::TrashJpeg
    );
    if to_trash && !confirmed {
        if !out.json {
            print_plan(out, &plan, true);
        }
        let proceed = !out.json && ask_yes_no("ゴミ箱へ移しますか？ [y/N] ");
        if !proceed {
            s.close()?;
            if out.json {
                out.print_json(&json!({ "plan": plan, "executed": false }));
            }
            out.warn("確認していないため中止しました（実行するには --yes を付けてください）");
            return Ok(Status::Failure);
        }
    } else if !out.json {
        print_plan(out, &plan, false);
    }
    let report = s.core.execute_delete(plan.plan_id)?;
    s.close()?;
    let failed = !report.failed.is_empty();
    print_delete_report(out, &plan, &report);
    Ok(if failed {
        Status::Partial
    } else {
        Status::Success
    })
}

/// 端末で確認を求める（標準入力と標準エラーが端末のときだけ。それ以外は「いいえ」）。
///
/// Ctrl+C を押されたら「いいえ」にする（K3）。Unix では Ctrl+C で端末の読み取りが戻らないため、読み取りは
/// 別のスレッドで行い、答えを待つ間に中断を求められたかを確かめる（[`answer_is_yes`]）。
fn ask_yes_no(prompt: &str) -> bool {
    use std::io::{BufRead, IsTerminal, Write};
    if !(std::io::stdin().is_terminal() && std::io::stderr().is_terminal()) {
        return false;
    }
    eprint!("{prompt}");
    let _ = std::io::stderr().flush();
    let (tx, rx) = std::sync::mpsc::channel();
    let reader = std::thread::Builder::new()
        .name("genzo-confirm".to_owned())
        .spawn(move || {
            let mut line = String::new();
            let r = std::io::stdin().lock().read_line(&mut line).map(|_| line);
            let _ = tx.send(r);
        });
    if reader.is_err() {
        return false;
    }
    answer_is_yes(&rx, crate::interrupt::requested)
}

/// 確認の答えを待つ（`y` / `yes` なら真）。読めない・`interrupted` が真になったら「いいえ」。
fn answer_is_yes(
    rx: &std::sync::mpsc::Receiver<std::io::Result<String>>,
    interrupted: impl Fn() -> bool,
) -> bool {
    use std::sync::mpsc::RecvTimeoutError;
    loop {
        if interrupted() {
            return false;
        }
        match rx.recv_timeout(std::time::Duration::from_millis(100)) {
            Ok(Ok(line)) => {
                return matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes");
            }
            Ok(Err(_)) | Err(RecvTimeoutError::Disconnected) => return false,
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 統計の表示の行: 上位だけを出して残りをまとめ、不明を最後に足す。値も不明もなければ何も出さない。
    #[test]
    fn stats_lines_show_the_top_items_and_the_rest() {
        let b = genzo_api::StatBreakdown {
            items: [("A", 5), ("B", 3), ("C", 1)]
                .into_iter()
                .map(|(label, count)| genzo_api::StatCount {
                    label: label.to_owned(),
                    count,
                })
                .collect(),
            unknown: 2,
        };
        assert_eq!(
            stats_lines("カメラ", &b, 2),
            [
                "カメラ:",
                "         5  A",
                "         3  B",
                "         1  （ほか 1 種類）",
                "         2  （不明）"
            ]
        );
        assert_eq!(stats_lines("カメラ", &b, 0).len(), 5);
        assert!(stats_lines("カメラ", &genzo_api::StatBreakdown::default(), 2).is_empty());
    }

    /// 選別支援の結果の行: グループごとの写真・いちばんシャープな見込み・甘い見込み。
    #[test]
    fn cull_reports_are_described() {
        let v = VariantId::new;
        let r = genzo_api::CullingReport {
            analyzed: 5,
            groups: vec![genzo_api::CullingGroup {
                variant_ids: vec![v(1), v(2), v(3)],
                sharpest: v(3),
                soft: vec![v(2)],
            }],
            grouped: 3,
            soft: 1,
            without_time: 1,
            ..Default::default()
        };
        assert_eq!(
            cull_lines(&r),
            [
                "5 枚を調べました: 似た写真のグループ 1 組（3 枚）、ピントの甘い見込み 1 枚",
                "  1: 1 2 3（いちばんシャープな見込み: 3、甘い見込み: 2）",
                "1 件は撮影日時がないため調べていません",
            ]
        );
    }

    #[test]
    fn unique_ids_keep_the_order() {
        let ids: Vec<VariantId> = [3, 1, 3, 2, 1].into_iter().map(VariantId::new).collect();
        assert_eq!(
            unique_ids(&ids),
            vec![VariantId::new(3), VariantId::new(1), VariantId::new(2)]
        );
    }

    #[test]
    fn shutter_speeds() {
        assert_eq!(shutter_text(1.0 / 250.0), "1/250 秒");
        // Exif の f32 の値（1/250 は 2 進数で割り切れない）でも丸めて表示する。
        assert_eq!(shutter_text(f64::from(0.004_f32)), "1/250 秒");
        assert_eq!(shutter_text(f64::from(1.3_f32)), "1.3 秒");
        assert_eq!(shutter_text(30.0), "30 秒");
    }

    #[test]
    fn confirmation_answers() {
        let answer = |text: &str| {
            let (tx, rx) = std::sync::mpsc::channel();
            tx.send(Ok(text.to_owned())).unwrap();
            answer_is_yes(&rx, || false)
        };
        assert!(answer("y\n"));
        assert!(answer(" YES \r\n"));
        assert!(!answer("n\n"));
        assert!(!answer(""));
        // 読めない・入力が終わった。
        let (tx, rx) = std::sync::mpsc::channel::<std::io::Result<String>>();
        drop(tx);
        assert!(!answer_is_yes(&rx, || false));
    }

    /// 答えを待っている間に Ctrl+C を押されたら「いいえ」で戻る（読み取りが戻らなくても。K3）。
    #[test]
    fn confirmation_stops_waiting_on_ctrl_c() {
        let (_tx, rx) = std::sync::mpsc::channel::<std::io::Result<String>>();
        let calls = std::cell::Cell::new(0);
        let interrupted = || {
            calls.set(calls.get() + 1);
            calls.get() > 2
        };
        assert!(!answer_is_yes(&rx, interrupted));
        assert_eq!(calls.get(), 3);
    }

    #[test]
    fn paths_compare_by_components() {
        assert!(same_path(Path::new("/a/b/"), Path::new("/a/b")));
        assert!(!same_path(Path::new("/a/b"), Path::new("/a/c")));
    }
}
