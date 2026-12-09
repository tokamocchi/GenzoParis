//! 書き出しの結合テスト（01 のストーリー 7、EXP-01・EXP-04・SEC-03、04 の 2.4 節・6.4 節）。

mod common;

use std::path::{Path, PathBuf};

use common::{Env, JST_MINUTES, all_items, by_name, exif, hashes, import, wait_ok, write_jpeg};
use genzo_api::{
    Core, ErrorKind, ExportFormat, ExportOutcome, ExportReport, ExportSettings, ExportSize,
    JobResult, OutputColorSpace, VariantId,
};
use genzo_model::{ConflictPolicy, GpsCoord};

fn export(core: &Core, ids: &[VariantId], s: &ExportSettings, dest: &Path) -> ExportReport {
    let job = core.export(ids, s, dest).unwrap();
    match wait_ok(core, job) {
        JobResult::Export(r) => r,
        other => panic!("{other:?}"),
    }
}

fn written_path(r: &ExportReport, i: usize) -> PathBuf {
    match &r.items[i].outcome {
        ExportOutcome::Written { path, .. } => path.clone(),
        other => panic!("{other:?}"),
    }
}

fn has_gps(path: &Path) -> bool {
    let bytes = std::fs::read(path).unwrap();
    match exif::Reader::new().read_from_container(&mut std::io::Cursor::new(&bytes)) {
        Ok(e) => e
            .get_field(exif::Tag::GPSLatitude, exif::In::PRIMARY)
            .is_some(),
        Err(_) => false,
    }
}

fn icc_description(path: &Path) -> String {
    let d = genzo_media::decode_image_file(path).unwrap();
    assert!(d.profile.is_embedded(), "ICC を埋め込む（IQ-06）");
    d.profile
        .to_icc()
        .unwrap()
        .description()
        .unwrap_or_default()
        .to_owned()
}

/// スキップの設定で同じ名前のファイルがあれば、元のファイルを読む・現像する前に飛ばす（読めなくなった元の
/// ファイルでも、失敗ではなくスキップになる）。
#[test]
fn skip_existing_before_rendering() {
    let env = Env::new();
    write_jpeg(&env.photos.join("IMG_0001.jpg"), (160, 120), 1, None);
    let core = env.open();
    import(&core, &env.photos);
    let v1 = by_name(&all_items(&core), "IMG_0001.jpg").variant_id;
    let out = env.dir.path().join("out");
    let skip = ExportSettings {
        on_conflict: ConflictPolicy::Skip,
        ..ExportSettings::default()
    };
    let r = export(&core, &[v1], &skip, &out);
    let written = written_path(&r, 0);
    let before = std::fs::read(&written).unwrap();

    // 元のファイルを消す（現像しようとすれば失敗する）。
    std::fs::remove_file(env.photos.join("IMG_0001.jpg")).unwrap();
    let r = export(&core, &[v1], &skip, &out);
    assert_eq!((r.written, r.skipped, r.failed), (0, 1, 0), "{r:?}");
    assert!(matches!(
        &r.items[0].outcome,
        ExportOutcome::Skipped { existing: Some(p), .. } if *p == written
    ));
    assert_eq!(
        std::fs::read(&written).unwrap(),
        before,
        "既存のファイルは変えない"
    );
}

