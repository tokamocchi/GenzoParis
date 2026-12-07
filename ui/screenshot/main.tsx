// README のスクリーンショット（docs/images）を撮るための画面（Tauri なし）。
//
// Bridge をモックに差し替え、架空のカタログ（合成の画像 30 枚）で画面を描く。撮影は scripts/screenshots/shoot.cjs。
// アプリのビルド（ui/index.html）には入らない。型の検査（tsconfig の include）の対象外。
//
// - 写真の画像は genzo:// の URI（Windows の形 http://genzo.localhost/...）で読み、shoot.cjs が合成の画像で応える。
// - 現像のプレビュー（develop_frame）は、その画像を canvas で RGBA にして返す（現像の処理はしない）。
// - URL の ?sections=develop.curve=1,... で、右のパネルの節の開閉（components/Section.tsx の保存の値）を決める。
// - URL の ?import=1 で、取り込みの選別画面（IMP-10）を、架空の SD カード（530 件）で開く。取り込み元の画像
//   （import-thumb・import-preview）は shoot.cjs が合成の画像で応える。応えるものがないとき（Vite の開発サーバーを
//   ブラウザで直接開いたとき）は、色の付いた仮の画像に差し替える。

import { createRoot } from "react-dom/client";

import { installBridge } from "../src/api/bridge";
import {
  MOCK_COLLECTIONS,
  MOCK_CORE_SETTINGS,
  MOCK_IMPORT_PREFERENCES,
  MOCK_IPTC,
  MOCK_KEYWORDS,
  MOCK_NAME_PREVIEW,
  mockAppStatus,
  mockDevelopPresets,
  mockDevelopSettings,
  mockDevelopState,
  mockExportPresets,
  mockProfileEntries,
  mockSnapshots,
  mockSummary,
  mockVideoScrubStatus,
} from "../src/api/mock";
import { previewUrl } from "../src/api/uri";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const W = window as Any;
W.__unknown = [] as string[];

const sections = new URLSearchParams(location.search).get("sections");
if (sections) {
  for (const kv of sections.split(",")) {
    const [k, v] = kv.split("=");
    localStorage.setItem(`genzo.section.${k}`, v);
  }
}

// --- 架空のカタログ ---------------------------------------------------------

const N = 30;
const VIDEOS = new URLSearchParams(location.search).get("videos") !== null;
// `?pairs` を付けると、3 件に 1 件を RAW と同時記録の JPEG の組にする（削除の「RAW だけ・JPEG だけ」の確認用）。
const PAIRS = new URLSearchParams(location.search).get("pairs") !== null;
const TITLES = ["夕景", "山と湖", "夜景", "森", "砂丘", "オーロラ", "花畑", "霧", "桜", "海岸"];
const CAMERAS = ["SONY ILCE-7M4", "SONY ILCE-7CM2", "SONY ILCE-7RM5"];
const LENSES = ["FE 24-70mm F2.8 GM II", "FE 70-200mm F2.8 GM OSS II", "FE 20mm F1.8 G"];
const RATINGS = [5, 3, 4, 0, 2, 4, 5, 1, 3, 0];
const FLAGS = [1, 0, 1, 0, -1, 0, 1, 0, 0, 0];
const LABELS = [null, null, "red", null, "green", null, "yellow", null, "blue", null];
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

const items = Array.from({ length: N }, (_, i) => {
  const id = i + 1;
  const utc = new Date(Date.UTC(2026, 4, 3 + Math.floor(i / 6), 1 + (i % 6), (i * 7) % 60, 0));
  const local = new Date(utc.getTime() + 9 * 3600_000);
  const raw = `${local.getUTCFullYear()}:${pad(local.getUTCMonth() + 1)}:${pad(local.getUTCDate())} ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:00`;
  return mockSummary({
    variant_id: id,
    asset_id: id,
    file_id: id,
    file_name: `DSC${pad(4100 + id * 3, 5)}.ARW`,
    rating: RATINGS[i % 10] as Any,
    flag: FLAGS[i % 10] as Any,
    color_label: LABELS[i % 10] as Any,
    camera: CAMERAS[i % 3],
    lens: LENSES[i % 3],
    width: 7008,
    height: 4672,
    capture: { raw, offset: "+09:00", tz_source: "exif", tz_assumed: "+09:00", correction_s: 0, utc: utc.toISOString() } as Any,
    thumb_rev: "r1",
    has_sidecar_jpeg: PAIRS && i % 3 === 0,
    // `?videos` を付けると、2 件目を横長の動画、5 件目を縦長の動画にする（グリッドの動画の印・スクラブ表示の確認用。
    // README の画像には使わない）。
    ...(VIDEOS && i === 1
      ? { kind: "video" as const, file_name: "C0012.MP4", width: 3840, height: 2160, duration_s: 754 }
      : {}),
    ...(VIDEOS && i === 4
      ? { kind: "video" as const, file_name: "IMG_0931.MOV", width: 1920, height: 1080, orientation: 6 as const, duration_s: 48 }
      : {}),
  });
});

