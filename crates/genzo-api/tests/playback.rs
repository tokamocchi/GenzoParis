//! v1 のパッケージ「video」の結合テスト: 動画の再生（VID-04）の情報・配信するファイル（カタログに登録された
//! 動画だけ）・再生用のファイルの作成（利用者の ffmpeg で H.264 ＋ AAC の MP4。再利用・取り消し・最後の要求
//! だけ）・キャッシュの上限と回収・元ファイルを変えないこと、JSON のコマンドの形。
//!
//! ffmpeg・ffprobe（と H.264 のエンコーダー）がない環境では、動画の部分を飛ばす（失敗にしない）。

mod common;

use std::path::Path;
use std::process::{Command as Process, Stdio};

use common::{Env, all_items, by_name, hashes, import, make_video, wait_done, wait_ok, write_jpeg};
use genzo_api::{
    ApiError, Command, Core, ErrorKind, JobResult, JobState, MIN_VIDEO_PROXY_CACHE_BYTES, Response,
    SettingsUpdate, VIDEO_PROXY_DIR,
};
use genzo_media::FfmpegTools;

/// 再生用のファイルを作れる環境か（ffmpeg・ffprobe と H.264 のエンコーダー）。
fn proxy_tools() -> Option<FfmpegTools> {
    let t = FfmpegTools::from_env();
    if !t.is_available() {
        eprintln!("ffmpeg / ffprobe がないため、動画の部分を飛ばす");
        return None;
    }
    let names = t.encoders().ok()?;
    if genzo_media::pick_proxy_encoder(&names).is_none() {
        eprintln!("H.264 のエンコーダーがないため、再生用のファイルの部分を飛ばす");
        return None;
    }
    Some(t)
}