/// テスト 5: JPEG / TIFF / PNG、色空間、長辺の指定、GPS の削除、原本と同じ場所・同じ名前への書き出しの
/// 拒否、衝突時の連番。元ファイルは変わらない（DATA-01）。
#[test]
fn export_formats_sizes_gps_and_original_protection() {
    let env = Env::new();
    let gps = GpsCoord::new(35.0, 139.0);
    write_jpeg(
        &env.photos.join("IMG_0001.jpg"),
        (160, 120),
        1,
        Some(&exif(Some("2024-05-01 10:00:00"), Some(JST_MINUTES), gps)),
    );
    write_jpeg(&env.photos.join("IMG_0002.jpg"), (90, 120), 2, None);
    let before = hashes(&env.photos);
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let v1 = by_name(&items, "IMG_0001.jpg").variant_id;
    let v2 = by_name(&items, "IMG_0002.jpg").variant_id;
    let out = env.dir.path().join("out");

    // JPEG・sRGB・長辺 64・GPS を削除。
    let s = ExportSettings {
        format: ExportFormat::Jpeg { quality: 85 },
        color_space: OutputColorSpace::Srgb,
        size: ExportSize::LongEdge(64),
        remove_gps: true,
        on_conflict: ConflictPolicy::Sequence,
        remove_keywords: false,
        ..ExportSettings::default()
    };
    let r = export(&core, &[v1, v2], &s, &out);
    assert_eq!((r.written, r.skipped, r.failed), (2, 0, 0), "{r:?}");
    let p1 = written_path(&r, 0);
    assert_eq!(p1, out.join("IMG_0001.jpg"));
    let img = image::open(&p1).unwrap();
    assert_eq!((img.width(), img.height()), (64, 48));
    let img2 = image::open(written_path(&r, 1)).unwrap();
    assert_eq!((img2.width(), img2.height()), (48, 64), "縦長は高さが長辺");
    assert!(icc_description(&p1).contains("sRGB"));
    assert!(!has_gps(&p1), "GPS を書かない（SEC-03）");

    // GPS を残す設定・TIFF 16bit・Display P3・元の寸法。
    let s2 = ExportSettings {
        format: ExportFormat::Tiff16,
        color_space: OutputColorSpace::DisplayP3,
        size: ExportSize::Original,
        remove_gps: false,
        on_conflict: ConflictPolicy::Sequence,
        remove_keywords: false,
        ..ExportSettings::default()
    };
    let r = export(&core, &[v1], &s2, &out);
    let tif = written_path(&r, 0);
    assert_eq!(tif.extension().unwrap(), "tif");
    let img = image::open(&tif).unwrap();
    assert_eq!((img.width(), img.height()), (160, 120));
    assert!(matches!(img, image::DynamicImage::ImageRgb16(_)));
    assert!(icc_description(&tif).contains("Display P3"));
    assert!(has_gps(&tif), "remove_gps = false なら GPS を書く");

    // PNG 16bit・Adobe RGB。
    let s3 = ExportSettings {
        format: ExportFormat::Png16,
        color_space: OutputColorSpace::AdobeRgb,
        size: ExportSize::LongEdge(100),
        remove_gps: true,
        on_conflict: ConflictPolicy::Sequence,
        remove_keywords: false,
        ..ExportSettings::default()
    };
    let r = export(&core, &[v1], &s3, &out);
    let png = written_path(&r, 0);
    let img = image::open(&png).unwrap();
    assert_eq!((img.width(), img.height()), (100, 75));
    assert!(icc_description(&png).contains("Adobe RGB"));

    // 衝突時の連番（同じ名前がある → -1、-2）。
    let r = export(&core, &[v1], &s, &out);
    assert_eq!(written_path(&r, 0), out.join("IMG_0001-1.jpg"));
    let r = export(&core, &[v1], &s, &out);
    assert_eq!(written_path(&r, 0), out.join("IMG_0001-2.jpg"));
    // スキップ。
    let skip = ExportSettings {
        on_conflict: ConflictPolicy::Skip,
        ..s.clone()
    };
    let r = export(&core, &[v1], &skip, &out);
    assert_eq!(r.skipped, 1);
    assert!(matches!(
        &r.items[0].outcome,
        ExportOutcome::Skipped { existing: Some(p), .. } if *p == out.join("IMG_0001.jpg")
    ));
    // 上書き（原本ではない書き出し済みのファイルは置き換えられる）。
    let overwrite = ExportSettings {
        on_conflict: ConflictPolicy::Overwrite,
        ..s.clone()
    };
    let r = export(&core, &[v1], &overwrite, &out);
    assert!(matches!(
        &r.items[0].outcome,
        ExportOutcome::Written { replaced: true, .. }
    ));

    // 原本と同じ場所・同じ名前への書き出しは拒否する（上書きの設定でも。6.4 節）。
    let r = export(&core, &[v1, v2], &overwrite, &env.photos);
    assert_eq!(r.failed, 2, "{r:?}");
    for item in &r.items {
        match &item.outcome {
            ExportOutcome::Failed { error } => {
                assert_eq!(error.kind, ErrorKind::ProtectedDestination, "{error:?}");
                assert!(error.user_actionable);
            }
            other => panic!("{other:?}"),
        }
    }
    // 連番の設定なら、原本の隣に別の名前で書く（原本は変えない）。
    let r = export(&core, &[v1], &s, &env.photos);
    assert_eq!(written_path(&r, 0), env.photos.join("IMG_0001-1.jpg"));
    std::fs::remove_file(env.photos.join("IMG_0001-1.jpg")).unwrap();

    // 書き出しは、保存済みの現像設定で行う（露光量を下げると暗くなる）。
    let base = image::open(out.join("IMG_0001.jpg")).unwrap().to_rgb8();
    core.paste_settings(
        &genzo_api::DevelopSettings {
            exposure_ev: -2.0,
            ..Default::default()
        },
        &[v1],
        Default::default(),
    )
    .unwrap();
    let dark_dir = env.dir.path().join("dark");
    let r = export(&core, &[v1], &s, &dark_dir);
    let dark = image::open(written_path(&r, 0)).unwrap().to_rgb8();
    let mean = |i: &image::RgbImage| i.as_raw().iter().map(|&v| f64::from(v)).sum::<f64>();
    assert!(mean(&dark) < mean(&base) * 0.8);

    core.close().unwrap();
    assert_eq!(
        hashes(&env.photos),
        before,
        "元ファイルは変わらない（DATA-01）"
    );
}