const catalog = {
  catalog_path: "/Users/me/Pictures/GenzoParis/catalog.db",
  data_dir: "/Users/me/Pictures/GenzoParis",
  startup: { previous_shutdown: "clean", migrated_from: null, recovered_file_ops: 0, backup: null },
  warnings: [],
  stats: { schema_version: 12, assets: N, variants: N, files: N, history_entries: 120, stacks: 0 },
  capabilities: { raw_decoder: "LibRaw 0.21", worker_version: "0.2.0", gpu: "Apple M1 (Metal)" },
  worker_error: null,
  display: { assumed_srgb: false, reason: null, description: "Display P3" },
  tools: { ffmpeg: null, ffprobe: null },
  core_settings: MOCK_CORE_SETTINGS,
};
const status: Any = mockAppStatus();
status.platform = "macos";
status.version = "0.2.0";
status.catalog = catalog;
status.settings.last_catalog = catalog.catalog_path;

const FOLDER_ROOT = "/Users/me/Pictures";
const folders = [
  { folder_id: 1, volume_id: 1, parent_id: null, rel_path: "Users/me/Pictures", path: FOLDER_ROOT, online: true },
  { folder_id: 2, volume_id: 1, parent_id: 1, rel_path: "Users/me/Pictures/2026", path: `${FOLDER_ROOT}/2026`, online: true },
  { folder_id: 3, volume_id: 1, parent_id: 2, rel_path: "Users/me/Pictures/2026/05-北海道", path: `${FOLDER_ROOT}/2026/05-北海道`, online: true },
  { folder_id: 4, volume_id: 1, parent_id: 2, rel_path: "Users/me/Pictures/2026/04-京都", path: `${FOLDER_ROOT}/2026/04-京都`, online: true },
  { folder_id: 5, volume_id: 1, parent_id: 2, rel_path: "Users/me/Pictures/2026/03-沖縄", path: `${FOLDER_ROOT}/2026/03-沖縄`, online: true },
];

// 現像の設定の見本（基本補正・トーンカーブ・カラーグレーディングに値を入れる）。
const developSettings = mockDevelopSettings({
  white_balance: { custom: { temperature_k: 5600, tint: 6 } } as Any,
  exposure_ev: 0.35,
  contrast: 12,
  tone: { highlights: -48, shadows: 36, whites: 8, blacks: -14 },
  presence: { texture: 10, clarity: 18, dehaze: 6 },
});
developSettings.color.vibrance = 22;
developSettings.color.saturation = 4;
developSettings.color.grading.shadows = { hue: 215, saturation: 22, luminance: -4 };
developSettings.color.grading.midtones = { hue: 190, saturation: 6, luminance: 0 };
developSettings.color.grading.highlights = { hue: 38, saturation: 18, luminance: 3 };
developSettings.tone_curve.luma = [
  { x: 0, y: 0 },
  { x: 0.25, y: 0.2 },
  { x: 0.75, y: 0.82 },
  { x: 1, y: 1 },
];

const HISTORY = ["読み込み", "露光量", "ハイライト", "シャドウ", "自然な彩度", "トーンカーブ"];

let developing = 1;

function histogram() {
  const bell = (mid: number) =>
    Array.from({ length: 256 }, (_, i) =>
      Math.round(4000 * Math.exp(-((i - mid) ** 2) / 2600) + 1500 * Math.exp(-((i - 200) ** 2) / 900)),
    );
  const none = { red: 0, green: 0, blue: 0, any: 0 };
  return { red: bell(110), green: bell(125), blue: bell(140), luma: bell(122), pixel_count: 1_500_000, clipped_high: none, clipped_low: none };
}

