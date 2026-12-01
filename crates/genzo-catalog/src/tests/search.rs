//! 検索（LIB-07・LIB-08）のテスト: フィルター、並べ替え（同じ撮影日時・NULL）、表示範囲の詳細。

use chrono::{TimeZone, Utc};
use genzo_model::{AssetKind, ColorLabel, FileStatus, Flag, Rating, VariantId};

use super::{Fixture, photo_req, video_req};
use crate::{Filter, FolderFilter, Sort, SortDirection, SortKey};

/// 並べ替えのテスト用のカタログ。
///
/// | 名前 | 撮影日時（JST） | 評価 |
/// |---|---|---|
/// | C.ARW | 2024-05-02 10:00 | 3 |
/// | A.ARW | 2024-05-01 10:00 | 5 |
/// | B.ARW | 2024-05-01 10:00（A と同じ） | 1 |
/// | N1.ARW | なし | 0 |
/// | D.ARW | 2024-04-30 10:00 | 3 |
/// | N2.ARW | なし | 2 |
struct SortFixture {
    f: Fixture,
    c: VariantId,
    a: VariantId,
    b: VariantId,
    n1: VariantId,
    d: VariantId,
    n2: VariantId,
}

fn sort_fixture() -> SortFixture {
    let mut f = Fixture::new();
    let mut add = |name: &str, n: u64, when: Option<&str>, rating: u8| {
        let o = f.photo(name, n, when);
        f.cat
            .set_rating(&[o.master_variant_id], Rating::new(rating).unwrap())
            .unwrap();
        o.master_variant_id
    };
    let c = add("C.ARW", 1, Some("2024:05:02 10:00:00"), 3);
    let a = add("A.ARW", 2, Some("2024:05:01 10:00:00"), 5);
    let b = add("B.ARW", 3, Some("2024:05:01 10:00:00"), 1);
    let n1 = add("N1.ARW", 4, None, 0);
    let d = add("D.ARW", 5, Some("2024:04:30 10:00:00"), 3);
    let n2 = add("N2.ARW", 6, None, 2);
    SortFixture {
        f,
        c,
        a,
        b,
        n1,
        d,
        n2,
    }
}

fn sorted(s: &SortFixture, key: SortKey, direction: SortDirection) -> Vec<VariantId> {
    s.f.cat
        .search(&Filter::default(), &Sort::new(key, direction))
        .unwrap()
}

#[test]
fn capture_time_sort_puts_null_last_and_ties_by_variant_id() {
    let s = sort_fixture();
    assert_eq!(
        sorted(&s, SortKey::CaptureTime, SortDirection::Ascending),
        vec![s.d, s.a, s.b, s.c, s.n1, s.n2]
    );
    // 降順でも、撮影日時のないものは最後、同じ日時は variant.id の順。
    assert_eq!(
        sorted(&s, SortKey::CaptureTime, SortDirection::Descending),
        vec![s.c, s.a, s.b, s.d, s.n1, s.n2]
    );
}

#[test]
fn virtual_copies_sort_next_to_their_master_by_id() {
    let mut s = sort_fixture();
    // A の仮想コピーは A と同じ撮影日時。B（A と同じ日時）より id が大きいので B の後。
    let vc = s.f.cat.create_virtual_copy(s.a, None).unwrap();
    assert_eq!(
        sorted(&s, SortKey::CaptureTime, SortDirection::Ascending),
        vec![s.d, s.a, s.b, vc, s.c, s.n1, s.n2]
    );
    let masters =
        s.f.cat
            .search(
                &Filter {
                    masters_only: true,
                    ..Default::default()
                },
                &Sort::default(),
            )
            .unwrap();
    assert!(!masters.contains(&vc));
    assert_eq!(masters.len(), 6);
}