/// 書き出したファイルの Exif の GPS の値（genzo-media で読み直す。なければ `None`）。
fn exported_gps(path: &Path) -> Option<GpsCoord> {
    genzo_media::decode_image_file(path).unwrap().metadata.gps
}

/// Exif の度分秒（秒は 1/10000 単位）で書いて読み直した値なので、1e-6 度の違いを許す。
fn assert_near(g: Option<GpsCoord>, expected: GpsCoord, what: &str) {
    let g = g.unwrap_or_else(|| panic!("{what}: GPS がない"));
    assert!(
        (g.lat - expected.lat).abs() < 1e-6 && (g.lon - expected.lon).abs() < 1e-6,
        "{what}: {g:?}（期待 {expected:?}）"
    );
}

/// 後から付けた位置（LIB-21）は書き出しの Exif に入る: 位置のない写真に付けると入り、カメラの位置は付けた位置で
/// 置き換え、GPS を削除する設定では付けた位置も書かず、付けた位置を消すとカメラの位置に戻る。元のファイルは
/// 変わらない（DATA-01）。
#[test]
fn assigned_locations_are_written_to_the_exported_exif() {
    let env = Env::new();
    let camera = GpsCoord::new(34.985_849, 135.758_766).unwrap();
    write_jpeg(
        &env.photos.join("CAM.jpg"),
        (64, 48),
        1,
        Some(&exif(
            Some("2024-05-01 10:00:00"),
            Some(JST_MINUTES),
            Some(camera),
        )),
    );
    write_jpeg(
        &env.photos.join("NOGPS.jpg"),
        (64, 48),
        2,
        Some(&exif(Some("2024-05-01 10:01:00"), Some(JST_MINUTES), None)),
    );
    let before = hashes(&env.photos);
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let cam = by_name(&items, "CAM.jpg").variant_id;
    let nogps = by_name(&items, "NOGPS.jpg").variant_id;
    let out = env.dir.path().join("out");
    let keep = ExportSettings {
        format: ExportFormat::Jpeg { quality: 85 },
        color_space: OutputColorSpace::Srgb,
        size: ExportSize::LongEdge(32),
        remove_gps: false,
        on_conflict: ConflictPolicy::Sequence,
        remove_keywords: false,
        ..ExportSettings::default()
    };

    // 付ける前: カメラの位置だけ。
    let r = export(&core, &[cam, nogps], &keep, &out);
    assert_near(exported_gps(&written_path(&r, 0)), camera, "カメラの位置");
    assert_eq!(exported_gps(&written_path(&r, 1)), None);

    // 付けると、位置のない写真にも入り、カメラの位置は置き換える。
    let tokyo = GpsCoord::new(35.681_236, 139.767_125).unwrap();
    assert_eq!(
        core.edit_locations(&[cam, nogps], Some(tokyo))
            .unwrap()
            .changed,
        2
    );
    let r = export(&core, &[cam, nogps], &keep, &out);
    assert_near(exported_gps(&written_path(&r, 0)), tokyo, "置き換えた位置");
    assert_near(exported_gps(&written_path(&r, 1)), tokyo, "付けた位置");
    // 南半球・西経（S・W の記号）。
    let rio = GpsCoord::new(-22.951_916, -43.210_487).unwrap();
    core.edit_locations(&[nogps], Some(rio)).unwrap();
    let r = export(&core, &[nogps], &keep, &out);
    assert_near(exported_gps(&written_path(&r, 0)), rio, "南半球・西経");

    // GPS を削除する設定では、付けた位置も書かない。
    let remove = ExportSettings {
        remove_gps: true,
        ..keep.clone()
    };
    let r = export(&core, &[cam, nogps], &remove, &out);
    for i in 0..2 {
        assert!(
            !has_gps(&written_path(&r, i)),
            "{i}: GPS を書かない（SEC-03）"
        );
    }

    // 付けた位置を消すと、カメラの位置に戻る（カメラの位置がなければ書かない）。
    core.edit_locations(&[cam, nogps], None).unwrap();
    let r = export(&core, &[cam, nogps], &keep, &out);
    assert_near(
        exported_gps(&written_path(&r, 0)),
        camera,
        "戻したカメラの位置",
    );
    assert_eq!(exported_gps(&written_path(&r, 1)), None);

    core.close().unwrap();
    assert_eq!(
        hashes(&env.photos),
        before,
        "元ファイルは変わらない（DATA-01）"
    );
}

