// ライブラリのグリッドの、動画のスクラブ表示（VID-05）: カーソルを載せて少し待つと、コアに作り置きの状況を頼み
// （全部できていなければ、コアが作り始める）、カーソルの左右の位置に当たるフレームを重ねて出す。
//
// - フレームはコアがディスクに作り置きしたもの（genzo-api の scrub_cache）。カーソルを動かしている間は ffmpeg を
//   呼ばず、作り置きの JPEG を出すだけ。URI に作り置きのキーを付けるので、WebView が覚える（2 回目は読み直さない）。
// - 作っている途中は、カーソルを載せている間だけ状況を頼み直し（SCRUB_POLL_MS ごと）、できた中でいちばん近い
//   フレームを出す。できたフレームは裏で先に読んでおく（カーソルを動かしたときに、読み込みを待たない）。
// - 状況は動画ごとに覚えておく（同じ動画にもう一度カーソルを載せたら、すぐ出す）。

import { type MouseEvent, useEffect, useRef, useState } from "react";

import { videoScrubStatus } from "../api/core";
import type { VariantId, VideoScrubStatus } from "../api/types";
import { scrubUrl } from "../api/uri";
import { SCRUB_HOVER_DELAY_MS, SCRUB_POLL_MS, nearestReady, scrubIndex } from "../viewer/videoFrameLogic";

/** 動画ごとの、最後に聞いた作り置きの状況（覚えておく動画の数は仮置きで 500）。 */
const known = new Map<VariantId, VideoScrubStatus>();
const MAX_KNOWN = 500;

/** 先に読んでおいたフレームの URI（WebView が覚えているので、読み直さない）。 */
const preloaded = new Set<string>();

function remember(st: VideoScrubStatus) {
  known.delete(st.variant_id);
  known.set(st.variant_id, st);
  if (known.size > MAX_KNOWN) {
    const oldest = known.keys().next().value;
    if (oldest !== undefined) known.delete(oldest);
  }
}

function preload(st: VideoScrubStatus) {
  for (const slot of st.ready) {
    const url = scrubUrl(st.variant_id, slot, st.key);
    if (preloaded.has(url)) continue;
    preloaded.add(url);
    const img = new Image();
    img.decoding = "async";
    img.src = url;
  }
}

export interface VideoScrub {
  /** 出すフレームの URI（出さないなら null）。 */
  src: string | null;
  /** カーソルの位置（0〜1。進み具合のバーに使う。出さないなら null）。 */
  position: number | null;
  onMouseMove: (e: MouseEvent<HTMLElement>) => void;
  onMouseLeave: () => void;
}

/** 動画のサムネイルのスクラブ表示（`enabled` が false なら何もしない）。 */
export function useVideoScrub(variantId: VariantId, enabled: boolean): VideoScrub {
  const [active, setActive] = useState(false);
  const [ratio, setRatio] = useState(0);
  const [status, setStatus] = useState<VideoScrubStatus | null>(() => known.get(variantId) ?? null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverRatio = useRef(0);

  useEffect(
    () => () => {
      if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    },
    [],
  );

  // カーソルを載せている間: 状況を頼み、作っている途中なら頼み直す。
  useEffect(() => {
    if (!active || !enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ask = () => {
      videoScrubStatus(variantId)
        .then((st) => {
          if (stopped) return;
          remember(st);
          preload(st);
          setStatus(st);
          if (st.generating && st.unavailable === null) timer = setTimeout(ask, SCRUB_POLL_MS);
        })
        .catch(() => {
          // 動画でない・カタログを閉じた: サムネイルのまま。
        });
    };
    ask();
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [active, enabled, variantId]);

  const onMouseMove = (e: MouseEvent<HTMLElement>) => {
    if (!enabled) return;
    const box = e.currentTarget.getBoundingClientRect();
    const r = box.width > 0 ? Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) : 0;
    hoverRatio.current = r;
    if (active) setRatio(r);
    else if (hoverTimer.current === null) {
      hoverTimer.current = setTimeout(() => {
        hoverTimer.current = null;
        setRatio(hoverRatio.current);
        setActive(true);
      }, SCRUB_HOVER_DELAY_MS);
    }
  };
  const onMouseLeave = () => {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    setActive(false);
  };

  if (!active || !enabled || status === null || status.slots <= 0) {
    return { src: null, position: null, onMouseMove, onMouseLeave };
  }
  const slot = scrubIndex(ratio * status.slots, status.slots, status.slots);
  const shown = nearestReady(status.ready, slot);
  return {
    src: shown === null ? null : scrubUrl(variantId, shown, status.key),
    position: (slot + 1) / status.slots,
    onMouseMove,
    onMouseLeave,
  };
}