#[test]
fn file_name_rating_and_import_order_sorts() {
    let s = sort_fixture();
    assert_eq!(
        sorted(&s, SortKey::FileName, SortDirection::Ascending),
        vec![s.a, s.b, s.c, s.d, s.n1, s.n2]
    );
    assert_eq!(
        sorted(&s, SortKey::FileName, SortDirection::Descending),
        vec![s.n2, s.n1, s.d, s.c, s.b, s.a]
    );
    // 評価が同じ（C と D は 3）ものは variant.id の順。
    assert_eq!(
        sorted(&s, SortKey::Rating, SortDirection::Descending),
        vec![s.a, s.c, s.d, s.n2, s.b, s.n1]
    );
    assert_eq!(
        sorted(&s, SortKey::Rating, SortDirection::Ascending),
        vec![s.n1, s.b, s.n2, s.c, s.d, s.a]
    );
    assert_eq!(
        sorted(&s, SortKey::ImportOrder, SortDirection::Ascending),
        vec![s.c, s.a, s.b, s.n1, s.d, s.n2]
    );
    assert_eq!(
        sorted(&s, SortKey::ImportOrder, SortDirection::Descending),
        vec![s.n2, s.d, s.n1, s.b, s.a, s.c]
    );
}

#[test]
fn rating_flag_and_label_filters() {
    let mut s = sort_fixture();
    let search = |s: &SortFixture, filter: Filter| {
        s.f.cat
            .search(
                &filter,
                &Sort::new(SortKey::ImportOrder, SortDirection::Ascending),
            )
            .unwrap()
    };
    // ★3 以上。
    assert_eq!(
        search(
            &s,
            Filter {
                rating_min: Rating::new(3),
                ..Default::default()
            }
        ),
        vec![s.c, s.a, s.d]
    );
    // ★1〜3（境界を含む）。
    assert_eq!(
        search(
            &s,
            Filter {
                rating_min: Rating::new(1),
                rating_max: Rating::new(3),
                ..Default::default()
            }
        ),
        vec![s.c, s.b, s.d, s.n2]
    );
    s.f.cat.set_flag(&[s.a, s.b], Flag::Picked).unwrap();
    s.f.cat.set_flag(&[s.c], Flag::Rejected).unwrap();
    assert_eq!(
        search(
            &s,
            Filter {
                flags: Some(vec![Flag::Picked]),
                ..Default::default()
            }
        ),
        vec![s.a, s.b]
    );
    assert_eq!(
        search(
            &s,
            Filter {
                flags: Some(vec![Flag::None, Flag::Rejected]),
                ..Default::default()
            }
        ),
        vec![s.c, s.n1, s.d, s.n2]
    );
    assert_eq!(
        search(
            &s,
            Filter {
                flags: Some(vec![]),
                ..Default::default()
            }
        ),
        vec![]
    );
    s.f.cat
        .set_color_label(&[s.a], Some(ColorLabel::Red))
        .unwrap();
    s.f.cat
        .set_color_label(&[s.b], Some(ColorLabel::Blue))
        .unwrap();
    assert_eq!(
        search(
            &s,
            Filter {
                color_labels: Some(vec![Some(ColorLabel::Red), Some(ColorLabel::Blue)]),
                ..Default::default()
            }
        ),
        vec![s.a, s.b]
    );
    assert_eq!(
        search(
            &s,
            Filter {
                color_labels: Some(vec![None]),
                ..Default::default()
            }
        ),
        vec![s.c, s.n1, s.d, s.n2]
    );
    assert_eq!(
        search(
            &s,
            Filter {
                color_labels: Some(vec![]),
                ..Default::default()
            }
        ),
        vec![]
    );
    // 一括変更の結果。
    let (r, fl, l) = s.f.cat.variant_marks(s.a).unwrap();
    assert_eq!((r.get(), fl, l), (5, Flag::Picked, Some(ColorLabel::Red)));
    s.f.cat.set_color_label(&[s.a], None).unwrap();
    assert_eq!(s.f.cat.variant_marks(s.a).unwrap().2, None);
    // まとめて読む: 問い合わせた順。存在しない id は飛ばす。
    let marks =
        s.f.cat
            .marks_of_variants(&[s.c, VariantId::new(999_999), s.a])
            .unwrap();
    assert_eq!(
        marks
            .iter()
            .map(|m| (m.variant_id, m.rating.get(), m.flag, m.color_label))
            .collect::<Vec<_>>(),
        vec![(s.c, 3, Flag::Rejected, None), (s.a, 5, Flag::Picked, None)]
    );
    assert!(s.f.cat.marks_of_variants(&[]).unwrap().is_empty());
    // 存在しない id は数えない。
    assert_eq!(
        s.f.cat
            .set_rating(&[s.a, VariantId::new(9999)], Rating::MIN)
            .unwrap(),
        1
    );
    assert_eq!(s.f.cat.set_rating(&[], Rating::MIN).unwrap(), 0);
    assert_eq!(s.f.cat.count(&Filter::default()).unwrap(), 6);
}