/// 書き出しの設定の誤りは、ジョブを投入する前に知らせる。
#[test]
fn invalid_export_settings_are_rejected() {
    let env = Env::new();
    let core = env.open();
    let bad = ExportSettings {
        format: ExportFormat::Jpeg { quality: 0 },
        ..Default::default()
    };
    let err = core
        .export(&[VariantId::new(1)], &bad, env.dir.path())
        .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::InvalidInput);
    core.close().unwrap();
}

/// 名前が同じ別のフォルダの写真を「上書き」で書き出す設定（原本の照合の対象: 6.4 節）。
fn overwrite_original_size() -> ExportSettings {
    ExportSettings {
        format: ExportFormat::Jpeg { quality: 80 },
        size: ExportSize::Original,
        on_conflict: ConflictPolicy::Overwrite,
        ..Default::default()
    }
}

/// フォルダ `dir` の中のファイルの variant（マスター）。フォルダは名前で比べる（OS によるパスの表記の
/// 違い（ドライブ文字の大文字・小文字など）に左右されないように。テストのフォルダの名前はすべて違う）。
fn variant_in(core: &Core, dir: &Path) -> VariantId {
    let found: Vec<VariantId> = all_items(core)
        .into_iter()
        .filter(|s| s.is_master)
        .map(|s| s.variant_id)
        .filter(|&v| {
            core.variant_details(v).unwrap().files.iter().any(|f| {
                f.path
                    .as_deref()
                    .and_then(Path::parent)
                    .and_then(Path::file_name)
                    == dir.file_name()
            })
        })
        .collect();
    assert_eq!(found.len(), 1, "{} の写真: {found:?}", dir.display());
    found[0]
}

