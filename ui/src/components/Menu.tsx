// 小さなメニュー（行の「…」のボタン・右クリック。キーワード・コレクションの一覧、グリッドの写真で使う）。
//
// - 外をクリックする・Esc・項目を選ぶと閉じる。画面の端からはみ出さないように位置を寄せる。画面の高さに
//   入らないときは、中をスクロールする（スクロールしたら、開いているサブメニューは閉じる。位置がずれるので）。
// - 項目は button（キーボードの Tab・Enter で選べる）。開いたら最初の項目にフォーカスを移す。
// - 項目をまとめたサブメニュー（MenuSub。1 段だけ）: カーソルを載せる・クリック・→ で右に開き（右に入らなければ
//   左）、← で閉じる。ほかの項目へカーソルを移すと少し待って切り替える（斜めに動かしても閉じないように）。

import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Icon } from "./Icon";

export interface MenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** チェックの印（書き出しに含める・ターゲットなど）。 */
  checked?: boolean;
  /** 危険な操作（削除）。 */
  danger?: boolean;
  /** 右に添える短い文字（ショートカットなど）。 */
  hint?: string;
}

/** 項目をまとめたサブメニュー（中にサブメニューは入れない）。 */
export interface MenuSub {
  label: string;
  items: (MenuItem | typeof MENU_SEPARATOR)[];
  /** 中の項目がどれも使えないとき。 */
  disabled?: boolean;
}

/** 区切り線。 */
export const MENU_SEPARATOR = "separator" as const;
export type MenuEntry = MenuItem | MenuSub | typeof MENU_SEPARATOR;

function isSub(e: MenuItem | MenuSub): e is MenuSub {
  return "items" in e;
}

/** ほかの項目へカーソルを移してから、開いているサブメニューを切り替えるまでの時間（ms。仮置き）。 */
const SUB_SWITCH_MS = 180;

/** 項目のボタン（メニューとサブメニューで共通）。 */
function ItemButton(props: { item: MenuItem; onClose: () => void; onEnter?: () => void }) {
  const it = props.item;
  return (
    <button
      type="button"
      role={it.checked === undefined ? "menuitem" : "menuitemcheckbox"}
      aria-checked={it.checked}
      className={`menu-item${it.danger ? " danger" : ""}`}
      disabled={it.disabled}
      onMouseEnter={props.onEnter}
      onClick={() => {
        props.onClose();
        it.onSelect();
      }}
    >
      <span className="menu-check">{it.checked && <Icon name="check" />}</span>
      {it.label}
      {it.hint && <span className="menu-hint">{it.hint}</span>}
    </button>
  );
}

/** サブメニュー（親の項目 `anchor` の右。入らなければ左。画面の下からはみ出さないように上へ寄せる）。 */
function SubMenu(props: {
  anchor: DOMRect;
  sub: MenuSub;
  /** キーボードで開いた（最初の項目にフォーカスを移す）。 */
  focus: boolean;
  onClose: () => void;
  /** サブメニューだけを閉じて、親の項目に戻る（←）。 */
  onBack: () => void;
  onEnter: () => void;
}) {
  const { anchor } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<MenuAt>({ x: anchor.right - 4, y: anchor.top - 6 });
  useLayoutEffect(() => {
    const el = ref.current;
    const w = el?.offsetWidth ?? 200;
    const h = el?.offsetHeight ?? 200;
    const vw = typeof window === "undefined" ? 1e4 : window.innerWidth;
    const vh = typeof window === "undefined" ? 1e4 : window.innerHeight;
    const right = anchor.right - 4;
    const x = right + w <= vw - 4 ? right : Math.max(4, anchor.left - w + 4);
    setPos({ x, y: Math.max(4, Math.min(anchor.top - 6, vh - h - 4)) });
    if (props.focus) el?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [anchor, props.focus, props.sub]);
  return (
    <div
      ref={ref}
      className="menu submenu"
      role="menu"
      aria-label={props.sub.label}
      style={{ left: pos.x, top: pos.y }}
      onMouseEnter={props.onEnter}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          props.onBack();
        }
      }}
    >
      {props.sub.items.map((it, i) =>
        it === MENU_SEPARATOR ? (
          <div key={`sep${i}`} className="menu-sep" role="separator" />
        ) : (
          <ItemButton key={it.label} item={it} onClose={props.onClose} />
        ),
      )}
    </div>
  );
}

/** 開いているメニューの位置（画面の座標）。 */
export interface MenuAt {
  x: number;
  y: number;
}