#[test]
fn capture_time_range_is_utc_and_half_open() {
    let s = sort_fixture();
    // A と B は 2024-05-01 10:00 JST = 01:00 UTC。
    let from = Utc.with_ymd_and_hms(2024, 5, 1, 1, 0, 0).unwrap();
    let until = Utc.with_ymd_and_hms(2024, 5, 2, 1, 0, 0).unwrap();
    let r =
        s.f.cat
            .search(
                &Filter {
                    captured_from: Some(from),
                    captured_until: Some(until),
                    ..Default::default()
                },
                &Sort::default(),
            )
            .unwrap();
    // 下限は含み、上限（C の時刻）は含まない。撮影日時のないものは除く。
    assert_eq!(r, vec![s.a, s.b]);
    let r =
        s.f.cat
            .search(
                &Filter {
                    captured_from: Some(from),
                    ..Default::default()
                },
                &Sort::default(),
            )
            .unwrap();
    assert_eq!(r, vec![s.a, s.b, s.c]);
    // 範囲外の年でもエラーにならない。
    let far = Utc.with_ymd_and_hms(20000, 1, 1, 0, 0, 0).unwrap();
    let r =
        s.f.cat
            .search(
                &Filter {
                    captured_until: Some(far),
                    ..Default::default()
                },
                &Sort::default(),
            )
            .unwrap();
    assert_eq!(r.len(), 4);
}

#[test]
fn camera_lens_kind_and_status_filters() {
    let mut f = Fixture::new();
    let a = f.photo("A.ARW", 1, None);
    let mut req = photo_req(f.folder, "B.ARW", 2, None);
    req.metadata = crate::MediaMetadata::Photo(super::photo_meta("ILCE-7RM5", "FE 50mm F1.2 GM"));
    let b = f.cat.register_file(&req).unwrap();
    let v = f
        .cat
        .register_file(&video_req(f.folder, "C.MP4", 3, None))
        .unwrap();
    let all = Sort::new(SortKey::ImportOrder, SortDirection::Ascending);
    let search = |f: &Fixture, filter: Filter| f.cat.search(&filter, &all).unwrap();
    assert_eq!(
        search(
            &f,
            Filter {
                cameras: Some(vec!["SONY ILCE-7RM5".to_owned()]),
                ..Default::default()
            }
        ),
        vec![b.master_variant_id]
    );
    assert_eq!(
        search(
            &f,
            Filter {
                lenses: Some(vec![
                    "FE 24-70mm F2.8 GM II".to_owned(),
                    "FE 50mm F1.2 GM".to_owned()
                ]),
                ..Default::default()
            }
        ),
        vec![a.master_variant_id, b.master_variant_id]
    );
    assert_eq!(
        search(
            &f,
            Filter {
                kind: Some(AssetKind::Video),
                ..Default::default()
            }
        ),
        vec![v.master_variant_id]
    );
    assert_eq!(
        search(
            &f,
            Filter {
                kind: Some(AssetKind::Photo),
                ..Default::default()
            }
        )
        .len(),
        2
    );
    f.cat
        .set_file_status(b.file_id, FileStatus::Missing, Some("移動された"))
        .unwrap();
    assert_eq!(
        search(
            &f,
            Filter {
                file_statuses: Some(vec![FileStatus::Missing, FileStatus::Error]),
                ..Default::default()
            }
        ),
        vec![b.master_variant_id]
    );
    assert_eq!(
        f.cat.distinct_cameras().unwrap(),
        vec![
            ("SONY ILCE-7M4".to_owned(), 1),
            ("SONY ILCE-7RM5".to_owned(), 1)
        ]
    );
    assert_eq!(f.cat.distinct_lenses().unwrap().len(), 2);
}

