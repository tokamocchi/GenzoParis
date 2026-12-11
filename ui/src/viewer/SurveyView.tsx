// 選別表示（LIB-03。N）: 選択中の写真を並べ、作業中の写真（枠で強調）に評価・フラグ・ラベルを付けながら選ぶ。
//
// - 並べるのは選択中の写真（選んだ順。表示中の写真を含める）を MAX_SURVEY_PHOTOS 枚まで（compareLogic の
//   surveyPhotos。超えた分は数だけを出す）。並べ方は、枠に写真を収めたときの面積の和が最も大きい列の数
//   （surveyLayout）。
// - 枠が小さいときはサムネイル（L0）だけを、写真を出す長辺が SURVEY_L1_MIN_PX（物理画素）を超えたら標準プレビュー
//   （L1）を読む（同時に読む高解像度の画像の数とメモリを抑える）。
// - 拡大（Z・枠のダブルクリック・「等倍」のボタン）: 作業中の写真 1 枚を、選別表示の領域いっぱいに等倍で出す
//   （ピントの確認。並べたすべてを同時に等倍にはしない。コアが同時に展開する写真を 1 枚にしてメモリを抑える）。
//   描画は比較表示と同じ仕組み（CompareView.tsx の PanePhoto・state/viewRegion.ts の面 0）。拡大の間も ←・→ で
//   作業中の写真を移せ、中心の割合を保つ（連写の同じ場所を見比べられる）。評価などのキーもそのまま使える。
//   Z・Esc・クリックで並べた表示に戻る。動画・元ファイルのない写真は拡大せず、全体を出す。
// - 枠のクリック・←・→ で作業中の写真を移す。× と「/」で表示から外す（選択から外す。写真は消えない。1 枚だけに
//   なったら外さない）。フィルムストリップの Ctrl / ⌘ + クリックで足す・外す（普通のクリックは、その 1 枚だけに
//   する）。評価などのキーは作業中の写真に付く（「自動で次へ」は働かない）。枠の下の ★ のクリックでも評価できる。

import { Icon } from "../components/Icon";
import { type MouseEvent as ReactMouseEvent, useEffect, useRef, useState } from "react";

import type { Rating, VariantId, VariantSummary } from "../api/types";
import { FlagMark, LabelDot, Stars } from "../components/Marks";
import { type MenuAt, PopupMenu } from "../components/Menu";
import { comboLabel, isTyping, useHotkeys } from "../keyboard";
import { photoMenuItems } from "../library/photoMenu";
import { actions, appStore, useApp } from "../state/app";
import { focusSurvey, removeSurveyPhoto, stepSurvey, surveyOf } from "../state/compare";
import { searchCache, thumbRevs, useSearchVersion } from "../state/search";
import { cancelViewRegions, releaseView, viewOutputSize } from "../state/viewRegion";
import { PanePhoto, zoomBlocker } from "./CompareView";
import {
  MAX_SURVEY_PHOTOS,
  type PaneZoom,
  SURVEY_CAPTION_PX,
  SURVEY_GAP_PX,
  SURVEY_L1_MIN_PX,
  clampPane,
  paneAt,
  pannedPanes,
  relativeCenter,
  surveyLayout,
} from "./compareLogic";
import { useViewRect } from "./hooks";
import { SlotImages, usePreviewImages } from "./previewImages";
import { useVariantSummary } from "./useSummary";
import { type Rect, fitRect, normalizedPoint, orientedSize } from "./viewerMath";
import "./viewer.css";

/** 写真の中の点（割合。0〜1）。 */
type Rel = { u: number; v: number };

const CENTER: Rel = { u: 0.5, v: 0.5 };

/** 写真の縦横比（幅 / 高さ。向きを反映。分からなければ 3:2）。 */
function aspectOf(id: VariantId): number {
  const v = searchCache.getLoadedById(id);
  const o = v ? orientedSize(v.width, v.height, v.orientation) : null;
  return o ? o.width / o.height : 1.5;
}