/** 現像のプレビュー（frames.ts の形: ヘッダーの JSON の長さ・JSON・RGBA）。 */
async function developFrame(id: number): Promise<ArrayBuffer> {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = previewUrl(id, "r1");
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(img, 0, 0);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const header = {
    variant_id: id,
    generation: 1,
    quality: "final",
    width: canvas.width,
    height: canvas.height,
    backend: "gpu",
    histogram: histogram(),
    display_assumed_srgb: false,
    warnings: [],
    uncropped: false,
    output_width: 7008,
    output_height: 4672,
    g_bounds: [0, 0, 1, 1],
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + json.length + pixels.length);
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  out.set(pixels, 4 + json.length);
  return out.buffer;
}

function details(id: number) {
  const summary = items[id - 1];
  return {
    summary,
    camera_serial: "5001234",
    iso: [100, 200, 400, 3200][id % 4],
    aperture: [2.8, 5.6, 8, 4][id % 4],
    shutter_s: [1 / 250, 1 / 1000, 1 / 60, 2][id % 4],
    focal_mm: [24, 70, 35, 200][id % 4],
    gps: { lat: 43.06 + id * 0.01, lon: 141.35 + id * 0.01 },
    gps_source: "camera",
    camera_gps: null,
    caption: null,
    metadata: { ...MOCK_IPTC, title: TITLES[(id - 1) % 10], city: "札幌市", caption: null },
    video: null,
    files: [
      {
        file_id: id,
        role: "primary",
        path: `${FOLDER_ROOT}/2026/05-北海道/${summary.file_name}`,
        file_name: summary.file_name,
        size: 48_000_000,
        status: "ok",
        format: "ARW",
      },
    ],
    variants: [{ variant_id: id, is_master: true, variant_name: null }],
    stack: null,
  };
}

// --- 取り込みの選別画面（IMP-10）の見本: 架空の SD カード（数は架空） ---------------------------------
//
// 530 件（写真 518・動画 12）。DCIM/100MSDCF に ARW 498、DCIM/101MSDCF に RAW と JPEG の組 10（20 件）、
// PRIVATE/M4ROOT/CLIP に動画 12。撮影日は 11-21 が 120、11-22 が 262（動画 12 を含む）、11-23 が 148。
// 11-22 の先頭の 84 件は、取り込み済みの見込み。

const IMPORT_OPEN = new URLSearchParams(location.search).get("import") !== null;
const IMPORT_ROOT = "E:\\";

interface ImportMockFile {
  file: Any;
  detail: Any;
  day: number;
}

const IMPORT_MOCK: ImportMockFile[] = (() => {
  const out: ImportMockFile[] = [];
  let photo = 0;
  const add = (rel_path: string, kind: "photo" | "video", size: number, shot: number, pair: number | null) => {
    const index = out.length;
    // 写真の通し番号（組は同じ番号）から、撮影日と時刻を決める。
    const day = kind === "video" ? 22 : shot < 120 ? 21 : shot < 370 ? 22 : 23;
    const minute = kind === "video" ? 14 * 60 + index : 8 * 60 + ((shot * 3) % 540);
    const when = `2026-11-${day}T${pad(Math.floor(minute / 60) % 24)}:${pad(minute % 60)}:${pad((shot * 7) % 60)}`;
    out.push({
      day,
      file: {
        index,
        rel_path,
        name: rel_path.split("/").pop(),
        kind,
        size,
        modified: new Date(`${when}+09:00`).toISOString(),
        source: 0,
        pair,
      },
      detail: {
        index,
        when,
        by_file_time: false,
        camera: "ILCE-7M4",
        lens: kind === "video" ? null : LENSES[shot % 3],
        iso: kind === "video" ? null : [100, 200, 400, 800, 1600][shot % 5],
        aperture: kind === "video" ? null : [2.8, 4, 5.6, 8][shot % 4],
        shutter_s: kind === "video" ? null : [1 / 2000, 1 / 500, 1 / 250, 1 / 60][shot % 4],
        focal_mm: kind === "video" ? null : [24, 35, 50, 70, 135][shot % 5],
        width: kind === "video" ? 3840 : 7008,
        height: kind === "video" ? 2160 : 4672,
        duration_s: kind === "video" ? 12 + index % 40 : null,
        imported: kind === "photo" && shot >= 120 && shot < 204,
        error: null,
      },
    });
  };
  for (let i = 0; i < 498; i++) add(`DCIM/100MSDCF/DSC0${4000 + i}.ARW`, "photo", 35_000_000 + (i % 7) * 400_000, photo++, null);
  for (let i = 0; i < 10; i++) {
    const at = out.length;
    add(`DCIM/101MSDCF/DSC0${4498 + i}.ARW`, "photo", 35_600_000, photo, at + 1);
    add(`DCIM/101MSDCF/DSC0${4498 + i}.JPG`, "photo", 9_200_000, photo, at);
    // 日付の数を上の内訳に合わせるため、組も 2 件として通し番号を進める。
    photo += 2;
  }
  for (let i = 0; i < 12; i++) add(`PRIVATE/M4ROOT/CLIP/C${pad(i + 1, 4)}.MP4`, "video", 180_000_000 + i * 9_000_000, 0, null);
  return out;
})();