#[test]
fn folder_filter_with_and_without_subfolders() {
    let mut f = Fixture::new();
    let top = f.photo("A.ARW", 1, None);
    let sub = f.cat.ensure_folder(f.volume, "2024/京都/day1").unwrap();
    let other = f.cat.ensure_folder(f.volume, "2024/大阪").unwrap();
    let in_sub = f
        .cat
        .register_file(&photo_req(sub, "B.ARW", 2, None))
        .unwrap();
    let in_other = f
        .cat
        .register_file(&photo_req(other, "C.ARW", 3, None))
        .unwrap();
    let all = Sort::new(SortKey::ImportOrder, SortDirection::Ascending);
    let only = |include_subfolders: bool, folder| {
        f.cat
            .search(
                &Filter {
                    folder: Some(FolderFilter {
                        folder_id: folder,
                        include_subfolders,
                    }),
                    ..Default::default()
                },
                &all,
            )
            .unwrap()
    };
    assert_eq!(only(false, f.folder), vec![top.master_variant_id]);
    assert_eq!(
        only(true, f.folder),
        vec![top.master_variant_id, in_sub.master_variant_id]
    );
    let root = f.cat.find_folder(f.volume, "").unwrap().unwrap();
    assert_eq!(only(false, root), vec![]);
    assert_eq!(
        only(true, root),
        vec![
            top.master_variant_id,
            in_sub.master_variant_id,
            in_other.master_variant_id
        ]
    );
}

#[test]
fn keyword_filter_includes_child_keywords() {
    let mut f = Fixture::new();
    let a = f.photo("A.ARW", 1, None).master_variant_id;
    let b = f.photo("B.ARW", 2, None).master_variant_id;
    let c = f.photo("C.ARW", 3, None).master_variant_id;
    let place = f.cat.ensure_keyword(None, "場所").unwrap();
    let kyoto = f.cat.ensure_keyword(Some(place), "京都").unwrap();
    let gion = f.cat.ensure_keyword(Some(kyoto), "祇園").unwrap();
    let family = f.cat.ensure_keyword(None, "家族").unwrap();
    f.cat.add_keyword(&[a], kyoto).unwrap();
    f.cat.add_keyword(&[b], gion).unwrap();
    f.cat.add_keyword(&[b, c], family).unwrap();
    let all = Sort::new(SortKey::ImportOrder, SortDirection::Ascending);
    let by = |kws: Vec<genzo_model::KeywordId>| {
        f.cat
            .search(
                &Filter {
                    keywords: kws,
                    ..Default::default()
                },
                &all,
            )
            .unwrap()
    };
    assert_eq!(by(vec![place]), vec![a, b]);
    assert_eq!(by(vec![kyoto]), vec![a, b]);
    assert_eq!(by(vec![gion]), vec![b]);
    // 複数のキーワードは AND。
    assert_eq!(by(vec![place, family]), vec![b]);
    assert_eq!(by(vec![family]), vec![b, c]);
}

#[test]
fn combined_filters_and_explain() {
    let s = sort_fixture();
    let filter = Filter {
        rating_min: Rating::new(1),
        kind: Some(AssetKind::Photo),
        text: Some("arw".to_owned()),
        cameras: Some(vec!["SONY ILCE-7M4".to_owned()]),
        ..Default::default()
    };
    let r = s.f.cat.search(&filter, &Sort::default()).unwrap();
    assert_eq!(r, vec![s.d, s.a, s.b, s.c, s.n2]);
    assert_eq!(s.f.cat.count(&filter).unwrap(), 5);
    let plan = s.f.cat.explain_search(&filter, &Sort::default()).unwrap();
    assert!(!plan.is_empty());
}

