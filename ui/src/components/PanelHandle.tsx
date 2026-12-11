// 左右のパネルの境目（ドラッグで幅を変える。ダブルクリックで既定の幅。隠しているときは、画面の端の細い帯で、
// クリックで出す）。右クリックで、隠す・出す・幅を戻すメニューを出す。

import { type PointerEvent, useRef, useState } from "react";

import { comboLabel } from "../keyboard";
import { setPanelHidden, setPanelWidth, toggleBothPanels, useLayout } from "../state/layout";
import { draggedPanelWidth, PANEL_WIDTH, type PanelSide } from "../state/layoutLogic";
import { type MenuAt, MENU_SEPARATOR, PopupMenu } from "./Menu";

/** これより動かしたらドラッグ（px）。 */
const DRAG_SLOP_PX = 3;

const NAME: Record<PanelSide, string> = { left: "左のパネル", right: "右のパネル" };
const KEY: Record<PanelSide, string> = { left: "F7", right: "F8" };

export function PanelHandle({ side }: { side: PanelSide }) {
  const width = useLayout((s) => (side === "left" ? s.leftWidth : s.rightWidth));
  const hidden = useLayout((s) => (side === "left" ? s.leftHidden : s.rightHidden));
  const [dragging, setDragging] = useState(false);
  const [menuAt, setMenuAt] = useState<MenuAt | null>(null);
  const press = useRef<{ x: number; width: number; moved: boolean; last: number } | null>(null);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    press.current = { x: e.clientX, width, moved: false, last: width };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p || hidden) return;
    const dx = e.clientX - p.x;
    if (!p.moved && Math.abs(dx) < DRAG_SLOP_PX) return;
    p.moved = true;
    setDragging(true);
    p.last = draggedPanelWidth(side, p.width, dx);
    setPanelWidth(side, p.last, false);
  };
  const onPointerUp = () => {
    const p = press.current;
    press.current = null;
    setDragging(false);
    if (!p) return;
    if (p.moved) setPanelWidth(side, p.last, true);
    else if (hidden) setPanelHidden(side, false);
  };

  const title = hidden
    ? `クリックで${NAME[side]}を出す（${KEY[side]}。左右とも: ${comboLabel("Tab")}）`
    : `ドラッグで${NAME[side]}の幅を変える（ダブルクリックで元の幅。右クリックで隠す）`;
  return (
    <>
      <div
        className={`panel-handle ${side}${hidden ? " hidden" : ""}${dragging ? " dragging" : ""}`}
        role="separator"
        aria-orientation="vertical"
        aria-label={`${NAME[side]}の境目`}
        title={title}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={() => {
          if (!hidden) setPanelWidth(side, PANEL_WIDTH[side].default, true);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuAt({ x: e.clientX, y: e.clientY });
        }}
      />
      {menuAt && (
        <PopupMenu
          at={menuAt}
          label={NAME[side]}
          onClose={() => setMenuAt(null)}
          items={[
            {
              label: hidden ? `${NAME[side]}を出す` : `${NAME[side]}を隠す`,
              hint: KEY[side],
              onSelect: () => setPanelHidden(side, !hidden),
            },
            { label: "左右のパネルを隠す・出す", hint: comboLabel("Tab"), onSelect: toggleBothPanels },
            MENU_SEPARATOR,
            {
              label: "幅を元に戻す",
              disabled: width === PANEL_WIDTH[side].default,
              onSelect: () => setPanelWidth(side, PANEL_WIDTH[side].default, true),
            },
          ]}
        />
      )}
    </>
  );
}