/** コピー先のフォルダの見込み（genzo-api の FolderRule::folder_for と同じ形）。 */
function importFolderOf(m: ImportMockFile, rule: string): string {
  const d = pad(m.day);
  switch (rule) {
    case "year_month_day":
      return `2026/11/${d}`;
    case "year_month":
      return "2026/2026-11";
    case "date":
      return `2026-11-${d}`;
    case "date_compact":
      return `202611${d}`;
    case "single":
      return "";
    case "source":
      return m.file.rel_path.split("/").slice(0, -1).join("/");
    default:
      return `2026/2026-11-${d}`;
  }
}

/** 撮影情報を読んだ（頼まれた）番号。 */
const importDetailed = new Set<number>();

/** 少し待ってから応える（撮影情報を裏で読む様子を見せる）。 */
const later = (value: Any, ms: number) => new Promise((r) => setTimeout(() => r(value), ms));

/** 取り込みの選別画面のコマンドの応答（当てはまらなければ undefined）。 */
function importCore(c: Any): Any {
  switch (c.type) {
    case "scan_import_sources":
      return {
        type: "import_source",
        scan_id: 1,
        root: IMPORT_ROOT,
        roots: [IMPORT_ROOT],
        files: IMPORT_MOCK.slice(0, 200).map((m) => m.file),
        listed: IMPORT_MOCK.length,
        total: IMPORT_MOCK.length,
        truncated: false,
        unreadable: 0,
        skipped_links: 0,
      };
    case "import_source_files":
      return { type: "import_source_files", files: IMPORT_MOCK.slice(c.offset, c.offset + c.limit).map((m) => m.file) };
    case "import_source_details":
      for (let i = c.offset; i < Math.min(IMPORT_MOCK.length, c.offset + c.limit); i++) importDetailed.add(i);
      return later(
        { type: "import_source_details", details: IMPORT_MOCK.slice(c.offset, c.offset + c.limit).map((m) => m.detail) },
        IMPORT_OPEN ? 120 : 0,
      );
    case "import_source_features":
      return { type: "import_source_features", read: 0, unread: 0 };
    case "import_source_groups":
      // 架空の連写: 先頭の 5 枚（3 枚目がいちばんシャープ、5 枚目が甘い）、その先の 3 枚、RAW と JPEG の組の 2 組。
      return {
        type: "import_source_groups",
        groups: [
          { indexes: [0, 1, 2, 3, 4], sharpest: 2, soft: [4] },
          { indexes: [10, 11, 12], sharpest: 10, soft: [] },
          { indexes: [498, 499, 500, 501], sharpest: 500, soft: [498] },
        ],
        analyzed: IMPORT_MOCK.length - 22,
        pending: 0,
        skipped: 0,
      };
    case "import_destination_plan":
      return {
        type: "import_destination_plan",
        // 撮影情報をまだ読んでいないものは、仮の見込み（更新日時から。見本では同じ日付）。
        entries: IMPORT_MOCK.slice(c.offset, c.offset + c.limit).map((m) => ({
          index: m.file.index,
          folder: importFolderOf(m, c.copy.folder_rule ?? "year_date"),
          folder_alone: null,
          estimated: !importDetailed.has(m.file.index),
        })),
      };
    case "import_destination_name": {
      const m = IMPORT_MOCK[c.index];
      const ext = m.file.name.split(".").pop();
      const stem = m.file.name.replace(/\.[^.]+$/, "");
      const rule = c.copy.rename;
      const name = rule
        ? rule.template
            .replace("{date}", `202611${pad(m.day)}`)
            .replace("{time}", m.detail.when.slice(11).replace(/:/g, ""))
            .replace("{seq}", pad(c.sequence, rule.sequence_digits))
            .replace("{text}", rule.custom_text)
            .replace("{camera}", m.detail.camera)
            .replace("{name}", stem)
        : stem;
      return { type: "import_destination_name", folder: importFolderOf(m, c.copy.folder_rule ?? "year_date"), name: `${name}.${ext}` };
    }
    case "import_destination_status":
      return {
        type: "import_destination_status",
        free_bytes: 412_000_000_000,
        // 年のフォルダ（2026）とコピー先そのものはあり、日付のフォルダは新しく作る。
        existing: c.folders.map((f: string) => f === "" || f === "2026"),
      };
    case "import_name_preview":
      return { type: "name_preview", ...MOCK_NAME_PREVIEW };
  }
  return undefined;
}