fn assert_protected(r: &ExportReport, what: &str) {
    assert_eq!((r.written, r.failed), (0, 1), "{what}: {r:?}");
    match &r.items[0].outcome {
        ExportOutcome::Failed { error } => {
            assert_eq!(
                error.kind,
                ErrorKind::ProtectedDestination,
                "{what}: {error:?}"
            )
        }
        other => panic!("{what}: {other:?}"),
    }
}

/// 書き出し先が、カタログに **別のパス**（シンボリックリンクを経由したフォルダ）で登録された原本の
/// 場所でも、上書きの設定で原本を置き換えない（6.4 節「パスの文字列だけでなく、ファイルの同一性でも
/// 照合する」。DATA-01）。書き出し先は、実際のフォルダ・別のリンク・`..` を含むパスの 3 通り。
#[cfg(unix)]
#[test]
fn overwrite_refuses_originals_registered_through_a_linked_folder() {
    let env = Env::new();
    let real = env.photos.join("real");
    let other = env.photos.join("other");
    write_jpeg(&real.join("IMG_0001.jpg"), (64, 48), 1, None);
    write_jpeg(&other.join("IMG_0001.jpg"), (48, 64), 2, None);
    let link = env.dir.path().join("link");
    let link2 = env.dir.path().join("link2");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    std::os::unix::fs::symlink(&real, &link2).unwrap();
    let before = hashes(&env.photos);
    let core = env.open();
    // real はリンクを経由して登録する（カタログにはリンクのパスが残る）。
    import(&core, &link);
    import(&core, &other);
    let v_other = variant_in(&core, &other);
    let s = overwrite_original_size();
    for (what, dest) in [
        ("実際のフォルダ", real.clone()),
        ("別のリンク", link2.clone()),
        ("`..` を含むパス", other.join("..").join("real")),
    ] {
        let r = export(&core, &[v_other], &s, &dest);
        assert_protected(&r, what);
    }
    core.close().unwrap();
    assert_eq!(
        hashes(&env.photos),
        before,
        "元ファイルは変わらない（DATA-01）"
    );
}

/// 書き出し先に、シンボリックリンクの後の `..` を含むパスを渡したとき、OS の解釈（リンク先の親）の
/// フォルダへ書き出す。字面でリンクの親へ戻して、別のフォルダのファイルを上書きしない
/// （`L` が `A/sub` を指すとき、`L/../out` は `A/out`。`L` の親の `out` ではない）。
#[cfg(unix)]
#[test]
fn export_destination_with_parent_dir_after_a_symlink_uses_the_folder_the_os_means() {
    let env = Env::new();
    write_jpeg(&env.photos.join("IMG_0001.jpg"), (64, 48), 1, None);
    let root = env.dir.path();
    let a = root.join("A");
    std::fs::create_dir_all(a.join("sub")).unwrap();
    std::os::unix::fs::symlink(a.join("sub"), root.join("L")).unwrap();
    // 字面で畳むと選ばれてしまう別のフォルダ（root/out）に、カタログにない同じ名前のファイルがある。
    let other = root.join("out");
    std::fs::create_dir_all(&other).unwrap();
    std::fs::write(other.join("IMG_0001.jpg"), b"not in the catalog").unwrap();
    let core = env.open();
    import(&core, &env.photos);
    let v = variant_in(&core, &env.photos);

    let dest = root.join("L").join("..").join("out");
    let r = export(&core, &[v], &overwrite_original_size(), &dest);
    assert_eq!((r.written, r.failed), (1, 0), "{r:?}");
    // 別のフォルダのファイルは変わらない。
    assert!(
        std::fs::read(other.join("IMG_0001.jpg")).unwrap() == b"not in the catalog",
        "リンクの親の out（OS の解釈ではない別のフォルダ）を上書きした: {r:?}"
    );
    // 書き出し先は OS の解釈の A/out（実在しなければ、別の場所へ書いている）。
    let same = |x: &Path, y: &Path| same_file::is_same_file(x, y).unwrap_or(false);
    assert!(
        same(&r.dest_dir, &a.join("out")),
        "書き出し先が OS の解釈と違う: {:?}",
        r.dest_dir
    );
    let written = written_path(&r, 0);
    assert!(
        same(&written, &a.join("out").join("IMG_0001.jpg")),
        "書き出したファイルの場所が OS の解釈と違う: {written:?}"
    );
    core.close().unwrap();
}