/// ffmpeg で長めの動画（変換に時間のかかるもの）を作る。
fn make_long_video(t: &FfmpegTools, path: &Path, seconds: u32) -> bool {
    Process::new(&t.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"])
        .args([
            "-f",
            "lavfi",
            "-i",
            &format!("testsrc=duration={seconds}:size=640x360:rate=30"),
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "mpeg4",
            "-q:v",
            "10",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn proxy_dir(env: &Env) -> std::path::PathBuf {
    env.dir.path().join("data").join(VIDEO_PROXY_DIR)
}

/// 再生用のファイルのフォルダの、公開した再生用のファイルと一時ファイルの数。
fn proxy_files(env: &Env) -> (usize, usize) {
    let mut done = 0;
    let mut temp = 0;
    for e in std::fs::read_dir(proxy_dir(env)).unwrap() {
        let name = e.unwrap().file_name().to_string_lossy().into_owned();
        if name.ends_with(".mp4") {
            done += 1;
        } else if name.ends_with(".tmp") {
            temp += 1;
        }
    }
    (done, temp)
}

/// 再生の情報・配信するファイル・再生用のファイルの作成と再利用・消去。元の動画は変わらない。
#[test]
fn playback_info_stream_and_proxy() {
    let Some(t) = proxy_tools() else { return };
    let env = Env::new();
    if !make_video(&env.photos.join("clip.mp4"), "2024-05-01T03:00:00Z") {
        return;
    }
    write_jpeg(&env.photos.join("photo.jpg"), (64, 48), 1, None);
    let before = hashes(&env.photos);
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let video = by_name(&items, "clip.mp4").variant_id;
    let photo = by_name(&items, "photo.jpg").variant_id;

    // 再生の情報: 元のファイルを読める・MIME の型・再生用のファイルはまだない・作れる。
    let p = core.video_playback(video).unwrap();
    assert!(p.available, "{p:?}");
    assert_eq!(p.content_type, "video/mp4");
    assert_eq!(
        p.size,
        Some(
            std::fs::metadata(env.photos.join("clip.mp4"))
                .unwrap()
                .len()
        )
    );
    assert!(
        p.video
            .as_ref()
            .is_some_and(|v| v.codec.as_deref() == Some("mpeg4")),
        "{p:?}"
    );
    assert_eq!(p.proxy, None);
    assert_eq!(p.proxy_job, None);
    assert_eq!(p.proxy_unavailable, None);
    assert!(p.proxy_encoder.is_some());

    // 配信するファイル: カタログに登録された元のファイル。再生用のファイルはまだない。写真は配信しない。
    let s = core.video_stream(video, false).unwrap();
    assert_eq!(s.path, env.photos.join("clip.mp4"));
    assert_eq!(s.content_type, "video/mp4");
    assert!(!s.proxy);
    assert_eq!(
        core.video_stream(video, true).unwrap_err().kind(),
        ErrorKind::NotFound
    );
    assert_eq!(
        core.video_stream(photo, false).unwrap_err().kind(),
        ErrorKind::NotFound
    );
    assert!(matches!(
        core.video_playback(photo),
        Err(ApiError::InvalidArgument(_))
    ));
    assert!(matches!(
        core.create_video_proxy(photo),
        Err(ApiError::InvalidArgument(_))
    ));

    // 再生用のファイルを作る。
    let job = core.create_video_proxy(video).unwrap();
    let r = match wait_ok(&core, job) {
        JobResult::VideoProxy(r) => r,
        other => panic!("{other:?}"),
    };
    assert_eq!(r.variant_id, video);
    assert!(!r.reused);
    assert!(r.encoder.is_some());
    assert!(r.size > 0);
    let p = core.video_playback(video).unwrap();
    assert_eq!(p.proxy.as_ref().map(|x| x.size), Some(r.size));
    assert_eq!(p.proxy_job, None);
    let s = core.video_stream(video, true).unwrap();
    assert!(s.proxy);
    assert_eq!(s.content_type, "video/mp4");
    assert!(s.path.starts_with(proxy_dir(&env)), "{s:?}");
    let probe = t.probe(&s.path).unwrap();
    assert_eq!(probe.metadata.codec.as_deref(), Some("h264"));
    assert_eq!(proxy_files(&env), (1, 0));

    // もう一度頼むと、作らずに今のものを使う。
    let job = core.create_video_proxy(video).unwrap();
    match wait_ok(&core, job) {
        JobResult::VideoProxy(r) => assert!(r.reused, "{r:?}"),
        other => panic!("{other:?}"),
    }
    let st = core.video_proxy_cache().unwrap();
    assert_eq!((st.count, st.total_bytes), (1, r.size));

    // 上限の設定: 最小値より小さいものは受け付けない。最小値は受け付ける（入っているものは収まる）。
    let err = core
        .update_settings(&SettingsUpdate {
            video_proxy_cache_bytes: Some(MIN_VIDEO_PROXY_CACHE_BYTES - 1),
            ..Default::default()
        })
        .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::InvalidInput);
    let s = core
        .update_settings(&SettingsUpdate {
            video_proxy_cache_bytes: Some(MIN_VIDEO_PROXY_CACHE_BYTES),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(s.video_proxy_cache_bytes, MIN_VIDEO_PROXY_CACHE_BYTES);
    assert_eq!(
        core.video_proxy_cache().unwrap().capacity_bytes,
        MIN_VIDEO_PROXY_CACHE_BYTES
    );

    // 消去（作り直せる）。
    let st = core.clear_video_proxies().unwrap();
    assert_eq!((st.removed, st.count), (1, 0));
    assert_eq!(
        core.video_stream(video, true).unwrap_err().kind(),
        ErrorKind::NotFound
    );
    core.close().unwrap();

    // 上限の設定は次に開いたときも残る。元の動画・写真は変わらない（DATA-01）。
    let core = env.open();
    assert_eq!(
        core.settings().video_proxy_cache_bytes,
        MIN_VIDEO_PROXY_CACHE_BYTES
    );
    core.close().unwrap();
    assert_eq!(hashes(&env.photos), before);
}

/// キャッシュの回収: 今のキーでない再生用のファイル（カタログにないファイル・古い内容のもの）を消し、今のものは残す。
/// 見つからない動画は「読めない」と返す。
#[test]
fn garbage_collection_and_missing_video() {
    if proxy_tools().is_none() {
        return;
    }
    let env = Env::new();
    if !make_video(&env.photos.join("a.mov"), "2024-05-01T03:00:00Z") {
        return;
    }
    let core = env.open();
    import(&core, &env.photos);
    let video = by_name(&all_items(&core), "a.mov").variant_id;
    assert_eq!(
        core.video_playback(video).unwrap().content_type,
        "video/quicktime"
    );
    wait_ok(&core, core.create_video_proxy(video).unwrap());
    let keep = core.video_stream(video, true).unwrap().path;
    // カタログにないファイルのもの・同じファイルの古い内容のもの（キーが違う）を置く。
    let name = keep.file_name().unwrap().to_string_lossy().into_owned();
    let (id, _) = name.split_once('-').unwrap();
    let orphan = proxy_dir(&env).join(format!("999999-{}.mp4", "ab".repeat(32)));
    let stale = proxy_dir(&env).join(format!("{id}-{}.mp4", "cd".repeat(32)));
    std::fs::copy(&keep, &orphan).unwrap();
    std::fs::copy(&keep, &stale).unwrap();
    let job = core.collect_cache_garbage().unwrap();
    match wait_ok(&core, job) {
        JobResult::CollectGarbage {
            video_proxies_removed,
            ..
        } => assert_eq!(video_proxies_removed, 2),
        other => panic!("{other:?}"),
    }
    assert!(keep.exists() && !orphan.exists() && !stale.exists());

    // 元の動画がなくなると、読めないと返し、配信もしない。
    std::fs::remove_file(env.photos.join("a.mov")).unwrap();
    let p = core.video_playback(video).unwrap();
    assert!(!p.available);
    assert!(p.unavailable_reason.is_some());
    assert_eq!(
        core.video_stream(video, false).unwrap_err().kind(),
        ErrorKind::NotFound
    );
    core.close().unwrap();
}

/// 取り消すと ffmpeg を止めて一時ファイルを残さない。別の動画を頼むと、作っている途中のものを取り消す（最後の
/// 要求だけ）。同じ動画を作っている途中に頼むと、同じジョブを返す。
#[test]
fn proxy_cancel_and_latest_request_wins() {
    let Some(t) = proxy_tools() else { return };
    let env = Env::new();
    // 長さを変えて、内容の違う動画にする（同じ内容は重複として取り込まれない。IMP-04）。
    for (name, seconds) in [("long1.mp4", 120), ("long2.mp4", 121)] {
        if !make_long_video(&t, &env.photos.join(name), seconds) {
            eprintln!("テスト用の動画を作れないため、飛ばす");
            return;
        }
    }
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let a = by_name(&items, "long1.mp4").variant_id;
    let b = by_name(&items, "long2.mp4").variant_id;

    let job_a = core.create_video_proxy(a).unwrap();
    assert_eq!(core.create_video_proxy(a).unwrap(), job_a);
    assert_eq!(core.video_playback(a).unwrap().proxy_job, Some(job_a));
    let job_b = core.create_video_proxy(b).unwrap();
    assert_ne!(job_a, job_b);
    assert_eq!(wait_done(&core, job_a).state, JobState::Cancelled);
    assert_eq!(core.video_playback(a).unwrap().proxy_job, None);
    core.cancel_job(job_b).unwrap();
    assert_eq!(wait_done(&core, job_b).state, JobState::Cancelled);
    assert_eq!(proxy_files(&env), (0, 0));
    core.close().unwrap();
}

/// JSON のコマンドの形（UI の core_execute）。
#[test]
fn json_commands() {
    let c: Command = serde_json::from_value(serde_json::json!({
        "type": "video_playback",
        "variant_id": 3
    }))
    .unwrap();
    assert_eq!(
        c,
        Command::VideoPlayback {
            variant_id: genzo_api::VariantId::new(3)
        }
    );
    for t in ["video_proxy_cache", "clear_video_proxies"] {
        let c: Command = serde_json::from_value(serde_json::json!({ "type": t })).unwrap();
        assert!(matches!(
            c,
            Command::VideoProxyCache | Command::ClearVideoProxies
        ));
    }
    let env = Env::new();
    let core: Core = env.open();
    match core.execute(Command::VideoProxyCache).unwrap() {
        Response::VideoProxyCache(st) => {
            assert_eq!(st.count, 0);
            let v = serde_json::to_value(Response::VideoProxyCache(st)).unwrap();
            assert_eq!(v["type"], "video_proxy_cache");
            assert!(v["dir"].as_str().unwrap().ends_with(VIDEO_PROXY_DIR));
        }
        other => panic!("{other:?}"),
    }
    core.close().unwrap();
}

/// 作り置きが全部できるまで待つ（最大 60 秒）。
fn wait_scrub(core: &Core, video: genzo_api::VariantId) -> genzo_api::VideoScrubStatus {
    let started = std::time::Instant::now();
    loop {
        let st = core.video_scrub_status(video).unwrap();
        if !st.generating || started.elapsed() > std::time::Duration::from_secs(60) {
            return st;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// ライブラリのスクラブ表示の作り置き（VID-05。`scrub_cache`）と、動画からの静止画の切り出し（VID-07）。ffmpeg が
/// なければ、使えない理由を返すことだけを確かめる。
#[test]
fn scrub_frames_and_still_extraction() {
    let env = Env::new();
    write_jpeg(&env.photos.join("photo.jpg"), (32, 24), 1, None);
    let has_video = make_video(&env.photos.join("clip.mp4"), "2024-05-01T03:00:00Z");
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let photo = by_name(&items, "photo.jpg").variant_id;
    // 写真・範囲の外の番号・負の時刻は断る（ffmpeg の有無によらない）。
    assert!(matches!(
        core.video_scrub_frame(photo, 0),
        Err(ApiError::InvalidArgument(_))
    ));
    assert!(matches!(
        core.video_scrub_status(photo),
        Err(ApiError::InvalidArgument(_))
    ));
    assert!(matches!(
        core.extract_video_frame(photo, 0.0),
        Err(ApiError::InvalidArgument(_))
    ));
    if !has_video {
        core.close().unwrap();
        return;
    }
    let video = by_name(&items, "clip.mp4").variant_id;
    // グリッドの一覧の項目に、動画の長さが入る（動画の印に出す）。写真には入らない。
    assert!(
        by_name(&items, "clip.mp4")
            .duration_s
            .is_some_and(|d| d > 0.0)
    );
    assert_eq!(by_name(&items, "photo.jpg").duration_s, None);
    assert!(matches!(
        core.video_scrub_frame(video, genzo_api::SCRUB_SLOTS),
        Err(ApiError::InvalidArgument(_))
    ));
    assert!(matches!(
        core.extract_video_frame(video, -1.0),
        Err(ApiError::InvalidArgument(_))
    ));
    let before = hashes(&env.photos);

    // スクラブ表示: 作る前は見つからない。状況を頼むと作り始め、全部できたら番号ごとの JPEG を返す。
    assert!(matches!(
        core.video_scrub_frame(video, 0),
        Err(ApiError::NotFound(_))
    ));
    let first = core.video_scrub_status(video).unwrap();
    assert_eq!(first.slots, genzo_api::SCRUB_SLOTS);
    assert!(first.generating && first.unavailable.is_none(), "{first:?}");
    let done = wait_scrub(&core, video);
    assert!(done.unavailable.is_none(), "{done:?}");
    assert_eq!(done.ready, (0..genzo_api::SCRUB_SLOTS).collect::<Vec<_>>());
    assert_eq!(done.key, first.key);
    for slot in [0, 29, genzo_api::SCRUB_SLOTS - 1] {
        let (jpeg, key) = core.video_scrub_frame(video, slot).unwrap();
        assert_eq!(&jpeg[..2], [0xFF, 0xD8]);
        assert_eq!(key, done.key);
    }
    let scrub_dir = env.dir.path().join("data").join(genzo_api::SCRUB_CACHE_DIR);
    assert_eq!(std::fs::read_dir(&scrub_dir).unwrap().count(), 1);
    // キャッシュの回収は、今の内容のものを消さない。
    wait_ok(&core, core.collect_cache_garbage().unwrap());
    assert!(core.video_scrub_frame(video, 0).is_ok());
    assert_eq!(hashes(&env.photos), before, "元のフォルダは変えない");

    // 静止画の切り出し: 動画と同じフォルダに書いて、登録する。撮影日時は動画の撮影日時 ＋ 時刻。
    let JobResult::VideoFrame(r) = wait_ok(&core, core.extract_video_frame(video, 0.5).unwrap())
    else {
        panic!()
    };
    assert_eq!(r.position_ms, 500);
    assert_eq!(r.path, env.photos.join("clip-frame-000000500.jpg"));
    assert_eq!((r.width, r.height), (96, 64));
    let still = r.registered.expect("登録した");
    assert!(r.registration_error.is_none(), "{r:?}");
    let d = core.variant_details(still).unwrap();
    assert_eq!(d.summary.file_name, "clip-frame-000000500.jpg");
    assert_eq!(d.summary.kind, genzo_api::AssetKind::Photo);
    let video_time = core
        .variant_details(video)
        .unwrap()
        .summary
        .capture
        .utc
        .unwrap();
    let still_time = d.summary.capture.utc.unwrap();
    assert_eq!((still_time - video_time).num_milliseconds(), 500);
    // もう一度切り出すと、上書きせずに連番を付ける。元の動画は変わらない。
    let JobResult::VideoFrame(again) =
        wait_ok(&core, core.extract_video_frame(video, 0.5).unwrap())
    else {
        panic!()
    };
    assert_ne!(again.path, r.path);
    let after = hashes(&env.photos);
    assert_eq!(
        after.get(&env.photos.join("clip.mp4")),
        before.get(&env.photos.join("clip.mp4"))
    );
    core.close().unwrap();
}

/// 取り込む前の選択の、取り込み元の動画のスクラブ表示（VID-05）。何も登録せず、元のフォルダも変えない。ffmpeg が
/// なければ、使えない理由を返すことだけを確かめる。
#[test]
fn scrub_frames_of_import_sources() {
    let env = Env::new();
    write_jpeg(&env.photos.join("photo.jpg"), (32, 24), 1, None);
    let has_video = make_video(&env.photos.join("clip.mp4"), "2024-05-01T03:00:00Z");
    let core = env.open();
    let scan = core
        .scan_import_sources(std::slice::from_ref(&env.photos), true)
        .unwrap();
    let at = |n: &str| scan.files.iter().find(|f| f.name == n).map(|f| f.index);
    // 写真・範囲の外のフレームの番号は断り、古い走査・範囲の外の番号は見つからない（ffmpeg の有無によらない）。
    assert!(matches!(
        core.import_source_scrub_frame(scan.scan_id, at("photo.jpg").unwrap(), 0),
        Err(ApiError::InvalidArgument(_))
    ));
    assert!(matches!(
        core.import_source_scrub_frame(scan.scan_id, 999, 0),
        Err(ApiError::NotFound(_))
    ));
    assert!(matches!(
        core.import_source_scrub_frame(scan.scan_id + 1, 0, 0),
        Err(ApiError::NotFound(_))
    ));
    if !has_video {
        core.close().unwrap();
        return;
    }
    let video = at("clip.mp4").unwrap();
    assert!(matches!(
        core.import_source_scrub_frame(scan.scan_id, video, genzo_api::SCRUB_FRAMES),
        Err(ApiError::InvalidArgument(_))
    ));
    let before = hashes(&env.photos);
    let first = core
        .import_source_scrub_frame(scan.scan_id, video, 0)
        .unwrap();
    assert_eq!(&first[..2], [0xFF, 0xD8]);
    let last = core
        .import_source_scrub_frame(scan.scan_id, video, genzo_api::SCRUB_FRAMES - 1)
        .unwrap();
    assert_eq!(&last[..2], [0xFF, 0xD8]);
    // 2 回目はメモリから（同じバイト列）。
    assert!(std::sync::Arc::ptr_eq(
        &first,
        &core
            .import_source_scrub_frame(scan.scan_id, video, 0)
            .unwrap()
    ));
    assert_eq!(hashes(&env.photos), before, "元のフォルダは変えない");
    assert!(all_items(&core).is_empty(), "何も登録しない");
    core.close().unwrap();
}

/// ライブラリのスクラブ表示の作り置きは、開き直しても使える（ディスクから読む）。キャッシュの回収で、今の
/// キーでないもの（カタログにないファイルのもの）を消す。ffmpeg がなければ、作れない理由を返す。
#[test]
fn scrub_strips_survive_reopening_and_are_collected() {
    let env = Env::new();
    let has_video = make_video(&env.photos.join("clip.mp4"), "2024-05-01T03:00:00Z");
    if !has_video {
        return;
    }
    let core = env.open();
    import(&core, &env.photos);
    let video = by_name(&all_items(&core), "clip.mp4").variant_id;
    let done = wait_scrub(&core, video);
    assert_eq!(
        done.ready.len(),
        genzo_api::SCRUB_SLOTS as usize,
        "{done:?}"
    );
    core.close().unwrap();

    let core = env.open();
    let again = core.video_scrub_status(video).unwrap();
    assert_eq!(again.ready.len(), genzo_api::SCRUB_SLOTS as usize);
    assert!(!again.generating);
    assert_eq!(again.key, done.key);
    // 形の合うほかのフォルダ（カタログにないファイルのもの）は消し、形の違うものは残す。
    let root = env.dir.path().join("data").join(genzo_api::SCRUB_CACHE_DIR);
    let stale = root.join(format!("999999-{}", "0".repeat(32)));
    std::fs::create_dir_all(&stale).unwrap();
    std::fs::write(stale.join("00.jpg"), b"x").unwrap();
    std::fs::write(root.join("note.txt"), b"keep").unwrap();
    let JobResult::CollectGarbage {
        video_scrubs_removed,
        ..
    } = wait_ok(&core, core.collect_cache_garbage().unwrap())
    else {
        panic!()
    };
    assert_eq!(video_scrubs_removed, 1);
    assert!(!stale.exists());
    assert!(root.join("note.txt").exists());
    assert!(core.video_scrub_frame(video, 0).is_ok());

    // 外で動画を置き換えたら、状況を頼んだときにディスクと照合して、古い内容の作り置きを使わない（キーが変わる）。
    assert!(make_video(
        &env.photos.join("clip.mp4"),
        "2025-01-02T03:04:05Z"
    ));
    let replaced = core.video_scrub_status(video).unwrap();
    assert_ne!(replaced.key, done.key);
    assert!(replaced.generating, "{replaced:?}");
    let rebuilt = wait_scrub(&core, video);
    assert_eq!(rebuilt.key, replaced.key);
    assert_eq!(rebuilt.ready.len(), genzo_api::SCRUB_SLOTS as usize);
    core.close().unwrap();
}