/** コア（core_execute）の応答。 */
function core(c: Any): Any {
  const imported = importCore(c);
  if (imported !== undefined) return imported;
  switch (c.type) {
    case "video_scrub_status":
      return { type: "video_scrub_status", ...mockVideoScrubStatus(c.variant_id) };
    case "search":
      return { type: "search", generation: 1, count: N };
    case "range":
      return { type: "range", generation: 1, start: c.start, items: items.slice(c.start, c.start + c.len) };
    case "index_of":
      return { type: "index_of", generation: 1, index: c.variant_id - 1 };
    case "shown_variants":
      return { type: "shown_variants", generation: 1, variant_ids: c.variant_ids };
    // 選別の印（取り消し・評価の上げ下げ）。書いた値は見本の一覧に写す（画面の読み直しはしない）。
    case "variant_marks":
      return {
        type: "variant_marks",
        marks: c.variant_ids
          .map((id: number) => items[id - 1])
          .filter(Boolean)
          .map((v: Any) => ({ variant_id: v.variant_id, rating: v.rating, flag: v.flag, color_label: v.color_label })),
      };
    case "set_rating":
    case "set_flag":
    case "set_color_label":
      for (const id of c.variant_ids) {
        const v = items[id - 1] as Any;
        if (!v) continue;
        if (c.type === "set_rating") v.rating = c.rating;
        else if (c.type === "set_flag") v.flag = c.flag;
        else v.color_label = c.label;
      }
      return { type: "updated", count: c.variant_ids.length };
    case "count":
      return { type: "count", count: N };
    // 2026-11-27 に足した機能の見本（数は架空）。
    case "shooting_stats": {
      const part = (labels: string[], unknown = 0) => ({
        items: labels.map((label, i) => ({ label, count: Math.max(1, Math.round(N / (i + 2))) })),
        unknown,
      });
      return {
        type: "shooting_stats",
        photos: N - 2,
        videos: 2,
        cameras: part(CAMERAS),
        lenses: part(LENSES, 2),
        focal_lengths: part(["16–23 mm", "24–34 mm", "35–49 mm", "50–84 mm", "85–134 mm"]),
        isos: part(["ISO 100 以下", "ISO 101–200", "ISO 201–400", "ISO 801–1600", "ISO 3201–6400"]),
        apertures: part(["f/1.8", "f/2.8", "f/4.0", "f/5.6", "f/8.0"]),
        years: part(["2024", "2025", "2026"]),
      };
    }
    case "reset_develop_settings":
      return { type: "updated", count: new Set(c.variant_ids as number[]).size };
    case "culling_assist":
    case "auto_tone_variants":
      return { type: "job_started", job_id: 901 };
    case "job":
    case "wait_job":
      return {
        type: "job",
        job_id: c.job_id,
        kind: "culling_assist",
        state: "succeeded",
        done: 6,
        total: 6,
        error: null,
        result: {
          type: "culling_assist",
          options: { max_gap_seconds: 10, max_distance: 10, soft_ratio: 0.7 },
          analyzed: N,
          groups: [
            { variant_ids: [1, 2, 3], sharpest: 1, soft: [2] },
            { variant_ids: [7, 8], sharpest: 8, soft: [] },
          ],
          grouped: 5,
          soft: 1,
          skipped_videos: 2,
          without_time: 0,
          without_thumbnail: 0,
          missing: 0,
          cancelled: false,
        },
      };
    case "capture_devices":
      return {
        type: "capture_devices",
        devices: CAMERAS.map((camera, i) => ({
          camera,
          serial: null,
          kind: "photo",
          assets: 10 + i,
          with_time: 10 + i,
          adjusted: 0,
          first: "2026-10-01T09:00:00+09:00",
          last: "2026-10-20T18:00:00+09:00",
        })),
      };
    case "detect_clock_offsets":
      return {
        type: "clock_offsets",
        reference: c.reference,
        reference_with_time: 10,
        skipped_small: 0,
        devices: CAMERAS.slice(1).map((camera, i) => ({
          device: { camera, serial: null, kind: "photo" },
          with_time: 11 + i,
          samples: 11 + i,
          shift_seconds: i === 0 ? 9 * 3600 + 20 : 12,
          rounded_seconds: i === 0 ? 9 * 3600 : null,
          matched_before: i === 0 ? 1 : 9,
          matched_after: i === 0 ? 10 : 9,
          confident: i === 0,
        })),
      };
    case "capture_time_edits":
      return { type: "capture_time_edits", edits: [] };
    case "folders":
      return { type: "folders", folders };
    case "volumes":
      return {
        type: "volumes",
        volumes: [
          { volume_id: 1, uuid: "uuid:1", label: "Macintosh HD", mount_path: "/", online: true, identified: true, network: false, fs_type: "apfs", last_seen_at: "2026-11-01T00:00:00Z" },
        ],
      };
    case "catalog_stats":
      return { type: "catalog_stats", ...catalog.stats };
    case "core_settings":
      return { type: "core_settings", settings: MOCK_CORE_SETTINGS };
    case "facets":
      return {
        type: "facets",
        cameras: CAMERAS.map((value) => ({ value, count: N / 3 })),
        lenses: LENSES.map((value) => ({ value, count: N / 3 })),
        codecs: [],
      };
    case "keyword_tree":
      return { type: "keywords", keywords: MOCK_KEYWORDS };
    case "collections":
      return { type: "collections", collections: MOCK_COLLECTIONS };
    case "variant_details":
      return { type: "details", ...details(c.variant_id) };
    case "variant_keywords":
      return {
        type: "variant_keywords",
        variants: c.variant_ids.length,
        keywords: [{ keyword_id: 2, name: "北海道", path: ["場所", "北海道"], count: c.variant_ids.length }],
      };
    case "variant_collections":
      return { type: "variant_collections", collection_ids: [] };
    case "variant_stacks":
      return { type: "stacks", stacks: [] };
    case "plan_delete": {
      const chosen = items.filter((v) => (c.variant_ids as number[]).includes(v.variant_id));
      const pair = c.kind === "trash_raw" || c.kind === "trash_jpeg";
      const targets = pair ? chosen.filter((v) => v.has_sidecar_jpeg) : chosen;
      if (pair && targets.length === 0) {
        throw { kind: "invalid_input", message: "選んだ写真に、RAW と JPEG の両方がある写真がありません" };
      }
      return {
        type: "delete_plan",
        ...{
          plan_id: 1,
          kind: c.kind,
          assets: targets.map((v) => v.asset_id),
          variants: pair ? [] : targets.map((v) => ({ variant_id: v.variant_id, asset_id: v.asset_id, is_master: true, name: null })),
          files: targets.map((v) => ({
            file_id: v.file_id,
            asset_id: v.asset_id,
            role: c.kind === "trash_jpeg" ? "sidecar_jpeg" : "primary",
            path: `/Users/me/Pictures/2026/${c.kind === "trash_jpeg" ? v.file_name.replace(".ARW", ".JPG") : v.file_name}`,
          })),
        },
      };
    }
    case "metadata_summary":
      return { type: "metadata", assets: c.variant_ids.length, fields: [] };
    case "open_develop":
      developing = c.variant_id;
      return {
        type: "develop",
        ...mockDevelopState({ variant_id: c.variant_id, settings: developSettings, can_undo: true }),
      };
    case "develop_state":
      return { type: "develop_or_none", state: null };
    case "history":
      return {
        type: "history",
        entries: HISTORY.map((label, i) => ({
          id: i + 1,
          created_at: `2026-05-04T10:0${i}:00Z`,
          label,
          is_current: i === HISTORY.length - 1,
        })).reverse(),
      };
    case "snapshots":
      return { type: "snapshots", snapshots: mockSnapshots(c.variant_id) };
    case "presets":
      return { type: "presets", presets: c.kind === "export" ? mockExportPresets() : mockDevelopPresets(), dir: null };
    case "list_profiles":
      return { type: "profiles", profiles: mockProfileEntries() };
    case "export_name_preview":
      return {
        type: "name_preview",
        examples: [{ source: "DSC04106.ARW", destination: "20260503_北海道-0001.jpg", captured: "2026-05-03 11:07:00" }],
        error: null,
      };
    case "ai_mask_status":
      return {
        type: "ai_mask_status",
        available: true,
        kinds: ["subject", "sky", "person"],
        models: ["u2netp-subject", "sky", "person"],
        backend: "onnxruntime",
        problems: [],
        models_dir: null,
        bundled_models_dir: null,
        onnxruntime: null,
        rasters: 0,
        raster_bytes: 0,
      };
    case "mask_color_at":
      // スポイト（色域のマスク・ポイントカラー）: 空の青に近い、決まった色を返す。
      return { type: "mask_color", x: c.x ?? 0.5, y: c.y ?? 0.5, lab: [0.62, -0.03, -0.11] };
    case "flush_develop":
      return { type: "saved", saved: true };
    case "release_view":
      return { type: "ok" };
  }
  W.__unknown.push(`core_execute:${c.type}`);
  return { type: "ok" };
}

