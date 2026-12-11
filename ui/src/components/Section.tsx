// 折りたためるパネルの区切り（開閉の状態はブラウザに保存する）。
//
// 見出しの右クリックで、同じパネル（左・右の aside）の区切りをまとめて開く・閉じる・これだけ開くメニューを出す。

import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";

import { isTyping } from "../keyboard";

import { Icon } from "./Icon";
import { type MenuAt, PopupMenu } from "./Menu";

function load(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(`genzo.section.${key}`);
    return v === null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

function store(key: string, open: boolean): void {
  try {
    localStorage.setItem(`genzo.section.${key}`, open ? "1" : "0");
  } catch {
    // 保存できなくても開閉はできる。
  }
}

/** 画面に出ている区切り（まとめて開閉するために覚える）。 */
const mounted = new Set<{ el: () => HTMLElement | null; set: (open: boolean) => void }>();

/**
 * `from` と同じパネル（aside。なければ画面の全体）の区切りを、まとめて開閉する。`only` を渡すと、その区切りだけを
 * 開いて、ほかを閉じる。
 */
function setPanelSections(from: HTMLElement | null, open: boolean, only?: HTMLElement | null): void {
  const panel = from?.closest("aside") ?? null;
  for (const s of mounted) {
    const el = s.el();
    if (!el || (panel && !panel.contains(el))) continue;
    s.set(only ? el === only : open);
  }
}

export function Section(props: {
  id: string;
  title: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  right?: ReactNode;
  /**
   * 中身の空いている所の右クリック（行などが自分のメニューを出したとき・入力欄の上では呼ばない）。呼ぶ前に、既定の
   * メニューは止めてある。
   */
  onAreaMenu?: (at: MenuAt) => void;
}) {
  const [open, setOpen] = useState(() => load(props.id, props.defaultOpen ?? true));
  const [menuAt, setMenuAt] = useState<MenuAt | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const set = (v: boolean) => {
    setOpen(v);
    store(props.id, v);
  };
  const setRef = useRef(set);
  setRef.current = set;
  useEffect(() => {
    const entry = { el: () => ref.current, set: (v: boolean) => setRef.current(v) };
    mounted.add(entry);
    return () => {
      mounted.delete(entry);
    };
  }, []);
  return (
    <div className="section" ref={ref}>
      <div
        className="section-head"
        onClick={() => set(!open)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuAt({ x: e.clientX, y: e.clientY });
        }}
      >
        <span className="title">{props.title}</span>
        {props.right && (
          <span className="side" onClick={(e) => e.stopPropagation()}>
            {props.right}
          </span>
        )}
        <span className="chev">
          <Icon name={open ? "chevronDown" : "chevronRight"} />
        </span>
      </div>
      {open && (
        <div
          className="section-body"
          onContextMenu={(e: MouseEvent) => {
            if (!props.onAreaMenu || e.defaultPrevented || isTyping(e.target)) return;
            e.preventDefault();
            props.onAreaMenu({ x: e.clientX, y: e.clientY });
          }}
        >
          {props.children}
        </div>
      )}
      {menuAt && (
        <PopupMenu
          at={menuAt}
          label="パネルの開閉"
          onClose={() => setMenuAt(null)}
          items={[
            { label: "ほかを閉じてこれだけ開く", onSelect: () => setPanelSections(ref.current, true, ref.current) },
            { label: "すべて開く", onSelect: () => setPanelSections(ref.current, true) },
            { label: "すべて閉じる", onSelect: () => setPanelSections(ref.current, false) },
          ]}
        />
      )}
    </div>
  );
}