#[test]
fn summaries_follow_requested_order_and_skip_missing() {
    let mut s = sort_fixture();
    let jpg = s.f.photo("A.JPG", 99, Some("2024:05:01 10:00:00"));
    assert!(jpg.paired);
    let ids = vec![s.n2, VariantId::new(9999), s.a, s.c];
    let sums = s.f.cat.variant_summaries(&ids).unwrap();
    assert_eq!(
        sums.iter().map(|x| x.variant_id).collect::<Vec<_>>(),
        vec![s.n2, s.a, s.c]
    );
    let a = &sums[1];
    assert_eq!(a.file_name, "A.ARW");
    assert!(a.has_sidecar_jpeg);
    assert!(a.is_master);
    assert_eq!(a.kind, AssetKind::Photo);
    assert_eq!(a.rating.get(), 5);
    assert_eq!(a.flag, Flag::None);
    assert_eq!(a.color_label, None);
    assert_eq!(a.camera.as_deref(), Some("SONY ILCE-7M4"));
    assert_eq!(a.width, Some(7008));
    assert_eq!(a.file_status, FileStatus::Ok);
    assert_eq!(a.file_revision, 1);
    assert_eq!(a.folder_id, s.f.folder);
    assert_eq!(a.process_version, genzo_model::CURRENT_PROCESS_VERSION);
    assert_eq!(
        a.capture.utc_db_string().as_deref(),
        Some("2024-05-01T01:00:00.000Z")
    );
    assert_eq!(a.capture.to_string(), "2024-05-01 10:00:00 +09:00");
    assert!(!sums[0].has_sidecar_jpeg);
    assert!(sums[0].capture.utc.is_none());
    assert!(s.f.cat.variant_summaries(&[]).unwrap().is_empty());
    // 重複した id はそのまま返す。
    assert_eq!(s.f.cat.variant_summaries(&[s.a, s.a]).unwrap().len(), 2);
}

#[test]
fn search_returns_all_ids_for_thousands_of_rows() {
    let mut f = Fixture::new();
    let reqs: Vec<_> = (0..3000)
        .map(|i| {
            let when = if i % 100 == 0 {
                None
            } else {
                Some(format!("2024:05:01 10:{:02}:{:02}", (i / 60) % 60, i % 60))
            };
            photo_req(f.folder, &format!("IMG{i:05}.ARW"), i, when.as_deref())
        })
        .collect();
    f.cat.register_batch(&reqs).unwrap();
    let ids = f.cat.search(&Filter::default(), &Sort::default()).unwrap();
    assert_eq!(ids.len(), 3000);
    // 撮影日時のない 30 件は最後。
    let tail = f.cat.variant_summaries(&ids[2970..]).unwrap();
    assert!(tail.iter().all(|s| s.capture.utc.is_none()));
    let head = f.cat.variant_summaries(&ids[..2970]).unwrap();
    assert!(head.iter().all(|s| s.capture.utc.is_some()));
    // 並び順が撮影日時の昇順・同じ日時は id の順になっている。
    let keys: Vec<_> = head
        .iter()
        .map(|s| (s.capture.utc.unwrap(), s.variant_id))
        .collect();
    let mut sorted = keys.clone();
    sorted.sort();
    assert_eq!(keys, sorted);
}