installBridge({
  async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    switch (command) {
      case "app_status":
        return status;
      case "set_display_target":
        return catalog.display as T;
      case "core_execute":
        return core(args?.command);
      case "save_import_preferences":
      case "update_app_settings":
        return status.settings;
      case "path_kinds":
        return ((args?.paths as string[]) ?? []).map(() => "dir") as T;
      case "locate_tools": {
        // 探し直すと見つかる（入れた後の様子）。開いているカタログの tools は見つからないまま。
        const dir = (args?.dir as string | null) ?? "/usr/bin";
        return { ffmpeg: `${dir}/ffmpeg`, ffprobe: `${dir}/ffprobe` } as T;
      }
      case "open_ffmpeg_download":
        return undefined as T;
    }
    W.__unknown.push(command);
    return undefined as T;
  },
  async invokeBinary(command: string): Promise<ArrayBuffer> {
    if (command === "develop_frame") return developFrame(developing);
    W.__unknown.push(command);
    return new ArrayBuffer(0);
  },
  async listen() {
    return () => undefined;
  },
});

// Bridge を差し替えてから画面を読み込む。
const { App } = await import("../src/App");
await import("../src/styles/base.css");
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);

// 取り込みの選別画面（?import=1）: コピー取り込みの設定で、架空の SD カードを開く。
if (IMPORT_OPEN) {
  // 取り込み元の画像に応えるものがないときは、色の付いた仮の画像に差し替える（番号から色を決める）。
  document.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement) || img.dataset.fake) return;
      const m = /\/import-(thumb|tiny|preview)\/\d+\/(\d+)/.exec(img.src);
      if (!m) return;
      img.dataset.fake = "1";
      const big = m[1] === "preview";
      const canvas = document.createElement("canvas");
      canvas.width = big ? 2560 : 320;
      canvas.height = big ? 1707 : 213;
      const g = canvas.getContext("2d");
      if (!g) return;
      const hue = (Number(m[2]) * 37) % 360;
      const fill = g.createLinearGradient(0, 0, canvas.width, canvas.height);
      fill.addColorStop(0, `hsl(${hue} 35% 38%)`);
      fill.addColorStop(1, `hsl(${(hue + 50) % 360} 30% 16%)`);
      g.fillStyle = fill;
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.fillStyle = "rgba(255,255,255,0.55)";
      g.font = `${big ? 96 : 22}px sans-serif`;
      g.fillText(m[2], canvas.width * 0.06, canvas.height * 0.9);
      img.src = canvas.toDataURL("image/jpeg", 0.8);
    },
    true,
  );
  status.settings.import = {
    ...MOCK_IMPORT_PREFERENCES,
    destination: "D:\\Photos",
    rename_rule: { template: "{date}_{seq}", custom_text: "", sequence_start: 1, sequence_digits: 4 },
    metadata: { keywords: [["旅行", "京都"]], fields: { creator: "岡本" } },
    develop_preset: null,
  };
  const { offerImportFolders } = await import("../src/dialogs/importDrop");
  const { actions } = await import("../src/state/app");
  setTimeout(() => {
    offerImportFolders([IMPORT_ROOT]);
    actions.openDialog({ kind: "import" });
  }, 1200);
}