/** 位置を指定して出すメニュー（at が null なら出さない）。 */
export function PopupMenu(props: { at: MenuAt | null; items: MenuEntry[]; onClose: () => void; label?: string }) {
  const { at, onClose } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<MenuAt | null>(at);
  /** 開いているサブメニュー（項目の番号・その項目の位置・キーボードで開いたか）。 */
  const [open, setOpen] = useState<{ index: number; anchor: DOMRect; focus: boolean } | null>(null);
  const switchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelSwitch = () => {
    if (switchTimer.current !== null) clearTimeout(switchTimer.current);
    switchTimer.current = null;
  };
  /** 少し待ってから、開いているサブメニューを切り替える（`next` が null なら閉じる）。 */
  const switchTo = (next: { index: number; anchor: DOMRect } | null) => {
    cancelSwitch();
    if ((next?.index ?? null) === (open?.index ?? null)) return;
    switchTimer.current = setTimeout(
      () => {
        switchTimer.current = null;
        setOpen(next ? { ...next, focus: false } : null);
      },
      open ? SUB_SWITCH_MS : 0,
    );
  };
  useEffect(() => cancelSwitch, []);
  useLayoutEffect(() => {
    setOpen(null);
    if (!at) {
      setPos(null);
      return;
    }
    const el = ref.current;
    const w = el?.offsetWidth ?? 200;
    const h = el?.offsetHeight ?? 200;
    const vw = typeof window === "undefined" ? 1e4 : window.innerWidth;
    const vh = typeof window === "undefined" ? 1e4 : window.innerHeight;
    setPos({ x: Math.max(4, Math.min(at.x, vw - w - 4)), y: Math.max(4, Math.min(at.y, vh - h - 4)) });
    el?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [at]);
  useEffect(() => {
    if (!at) return;
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [at, onClose]);
  if (!at) return null;
  return (
    <div
      ref={ref}
      className="menu"
      role="menu"
      aria-label={props.label}
      style={{ left: (pos ?? at).x, top: (pos ?? at).y }}
      onKeyDown={(e) => e.stopPropagation()}
      onScroll={(e) => {
        if (e.target !== e.currentTarget) return;
        cancelSwitch();
        setOpen(null);
      }}
    >
      {props.items.map((it, i) =>
        it === MENU_SEPARATOR ? (
          <div key={`sep${i}`} className="menu-sep" role="separator" />
        ) : isSub(it) ? (
          <button
            key={it.label}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={open?.index === i}
            data-sub={i}
            className={`menu-item${open?.index === i ? " open" : ""}`}
            disabled={it.disabled}
            onMouseEnter={(e) => switchTo({ index: i, anchor: e.currentTarget.getBoundingClientRect() })}
            onClick={(e) => {
              cancelSwitch();
              // キーボード（Enter・スペース）で押したときは、サブメニューの最初の項目にフォーカスを移す。
              setOpen({ index: i, anchor: e.currentTarget.getBoundingClientRect(), focus: e.detail === 0 });
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") {
                e.preventDefault();
                cancelSwitch();
                setOpen({ index: i, anchor: e.currentTarget.getBoundingClientRect(), focus: true });
              }
            }}
          >
            <span className="menu-check" />
            {it.label}
            <span className="menu-sub-arrow" aria-hidden="true">
              ›
            </span>
          </button>
        ) : (
          <ItemButton key={it.label} item={it} onClose={onClose} onEnter={() => switchTo(null)} />
        ),
      )}
      {open !== null &&
        (() => {
          const sub = props.items[open.index];
          if (sub === undefined || sub === MENU_SEPARATOR || !isSub(sub)) return null;
          const index = open.index;
          return (
            <SubMenu
              anchor={open.anchor}
              sub={sub}
              focus={open.focus}
              onClose={onClose}
              onEnter={cancelSwitch}
              onBack={() => {
                setOpen(null);
                ref.current?.querySelector<HTMLButtonElement>(`button[data-sub="${index}"]`)?.focus();
              }}
            />
          );
        })()}
    </div>
  );
}

/**
 * 「…」などのボタンと、押すと出るメニュー。label が "…"・"+"・"＋" のときは、文字の代わりに線のアイコンを出す
 * （children を渡したときは children）。
 */
export function MenuButton(props: { label: string; title: string; items: () => MenuEntry[]; children?: ReactNode }) {
  const iconName = props.label === "…" ? "more" : props.label === "+" || props.label === "＋" ? "plus" : null;
  const iconOnly = !props.children && iconName !== null;
  const [at, setAt] = useState<MenuAt | null>(null);
  return (
    <>
      <button
        type="button"
        className={`btn ghost small menu-button${iconOnly ? " icon-only" : ""}`}
        aria-label={props.title}
        title={props.title}
        aria-haspopup="menu"
        aria-expanded={at !== null}
        onClick={(e) => {
          e.stopPropagation();
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setAt(at ? null : { x: r.left, y: r.bottom + 2 });
        }}
      >
        {props.children ?? (iconName ? <Icon name={iconName} /> : props.label)}
      </button>
      {at && <PopupMenu at={at} items={props.items()} onClose={() => setAt(null)} label={props.title} />}
    </>
  );
}