/// 動画の長さ・fps・コーデックと、寸法（長辺）で絞り込む（VID-03。F40）。
#[test]
fn videos_are_filtered_by_duration_fps_codec_and_size() {
    use crate::{MediaMetadata, RegisterFile};
    let mut f = Fixture::new();
    let folder = f.folder;
    let mut video =
        |name: &str, n: u64, duration: f64, fps: f64, codec: &str, (w, h): (u32, u32)| {
            let mut r = video_req(folder, name, n, Some("2024-05-01T03:00:00Z"));
            if let MediaMetadata::Video(v) = &mut r.metadata {
                v.duration_s = Some(duration);
                v.fps = Some(fps);
                v.codec = Some(codec.to_owned());
                v.width = Some(w);
                v.height = Some(h);
            }
            f.cat.register_file(&r).unwrap().master_variant_id
        };
    // 4K・5 秒・HEVC、フル HD・60 秒・H.264、縦の 4K・8 秒・HEVC（大文字で記録）。
    let short_4k = video("DJI_0001.MP4", 1, 5.0, 59.94, "hevc", (3840, 2160));
    let long_hd = video("DJI_0002.MP4", 2, 60.0, 29.97, "h264", (1920, 1080));
    let portrait = video("DJI_0003.MP4", 3, 8.0, 30.0, "HEVC", (2160, 3840));
    // 写真（7008×4672）と、メタデータを読めなかった動画。
    let photo = f.photo("A.ARW", 4, None).master_variant_id;
    let unknown = f
        .cat
        .register_file(&RegisterFile {
            folder_id: folder,
            name: "DJI_0004.MP4".to_owned(),
            facts: super::facts(5),
            kind: AssetKind::Video,
            metadata: MediaMetadata::None,
            capture: super::capture(None),
            error: Some("読めません".to_owned()),
        })
        .unwrap()
        .master_variant_id;
    let ids = |filter: Filter| {
        let mut v = f
            .cat
            .search(
                &filter,
                &Sort::new(SortKey::ImportOrder, SortDirection::Ascending),
            )
            .unwrap();
        v.sort();
        assert_eq!(f.cat.count(&filter).unwrap(), v.len() as u64);
        v
    };
    let sorted = |mut v: Vec<VariantId>| {
        v.sort();
        v
    };
    assert_eq!(
        ids(Filter {
            codecs: Some(vec!["HEVC".to_owned()]),
            ..Default::default()
        }),
        sorted(vec![short_4k, portrait]),
        "コーデックは大文字・小文字を区別しない"
    );
    assert_eq!(
        ids(Filter {
            codecs: Some(vec!["h264".to_owned(), "prores".to_owned()]),
            ..Default::default()
        }),
        vec![long_hd]
    );
    assert!(
        ids(Filter {
            codecs: Some(Vec::new()),
            ..Default::default()
        })
        .is_empty()
    );
    // 10 秒以下（上限・下限は値を含む）。写真と、長さの分からない動画は除く。
    assert_eq!(
        ids(Filter {
            duration_max_s: Some(10.0),
            ..Default::default()
        }),
        sorted(vec![short_4k, portrait])
    );
    assert_eq!(
        ids(Filter {
            duration_min_s: Some(8.0),
            duration_max_s: Some(60.0),
            ..Default::default()
        }),
        sorted(vec![long_hd, portrait])
    );
    assert_eq!(
        ids(Filter {
            fps_min: Some(50.0),
            ..Default::default()
        }),
        vec![short_4k]
    );
    assert_eq!(
        ids(Filter {
            fps_max: Some(30.0),
            ..Default::default()
        }),
        sorted(vec![long_hd, portrait])
    );
    // 長辺の画素数（縦の動画も 4K として扱う）。寸法は写真にも効く。
    assert_eq!(
        ids(Filter {
            long_edge_min: Some(3840),
            ..Default::default()
        }),
        sorted(vec![short_4k, portrait, photo])
    );
    assert_eq!(
        ids(Filter {
            long_edge_min: Some(3840),
            kind: Some(AssetKind::Video),
            ..Default::default()
        }),
        sorted(vec![short_4k, portrait])
    );
    assert_eq!(
        ids(Filter {
            long_edge_max: Some(1920),
            ..Default::default()
        }),
        vec![long_hd]
    );
    // 条件がなければ、読めなかった動画も含めてすべて。
    assert_eq!(
        ids(Filter::default()),
        sorted(vec![short_4k, long_hd, portrait, photo, unknown])
    );
}

