// genzo:// の URI（サムネイル・標準プレビュー・動画・地図のタイル。genzo-app の protocol.rs）。
//
// Windows（WebView2）は http://genzo.localhost/...、macOS・Linux は genzo://localhost/... の形。

import type { VariantId } from "./types";

let windowsStyle: boolean | null = null;

function base(): string {
  if (windowsStyle === null) {
    windowsStyle = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
  }
  return windowsStyle ? "http://genzo.localhost" : "genzo://localhost";
}

/** テスト用: URI の形を決める。 */
export function setWindowsStyleForTest(v: boolean | null): void {
  windowsStyle = v;
}

/** サムネイル（L0）。`rev` が変わると URI が変わる（ブラウザのキャッシュを効かせる）。 */
export function thumbUrl(id: VariantId, rev: string | null | undefined): string {
  return `${base()}/thumb/${id}${rev ? `?rev=${encodeURIComponent(rev)}` : ""}`;
}

/**
 * 取り込む前の選択の、取り込み元のファイルのサムネイル（走査の番号と、一覧の中の番号。パスは入れない。
 * genzo-app の protocol.rs の import-thumb）。
 */
export function importThumbUrl(scanId: number, index: number): string {
  return `${base()}/import-thumb/${scanId}/${index}`;
}

/**
 * 取り込みの選別画面の、取り込み元のファイルの小さなサムネイル（長辺 160 まで。カメラが埋め込んだ小さな画像を
 * 使うので速い。先に出して、importThumbUrl に差し替える。genzo-app の protocol.rs の import-tiny）。
 */
export function importTinyUrl(scanId: number, index: number): string {
  return `${base()}/import-tiny/${scanId}/${index}`;
}

/**
 * 取り込みの選別画面の、取り込み元のファイルの大きいプレビュー（長辺 2560。走査の番号と、一覧の中の番号。
 * genzo-app の protocol.rs の import-preview）。
 */
export function importPreviewUrl(scanId: number, index: number): string {
  return `${base()}/import-preview/${scanId}/${index}`;
}

/**
 * 取り込む前の選択の、取り込み元の動画のスクラブ表示のフレーム（VID-05。`frame` は 0 から SCRUB_FRAMES − 1。
 * 走査の番号と一覧の中の番号で指定する。genzo-app の protocol.rs の import-scrub）。
 */
export function importScrubUrl(scanId: number, index: number, frame: number, retry = 0): string {
  // `retry` は頼み直しの回数（同じフレームを WebView に読み直させるだけ。コアは見ない）。
  const url = `${base()}/import-scrub/${scanId}/${index}/${frame}`;
  return retry > 0 ? `${url}?retry=${retry}` : url;
}

/**
 * ライブラリの動画のスクラブ表示の、作り置きのフレーム（VID-05。`slot` は 0 から作り置きの等分の数 − 1。`key` は
 * 作り置きのキー（videoScrubStatus の key）で、付けると WebView が長く覚える。genzo-app の protocol.rs の scrub）。
 */
export function scrubUrl(id: VariantId, slot: number, key: string): string {
  return `${base()}/scrub/${id}/${slot}?rev=${encodeURIComponent(key)}`;
}

/** 標準プレビュー（L1）。なければ 404 になり、作り終えたら thumbnail_updated のイベントが来る。 */
export function previewUrl(id: VariantId, rev: string | null | undefined): string {
  return `${base()}/preview/${id}${rev ? `?rev=${encodeURIComponent(rev)}` : ""}`;
}

/** 動画の元のファイル（VID-04。Range の要求に応える。カタログに登録された動画だけ）。 */
export function videoUrl(id: VariantId): string {
  return `${base()}/video/${id}`;
}

/**
 * 動画の再生用のファイル（H.264 ＋ AAC の MP4。なければ 404）。`rev`（作った再生用のファイルの大きさなど）を
 * 付けると、作り直した後に別の URI になる（WebView に古い読み込みを使わせない）。
 */
export function videoProxyUrl(id: VariantId, rev?: string | number | null): string {
  return `${base()}/video-proxy/${id}${rev !== undefined && rev !== null ? `?rev=${encodeURIComponent(String(rev))}` : ""}`;
}

/**
 * 地図のタイルの URL のひな形（Leaflet の TileLayer に渡す。{z}・{x}・{y} は Leaflet が埋める。位置情報の後付け
 * LIB-21 の第 2 段階）。genzo-app がオンラインの地図の提供元から取ってディスクにキャッシュし、返す（WebView は
 * 外部と通信しない）。拡張子は付けない（protocol.rs が受け付けるのは `/tile/{z}/{x}/{y}` だけ）。
 */
export function tileUrlTemplate(): string {
  return `${base()}/tile/{z}/{x}/{y}`;
}