export function SurveyView() {
  const ids = useApp((s) => s.selection.ids);
  const current = useApp((s) => s.selection.current);
  const hotkeysEnabled = useApp((s) => s.dialog === null && s.mode === "survey");
  useSearchVersion();
  const { shown, hidden } = surveyOf({ ids, current });
  const areaRef = useRef<HTMLDivElement>(null);
  const area = useViewRect(areaRef);
  const layout = surveyLayout(shown.map(aspectOf), area.width, area.height, SURVEY_GAP_PX, SURVEY_CAPTION_PX);

  const removeCurrent = () => {
    if (current === null) return;
    if (!removeSurveyPhoto(current)) actions.notify("info", "最後の 1 枚は表示から外せません");
  };

  // --- 拡大（作業中の写真を、領域いっぱいに等倍で出す） ---
  /** 拡大しているか（null なら並べた表示）。値は、拡大したい中心の割合。 */
  const [zoomAt, setZoomAt] = useState<Rel | null>(null);
  const zoomSummary = useVariantSummary(zoomAt ? current : null);
  /** 等倍の面（出力の大きさが分かった写真だけ。拡大できない写真・求めている間は null で、全体を出す）。 */
  const [pane, setPane] = useState<PaneZoom | null>(null);
  const [dragging, setDragging] = useState(false);
  const relRef = useRef<Rel>(CENTER);
  const paneSeq = useRef(0);
  const zooming = zoomAt !== null;
  const blocker = zooming && zoomSummary ? zoomBlocker(zoomSummary) : null;
  const zoomId = zooming && zoomSummary && blocker === null ? zoomSummary.variant_id : null;
  // 出力の大きさは、現像設定（切り抜き）・ファイルの内容が変わったら求め直す。
  const zoomKey = zoomSummary ? `${zoomSummary.develop_hash}:${zoomSummary.file_revision}` : "";
  useEffect(() => {
    const my = ++paneSeq.current;
    if (zoomId === null) {
      setPane(null);
      return;
    }
    viewOutputSize(0, zoomId)
      .then((r) => {
        if (my !== paneSeq.current || !r) return;
        setPane(paneAt(zoomId, { width: r.width, height: r.height }, relRef.current));
      })
      .catch((e) => {
        if (my !== paneSeq.current) return;
        setPane(null);
        actions.reportError(e, "等倍表示にできません");
      });
  }, [zoomId, zoomKey]);
  // 選別表示をやめた: 描画を取り消し、コアが展開した写真と結果を捨てる。
  useEffect(
    () => () => {
      paneSeq.current++;
      releaseView();
    },
    [],
  );
  const startZoom = (rel: Rel) => {
    if (current === null) return;
    relRef.current = rel;
    setZoomAt(rel);
  };
  const exitZoom = () => {
    paneSeq.current++;
    setZoomAt(null);
    setPane(null);
    setDragging(false);
    cancelViewRegions();
  };
  const exitZoomRef = useRef(exitZoom);
  exitZoomRef.current = exitZoom;
  // 並べる写真がなくなったら、拡大をやめる。
  useEffect(() => {
    if (zooming && current === null) exitZoomRef.current();
  }, [zooming, current]);
  // Esc: 拡大の間は並べた表示に戻す（App.tsx のグリッドに戻す動作より先に、capture で処理して止める）。
  useEffect(() => {
    if (!zooming) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || appStore.get().dialog !== null || isTyping(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      exitZoomRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [zooming]);

  // パン（中心の割合を覚えて、次の写真でも同じ場所を出す）。
  const zoomView = { width: area.width, height: area.height };
  const dragStart = useRef<PaneZoom | null>(null);
  const movePane = (next: PaneZoom | null) => {
    if (next) relRef.current = relativeCenter(next);
    setPane(next);
  };

  useHotkeys(
    {
      ArrowLeft: () => stepSurvey(-1),
      ArrowRight: () => stepSurvey(1),
      "/": removeCurrent,
      z: () => (zooming ? exitZoom() : startZoom(relRef.current)),
    },
    hotkeysEnabled,
  );

  const total = shown.length + hidden;
  const position = current === null ? -1 : shown.indexOf(current);
  return (
    <div className="survey">
      <div ref={areaRef} className="survey-area">
        {zooming && (
          <div className="survey-zoom" aria-label="作業中の写真の等倍表示">
            {zoomSummary ? (
              <PanePhoto
                key={zoomSummary.variant_id}
                side="select"
                pane={0}
                summary={zoomSummary}
                active
                zoom={pane && pane.id === zoomSummary.variant_id ? pane : null}
                preparing={blocker === null && !pane}
                dragging={dragging}
                onClick={exitZoom}
                onHover={() => undefined}
                onPanStart={() => {
                  dragStart.current = pane ? clampPane(pane, zoomView, area.dpr) : null;
                  setDragging(true);
                }}
                onPan={(dx, dy) => {
                  const start = dragStart.current;
                  if (start) movePane(pannedPanes([start], 0, true, { dx, dy }, zoomView, area.dpr)[0]);
                }}
                onPanEnd={() => {
                  dragStart.current = null;
                  setDragging(false);
                }}
                onFullSize={(fw, fh) => {
                  if (pane && (pane.fullW !== fw || pane.fullH !== fh)) {
                    movePane(paneAt(pane.id, { width: fw, height: fh }, relativeCenter(pane)));
                  }
                }}
              />
            ) : (
              <div className="loupe-center-note">
                <div className="spinner" />
              </div>
            )}
            {zoomSummary && (
              <div className="compare-label">
                {position >= 0 && (
                  <span className="compare-side">
                    {position + 1} / {shown.length}
                  </span>
                )}
                <span className="compare-name" title={zoomSummary.file_name}>
                  {zoomSummary.file_name}
                </span>
                <Stars rating={zoomSummary.rating} size={11} />
                <FlagMark flag={zoomSummary.flag} />
                <LabelDot label={zoomSummary.color_label} />
              </div>
            )}
          </div>
        )}
        {shown.map((id, i) =>
          layout.cells[i] ? (
            <SurveyCell
              key={id}
              id={id}
              rect={layout.cells[i]}
              active={id === current}
              dpr={area.dpr}
              removable={shown.length > 1}
              onZoom={(rel) => {
                focusSurvey(id);
                startZoom(rel);
              }}
            />
          ) : null,
        )}
        {shown.length === 0 && <div className="empty-state">写真が選ばれていません</div>}
      </div>
      <div className="compare-bar">
        <span>
          {hidden > 0
            ? `選んだ ${total.toLocaleString()} 枚のうち、${MAX_SURVEY_PHOTOS} 枚を表示しています`
            : `${shown.length.toLocaleString()} 枚を表示しています`}
        </span>
        <span className="hint">
          フィルムストリップの {comboLabel("mod")} + クリックで足す・外す。× か {comboLabel("/")} で表示から外します（写真は消えません）
        </span>
        <span className="loupe-video-spacer" />
        {zooming && blocker && (
          <span className="compare-message" role="status">
            {blocker}
          </span>
        )}
        <button
          className="btn small"
          disabled={current === null}
          onClick={() => (zooming ? exitZoom() : startZoom(relRef.current))}
          title={`作業中の写真の等倍表示の切り替え（${comboLabel("z")}。枠のダブルクリックでも）`}
        >
          {zooming ? "並べる" : "等倍"}
        </button>
        <button className="btn small" disabled={current === null || shown.length <= 1} onClick={removeCurrent} title={`作業中の写真を表示から外す（${comboLabel("/")}）`}>
          表示から外す
        </button>
      </div>
    </div>
  );
}

function SurveyCell(props: {
  id: VariantId;
  rect: Rect;
  active: boolean;
  dpr: number;
  removable: boolean;
  /** 枠のダブルクリック: この写真を等倍にする（クリックした点の割合。写真の外なら中央）。 */
  onZoom: (rel: Rel) => void;
}) {
  const { id, rect } = props;
  const summary = useVariantSummary(id);
  const photoH = Math.max(0, rect.height - SURVEY_CAPTION_PX);
  const cls = `survey-cell${props.active ? " active" : ""}`;
  // 取り消せるように、履歴に積む書き込みを使う（state/app.ts の setRatingOf）。
  const setRating = (r: Rating) => void actions.setRatingOf([id], r);
  // 右クリックのメニュー（写真の操作。選んだら、この写真を作業中にしてから実行する。library/photoMenu.ts）。
  const [menuAt, setMenuAt] = useState<MenuAt | null>(null);
  const onDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const o = (summary && orientedSize(summary.width, summary.height, summary.orientation)) ?? { width: 3, height: 2 };
    const box = fitRect(o.width, o.height, rect.width, photoH, 4);
    const r = e.currentTarget.getBoundingClientRect();
    const n = normalizedPoint(e.clientX - r.left, e.clientY - r.top, box);
    props.onZoom(n.inside ? { u: n.u, v: n.v } : CENTER);
  };
  return (
    <div
      className={cls}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
      onClick={() => focusSurvey(id)}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenuAt({ x: e.clientX, y: e.clientY });
      }}
      title={summary?.file_name}
    >
      {menuAt && (
        <PopupMenu
          at={menuAt}
          label="写真の操作"
          onClose={() => setMenuAt(null)}
          items={photoMenuItems({
            targets: 1,
            item: summary ?? undefined,
            pasteTargets: [id],
            before: async () => {
              const sel = appStore.get().selection;
              if (sel.current !== id) await actions.selectIds(sel.ids, id);
              return appStore.get().selection.current === id;
            },
          })}
        />
      )}
      <div className="survey-photo" style={{ height: photoH }} onDoubleClick={onDoubleClick}>
        {summary ? (
          <SurveyPhoto key={id} summary={summary} width={rect.width} height={photoH} dpr={props.dpr} />
        ) : (
          <div className="loupe-center-note">
            <div className="spinner" />
          </div>
        )}
      </div>
      <div className="survey-caption">
        {summary && (
          <>
            <Stars rating={summary.rating} size={12} onSet={setRating} />
            <FlagMark flag={summary.flag} />
            <LabelDot label={summary.color_label} />
            <span className="survey-name">{summary.file_name}</span>
          </>
        )}
      </div>
      {props.removable && (
        <button
          type="button"
          className="survey-remove"
          title={`表示から外す（${comboLabel("/")}。写真は消えません）`}
          aria-label="表示から外す"
          onClick={(e) => {
            e.stopPropagation();
            removeSurveyPhoto(id);
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

function SurveyPhoto(props: { summary: VariantSummary; width: number; height: number; dpr: number }) {
  const { summary } = props;
  useApp((s) => s.thumbRevsVersion);
  const thumbRev = thumbRevs.of(summary);
  const o = orientedSize(summary.width, summary.height, summary.orientation) ?? { width: 3, height: 2 };
  // 写真を出す長辺（物理画素）が L0 の長辺を超えたら L1 を読む（動画には L1 がない）。
  const approx = fitRect(o.width, o.height, props.width, props.height, 4);
  const wantL1 = summary.kind === "photo" && Math.max(approx.width, approx.height) * props.dpr > SURVEY_L1_MIN_PX;
  const { l0, l1, onL1Error } = usePreviewImages({ summary, thumbRev, waitMs: () => 0, wantL1 });
  const shown = l1.shown ?? l0.shown;
  const natural = shown ? { width: shown.width, height: shown.height } : o;
  const box = fitRect(natural.width, natural.height, props.width, props.height, 4);
  return (
    <>
      <div className="loupe-photo" style={{ left: box.x, top: box.y, width: box.width, height: box.height }}>
        {!l1.shown && <SlotImages slot={l0} />}
        <SlotImages slot={l1} onError={onL1Error} />
        {summary.kind === "video" && (
          <span className="loupe-video-mark small" aria-hidden="true">
            <Icon name="play" />
          </span>
        )}
      </div>
      {!shown && (l0.url === null || l0.failed) && l1.url === null && (
        <div className="loupe-center-note">
          <p>プレビューがありません</p>
        </div>
      )}
      {summary.file_status !== "ok" && (
        <span className="survey-missing" title={summary.file_status === "missing" ? "元ファイルが見つかりません" : "元ファイルを読めません"}>
          !
        </span>
      )}
    </>
  );
}