/// 絞り込みの候補（[`crate::Catalog::facets`]）: 値は検索の条件にそのまま渡して一致し、件数は asset の
/// 数（仮想コピーは数えない。マスターだけの検索の件数と同じ）。NULL・空の値は候補にしない。コーデックは
/// 小文字にそろえてまとめる。カメラ・レンズは索引だけを読む（PERF-07）。
#[test]
fn facets_match_filter_values_and_count_assets() {
    use crate::{MediaMetadata, RegisterFile};
    let mut f = Fixture::new();
    let folder = f.folder;
    // A・B: 7M4・24-70mm、C: 7RM5・50mm、D: カメラ・レンズの分からない写真。
    let a = f.photo("A.ARW", 1, None);
    f.photo("B.ARW", 2, None);
    let mut req = photo_req(folder, "C.ARW", 3, None);
    req.metadata = MediaMetadata::Photo(super::photo_meta("ILCE-7RM5", "FE 50mm F1.2 GM"));
    f.cat.register_file(&req).unwrap();
    let mut req = photo_req(folder, "D.JPG", 4, None);
    req.metadata = MediaMetadata::Photo(genzo_model::PhotoMetadata::default());
    f.cat.register_file(&req).unwrap();
    // 動画: hevc・HEVC（大文字で記録）・h264・空・分からないもの・メタデータを読めなかったもの。
    for (name, n, codec) in [
        ("V1.MP4", 5, Some("hevc")),
        ("V2.MP4", 6, Some("HEVC")),
        ("V3.MP4", 7, Some("h264")),
        ("V4.MP4", 8, Some("")),
        ("V5.MP4", 9, None),
    ] {
        let mut r = video_req(folder, name, n, None);
        if let MediaMetadata::Video(v) = &mut r.metadata {
            v.codec = codec.map(str::to_owned);
        }
        f.cat.register_file(&r).unwrap();
    }
    f.cat
        .register_file(&RegisterFile {
            folder_id: folder,
            name: "V6.MP4".to_owned(),
            facts: super::facts(10),
            kind: AssetKind::Video,
            metadata: MediaMetadata::None,
            capture: super::capture(None),
            error: Some("読めません".to_owned()),
        })
        .unwrap();
    // 仮想コピーは件数に数えない。
    f.cat
        .create_virtual_copy(a.master_variant_id, None)
        .unwrap();

    let facets = f.cat.facets().unwrap();
    let pairs = |v: &[(&str, u64)]| -> Vec<(String, u64)> {
        v.iter().map(|(s, n)| ((*s).to_owned(), *n)).collect()
    };
    assert_eq!(
        facets.cameras,
        pairs(&[("SONY ILCE-7M4", 2), ("SONY ILCE-7RM5", 1)])
    );
    assert_eq!(
        facets.lenses,
        pairs(&[("FE 24-70mm F2.8 GM II", 2), ("FE 50mm F1.2 GM", 1)])
    );
    assert_eq!(facets.codecs, pairs(&[("h264", 1), ("hevc", 2)]));
    assert_eq!(f.cat.distinct_cameras().unwrap(), facets.cameras);
    assert_eq!(f.cat.distinct_lenses().unwrap(), facets.lenses);
    assert_eq!(f.cat.distinct_codecs().unwrap(), facets.codecs);

    // 値をそのまま条件にすると一致する。件数はマスターだけの検索の件数（asset の数）と同じで、仮想
    // コピーを含む検索では、その分だけ多い。
    let count = |filter: Filter| f.cat.count(&filter).unwrap();
    for (value, n) in &facets.cameras {
        let filter = |masters_only| Filter {
            cameras: Some(vec![value.clone()]),
            masters_only,
            ..Default::default()
        };
        assert_eq!(count(filter(true)), *n, "{value}");
        let copies = u64::from(value == "SONY ILCE-7M4");
        assert_eq!(count(filter(false)), n + copies, "{value}");
    }
    for (value, n) in &facets.lenses {
        let filter = Filter {
            lenses: Some(vec![value.clone()]),
            masters_only: true,
            ..Default::default()
        };
        assert_eq!(count(filter), *n, "{value}");
    }
    for (value, n) in &facets.codecs {
        let filter = Filter {
            codecs: Some(vec![value.clone()]),
            masters_only: true,
            ..Default::default()
        };
        assert_eq!(count(filter), *n, "{value}");
    }

    // カメラ・レンズは索引だけを読み（表の行を引かない）、並べ替えの一時的な B 木を作らない。
    let [cameras, lenses, codecs] = f.cat.explain_facets().unwrap();
    for (plan, index) in [(&cameras, "asset_camera"), (&lenses, "asset_lens")] {
        let text = plan.join(" / ");
        assert!(text.contains(&format!("COVERING INDEX {index}")), "{text}");
        assert!(!text.contains("TEMP B-TREE"), "{text}");
    }
    assert!(!codecs.is_empty());
}