/// 大文字・小文字を区別しないファイルシステム（Windows・macOS の既定）では、書き出し先のフォルダ名の
/// 大文字・小文字が違っても、上書きの設定でカタログの原本を置き換えない（6.4 節）。区別するファイル
/// システム（Linux の既定など）では、別のフォルダになるので飛ばす。
#[test]
fn overwrite_refuses_originals_when_the_folder_differs_only_in_case() {
    let env = Env::new();
    let dir = env.photos.join("Case");
    let other = env.photos.join("other");
    write_jpeg(&dir.join("IMG_0001.jpg"), (64, 48), 1, None);
    let upper = env.photos.join("CASE");
    if !upper.join("IMG_0001.jpg").is_file() {
        eprintln!("大文字・小文字を区別するファイルシステムのため飛ばす");
        return;
    }
    write_jpeg(&other.join("IMG_0001.jpg"), (48, 64), 2, None);
    let before = hashes(&env.photos);
    let core = env.open();
    import(&core, &env.photos);
    let v_other = variant_in(&core, &other);
    let r = export(&core, &[v_other], &overwrite_original_size(), &upper);
    assert_protected(&r, "大文字のフォルダ名");
    core.close().unwrap();
    assert_eq!(hashes(&env.photos), before);
}

/// フォルダ分け（EXP-09）: 撮影日・カメラで、書き出し先のフォルダの中のフォルダに分けて書き出す。同じ書き出しの中で
/// 同じフォルダ・同じ名前になったら上書きの設定でも連番を付け、別のフォルダの同じ名前はそのまま書く。フォルダ分けの
/// フォルダが原本のフォルダと同じ場所でも、原本は置き換えない（6.4 節。DATA-01）。
#[test]
fn subfolders_split_exports_by_capture_date_and_camera() {
    let env = Env::new();
    let day1 = env.photos.join("day1");
    let day2 = env.photos.join("day2");
    let shot = |local: &str| exif(Some(local), Some(JST_MINUTES), None);
    write_jpeg(
        &day1.join("IMG_0001.jpg"),
        (64, 48),
        1,
        Some(&shot("2024-05-01 10:00:00")),
    );
    write_jpeg(
        &day2.join("IMG_0001.jpg"),
        (48, 64),
        2,
        Some(&shot("2024-05-02 09:30:00")),
    );
    let before = hashes(&env.photos);
    let core = env.open();
    import(&core, &env.photos);
    let v1 = variant_in(&core, &day1);
    let v2 = variant_in(&core, &day2);
    let s = overwrite_original_size();
    let run = |dest: &Path, subfolder: &str| -> ExportReport {
        let job = core
            .export_into(&[v1, v2], &s, dest, None, Some(subfolder))
            .unwrap();
        match wait_ok(&core, job) {
            JobResult::Export(r) => r,
            other => panic!("{other:?}"),
        }
    };

    // 撮影日で分ける（同じ名前の 2 枚が別のフォルダに入る）。結果の書き出し先は、指定したフォルダのまま。
    let out = env.dir.path().join("out");
    let r = run(&out, "{year}/{year}-{month}-{day}");
    assert_eq!((r.written, r.failed, r.skipped), (2, 0, 0), "{r:?}");
    assert_eq!(r.dest_dir, out);
    assert_eq!(
        written_path(&r, 0),
        out.join("2024").join("2024-05-01").join("IMG_0001.jpg")
    );
    assert_eq!(
        written_path(&r, 1),
        out.join("2024").join("2024-05-02").join("IMG_0001.jpg")
    );
    // もう一度（上書きの設定）: 前に書き出したファイルは置き換える。
    let r = run(&out, "{year}/{year}-{month}-{day}");
    for item in &r.items {
        assert!(
            matches!(&item.outcome, ExportOutcome::Written { replaced: true, .. }),
            "{item:?}"
        );
    }

    // 同じフォルダに入る 2 枚（年とカメラ）: 同じ書き出しの中では上書きせず、連番を付ける。`\` も区切り。
    let r = run(&out, "{camera}\\{year}");
    let folder = out.join("GenzoTest Synthetic").join("2024");
    assert_eq!(written_path(&r, 0), folder.join("IMG_0001.jpg"));
    assert_eq!(written_path(&r, 1), folder.join("IMG_0001-1.jpg"));

    // フォルダ分けのフォルダが、原本のフォルダそのもの: 上書きの設定でも原本は置き換えない（どちらの写真も、
    // day1 の原本と同じ場所・同じ名前になるので失敗にする。書き出し先のフォルダそのものの場合と同じ）。
    let r = run(&env.photos, "day1");
    assert_eq!((r.written, r.failed), (0, 2), "{r:?}");
    for item in &r.items {
        match &item.outcome {
            ExportOutcome::Failed { error } => {
                assert_eq!(error.kind, ErrorKind::ProtectedDestination, "{error:?}")
            }
            other => panic!("{other:?}"),
        }
    }
    // 連番の設定なら、原本の隣に別の名前で書く（原本は変えない）。
    let sequence = ExportSettings {
        on_conflict: ConflictPolicy::Sequence,
        ..s.clone()
    };
    let job = core
        .export_into(&[v2], &sequence, &env.photos, None, Some("day1"))
        .unwrap();
    let JobResult::Export(r) = wait_ok(&core, job) else {
        panic!()
    };
    assert_eq!(written_path(&r, 0), day1.join("IMG_0001-1.jpg"));
    std::fs::remove_file(day1.join("IMG_0001-1.jpg")).unwrap();

    // 正しくないテンプレート（書き出し先の外に出る書き方・写真ごとに変わる項目）は、ジョブを始めない。
    for bad in ["../外", "{year}//{day}", "{seq}", "{name}"] {
        assert!(
            matches!(
                core.export_into(&[v1], &s, &out, None, Some(bad)),
                Err(genzo_api::ApiError::InvalidArgument(_))
            ),
            "{bad}"
        );
    }
    assert!(!env.dir.path().join("外").exists());
    // 空のテンプレートはフォルダ分けをしない（JSON のコマンド。画面と同じ経路）。
    let flat = env.dir.path().join("flat");
    let job = match core
        .execute(genzo_api::Command::Export {
            variant_ids: vec![v1],
            settings: s.clone(),
            dest_dir: flat.clone(),
            file_naming: None,
            subfolder: Some("  ".to_owned()),
        })
        .unwrap()
    {
        genzo_api::Response::JobStarted { job_id } => job_id,
        other => panic!("{other:?}"),
    };
    let JobResult::Export(r) = wait_ok(&core, job) else {
        panic!()
    };
    assert_eq!(written_path(&r, 0), flat.join("IMG_0001.jpg"));

    core.close().unwrap();
    assert_eq!(
        hashes(&env.photos),
        before,
        "元ファイルは変わらない（DATA-01）"
    );
}