/// 最新の取り込み（`Filter::last_import`）は、記録した asset だけに一致する。記録の後（取り込みの間を含む）に
/// 取り込み以外の経路（合成の結果・動画からの切り出しなど）で登録したものは含めない。記録した asset が削除
/// されても壊れない。記録がなければ、最後に登録した asset の登録日時から 1 時間前までのものにする。読めない
/// 記録（巨大な範囲など）は、記録がないものとして扱う。
#[test]
fn last_import_matches_only_the_recorded_assets() {
    let mut f = Fixture::new();
    let names = |f: &Fixture| {
        let filter = Filter {
            last_import: true,
            ..Default::default()
        };
        let ids = f.cat.search(&filter, &Sort::default()).unwrap();
        let mut names: Vec<String> = f
            .cat
            .variant_summaries(&ids)
            .unwrap()
            .into_iter()
            .map(|s| s.file_name)
            .collect();
        names.sort();
        names
    };
    // 記録がない: 最後に登録した asset から 1 時間前までに登録したもの。
    let old = f.photo("OLD.ARW", 1, None);
    assert_eq!(names(&f), ["OLD.ARW"]);
    f.photo("A.ARW", 2, None);
    let b = f.photo("B.ARW", 3, None);
    let c = f.photo("C.ARW", 4, None);
    // 取り込みの間に、取り込み以外の経路で登録したもの（記録しない）。
    f.photo("COMPOSITE.ARW", 5, None);
    // 空の記録は何も変えない。
    f.cat.record_last_import(&[]).unwrap();
    assert_eq!(names(&f).len(), 5);
    // 順番・重複は問わない。ペアのファイルを足した古い asset も入れられる。
    f.cat
        .record_last_import(&[c.asset_id, b.asset_id, old.asset_id, b.asset_id])
        .unwrap();
    assert_eq!(
        f.cat.setting("last_import_assets").unwrap().as_deref(),
        Some(
            format!(
                "[[{},{}],[{},{}]]",
                old.asset_id.get(),
                old.asset_id.get(),
                b.asset_id.get(),
                c.asset_id.get()
            )
            .as_str()
        )
    );
    assert_eq!(names(&f), ["B.ARW", "C.ARW", "OLD.ARW"]);
    // 記録の後に、取り込み以外の経路で登録したもの。
    f.photo("FRAME.ARW", 6, None);
    assert_eq!(names(&f), ["B.ARW", "C.ARW", "OLD.ARW"]);
    // 記録した asset を削除しても、残りに一致する。
    f.cat.remove_assets(&[b.asset_id]).unwrap();
    assert_eq!(names(&f), ["C.ARW", "OLD.ARW"]);
    // 前の版の記録（日時の範囲）は読まない。
    f.cat
        .set_setting(
            "last_import_range",
            "2000-01-01T00:00:00.000Z|2000-01-01T00:00:01.000Z",
        )
        .unwrap();
    assert_eq!(names(&f), ["C.ARW", "OLD.ARW"]);
    // 読めない記録（振ったことのない ID までの巨大な範囲・逆順・形の違うもの）は、記録がないものとして扱う
    // （展開しない）。
    for broken in [
        "[[1,9223372036854775807]]",
        "[[3,3],[1,1]]",
        "[[2,1]]",
        "not json",
    ] {
        f.cat.set_setting("last_import_assets", broken).unwrap();
        assert_eq!(names(&f).len(), 5, "{broken}");
    }
}