/// フォルダ分け（EXP-09）のフォルダが、書き出し先の外を指すリンクなら、たどらない（リンク先にフォルダを作らず、
/// 書き出さず、上書きの設定でもリンク先のファイルを置き換えない。その写真は失敗にする）。リンクのないフォルダへは
/// 今までどおり書き出す。
#[cfg(unix)]
#[test]
fn subfolders_do_not_follow_links_out_of_the_destination() {
    let env = Env::new();
    write_jpeg(
        &env.photos.join("IMG_0001.jpg"),
        (64, 48),
        1,
        Some(&exif(Some("2024-05-01 10:00:00"), Some(JST_MINUTES), None)),
    );
    let core = env.open();
    import(&core, &env.photos);
    let v = by_name(&all_items(&core), "IMG_0001.jpg").variant_id;
    let s = overwrite_original_size();
    let out = env.dir.path().join("out");
    let outside = env.dir.path().join("outside");
    std::fs::create_dir_all(&out).unwrap();
    std::fs::create_dir_all(outside.join("2024-05-01")).unwrap();
    // リンク先にある、書き出しの対象に選んでいないファイル（同じ名前）。
    let victim = outside.join("2024-05-01").join("IMG_0001.jpg");
    std::fs::write(&victim, b"keep me").unwrap();
    let run = |subfolder: &str| -> ExportReport {
        let job = core
            .export_into(&[v], &s, &out, None, Some(subfolder))
            .unwrap();
        match wait_ok(&core, job) {
            JobResult::Export(r) => r,
            other => panic!("{other:?}"),
        }
    };
    let assert_refused = |r: &ExportReport, what: &str| {
        assert_eq!((r.written, r.failed), (0, 1), "{what}: {r:?}");
        match &r.items[0].outcome {
            ExportOutcome::Failed { error } => {
                assert_eq!(error.kind, ErrorKind::FileAccess, "{what}: {error:?}");
                assert!(error.message.contains("リンク"), "{what}: {error:?}");
            }
            other => panic!("{what}: {other:?}"),
        }
    };

    // 1 階層目がリンク（out/2024 → outside）: 2 階層目（outside/2024-05-01）へは書かない。
    std::os::unix::fs::symlink(&outside, out.join("2024")).unwrap();
    assert_refused(&run("{year}/{year}-{month}-{day}"), "1 階層目がリンク");
    // 最後の階層がリンク（out/納品 → outside/2024-05-01）。
    std::os::unix::fs::symlink(outside.join("2024-05-01"), out.join("納品")).unwrap();
    assert_refused(&run("納品"), "最後の階層がリンク");
    // リンク先に、まだないフォルダも作らない。
    assert_refused(&run("{year}/新しいフォルダ"), "リンクの先に新しいフォルダ");
    assert!(!outside.join("新しいフォルダ").exists());
    assert_eq!(std::fs::read(&victim).unwrap(), b"keep me");
    assert_eq!(
        std::fs::read_dir(outside.join("2024-05-01"))
            .unwrap()
            .count(),
        1,
        "リンク先には何も書かない"
    );
    // フォルダ分けの名前と同じ名前のファイルがあるときも、その写真を失敗にする。
    std::fs::write(out.join("file"), b"x").unwrap();
    let r = run("file");
    assert_eq!((r.written, r.failed), (0, 1), "{r:?}");
    // リンクのないフォルダへは書き出せる（同じ書き出し先）。
    let r = run("{camera}/{year}");
    assert_eq!(
        written_path(&r, 0),
        out.join("GenzoTest Synthetic")
            .join("2024")
            .join("IMG_0001.jpg")
    );
    // 書き出し先のフォルダそのものがリンクなのは、利用者が選んだ場所なのでそのまま使う。
    let link_dest = env.dir.path().join("link-dest");
    let real_dest = env.dir.path().join("real-dest");
    std::fs::create_dir_all(&real_dest).unwrap();
    std::os::unix::fs::symlink(&real_dest, &link_dest).unwrap();
    let job = core
        .export_into(&[v], &s, &link_dest, None, Some("{year}"))
        .unwrap();
    let JobResult::Export(r) = wait_ok(&core, job) else {
        panic!()
    };
    assert_eq!(r.written, 1, "{r:?}");
    assert!(real_dest.join("2024").join("IMG_0001.jpg").is_file());
    core.close().unwrap();
}
