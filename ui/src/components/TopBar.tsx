// 上の帯（カタログ名・表示モード（グリッド・ルーペ・比較・選別・地図・現像）・取り込み・書き出し・ジョブ・設定）。
//
// 「書き出し」の横の「▾」は、すぐ書き出すメニュー（EXP-10）: 前回と同じ設定・同じ書き出し先か、書き出しプリセットの
// 設定で、ダイアログを開かずに書き出す（dialogs/exportRun.ts）。

import { useEffect, useState } from "react";

import * as appApi from "../api/app";

import { exportMenuPresets } from "../dialogs/exportLogic";
import { exportWithPrevious, exportWithPreset } from "../dialogs/exportRun";
import { JobsIndicator } from "../dialogs/JobsIndicator";
import { Icon } from "./Icon";
import { MENU_SEPARATOR, type MenuAt, MenuButton, type MenuEntry, PopupMenu } from "./Menu";
import { copyText } from "../library/clipboard";
import { revealLabel } from "../library/stackLogic";
import { comboLabel } from "../keyboard";
import { actions, useApp } from "../state/app";
import { openCompare, openSurvey } from "../state/compare";
import { reloadPresets, usePresets } from "../state/presets";

function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

export function TopBar() {
  const mode = useApp((s) => s.mode);
  const catalog = useApp((s) => s.catalog);
  const autoAdvance = useApp((s) => s.autoAdvance);
  const hasTargets = useApp((s) => s.selection.ids.length > 0 || s.selection.current !== null);
  // すぐ書き出すメニューに出す書き出しプリセット（カタログを開いたときと、メニューを開くたびに読み直す）。
  const exportPresets = usePresets((s) => s.export);
  const catalogPath = catalog?.catalog_path ?? null;
  useEffect(() => {
    if (catalogPath !== null) void reloadPresets("export");
  }, [catalogPath]);
  // カタログ名の右クリック（カタログの場所を OS のファイル管理で表示・パスのコピー・設定）。
  const [catalogMenu, setCatalogMenu] = useState<MenuAt | null>(null);
  const catalogItems = (): MenuEntry[] => [
    {
      label: `カタログの場所を${revealLabel()}`,
      disabled: catalogPath === null,
      onSelect: () => {
        if (catalogPath !== null) {
          void appApi.revealPath(catalogPath).catch((e) => actions.reportError(e, "カタログの場所を表示できません"));
        }
      },
    },
    {
      label: "カタログのパスをコピー",
      disabled: catalogPath === null,
      onSelect: () => catalogPath !== null && void copyText(catalogPath, "カタログのパス"),
    },
    MENU_SEPARATOR,
    { label: "統計…", onSelect: () => actions.openDialog({ kind: "stats" }) },
    { label: "設定…", hint: comboLabel("mod+,"), onSelect: () => actions.openDialog({ kind: "settings" }) },
  ];
  const exportMenu = (): MenuEntry[] => {
    const presets = exportMenuPresets(exportPresets);
    return [
      {
        label: "書き出し…",
        hint: comboLabel("mod+shift+e"),
        disabled: !hasTargets,
        onSelect: () => actions.openDialog({ kind: "export", variantIds: actions.targets() }),
      },
      {
        label: "前回と同じ設定で書き出す",
        hint: comboLabel("mod+alt+shift+e"),
        disabled: !hasTargets,
        onSelect: () => void exportWithPrevious(actions.targets()),
      },
      MENU_SEPARATOR,
      ...(presets.length === 0
        ? [{ label: "（書き出しプリセットはありません）", disabled: true, onSelect: () => undefined }]
        : presets.map(({ preset, label }) => ({
            label,
            disabled: !hasTargets,
            onSelect: () => void exportWithPreset(actions.targets(), preset),
          }))),
    ];
  };
  return (
    <header className="topbar">
      <span className="brand">
        Genzo<b>Paris</b>
      </span>
      {catalog && (
        <span
          className="catalog-name"
          title={`${catalog.catalog_path}\n右クリックでカタログの場所を表示`}
          onContextMenu={(e) => {
            e.preventDefault();
            setCatalogMenu({ x: e.clientX, y: e.clientY });
          }}
        >
          {baseName(catalog.catalog_path)}
        </span>
      )}
      {catalogMenu && <PopupMenu at={catalogMenu} items={catalogItems()} onClose={() => setCatalogMenu(null)} label="カタログ" />}
      <nav className="mode-tabs" aria-label="表示">
        <button className={mode === "grid" ? "on" : ""} onClick={() => actions.setMode("grid")} title={`グリッド（${comboLabel("g")}）`}>
          グリッド
        </button>
        <button className={mode === "loupe" ? "on" : ""} onClick={() => actions.setMode("loupe")} title={`ルーペ（${comboLabel("e")}）`}>
          ルーペ
        </button>
        <button
          className={mode === "compare" ? "on" : ""}
          onClick={() => void openCompare()}
          title={`比較表示: 選択と候補の 2 枚を並べる（${comboLabel("c")}）`}
        >
          比較
        </button>
        <button
          className={mode === "survey" ? "on" : ""}
          onClick={() => openSurvey()}
          title={`選別表示: 選んだ写真を並べる（${comboLabel("n")}）`}
        >
          選別
        </button>
        <button
          className={mode === "map" ? "on" : ""}
          onClick={() => actions.setMode("map")}
          title={`地図: 写真を撮影地に並べ、地図から探す（${comboLabel("shift+m")}）`}
        >
          地図
        </button>
        <button className={mode === "develop" ? "on" : ""} onClick={() => actions.setMode("develop")} title={`現像（${comboLabel("d")}）`}>
          現像
        </button>
      </nav>
      <span className="spacer" />
      <label className="btn ghost small" title="評価・フラグ・カラーラベルを付けたら次の写真へ進む">
        <input type="checkbox" checked={autoAdvance} onChange={(e) => actions.setAutoAdvance(e.target.checked)} />
        自動で次へ
      </label>
      <JobsIndicator />
      <button className="btn" onClick={() => actions.openDialog({ kind: "import" })} title={`フォルダを取り込む（${comboLabel("mod+shift+i")}）`}>
        取り込み
      </button>
      <button
        className="btn"
        disabled={!hasTargets}
        onClick={() => actions.openDialog({ kind: "export", variantIds: actions.targets() })}
        title={`選んだ写真を書き出す（${comboLabel("mod+shift+e")}）`}
      >
        書き出し
      </button>
      <span className="topbar-export-menu" onClickCapture={() => void reloadPresets("export")}>
        <MenuButton
          label="書き出しのメニュー"
          title="すぐ書き出す（前回と同じ設定・書き出しプリセットで、ダイアログを開かずに書き出す）"
          items={exportMenu}
        >
          <Icon name="chevronDown" />
        </MenuButton>
      </span>
      <span className="sep" aria-hidden="true" />
      <button className="btn ghost icon-only" onClick={() => actions.openDialog({ kind: "settings" })} title={`設定（${comboLabel("mod+,")}）`} aria-label="設定">
        <Icon name="settings" />
      </button>
    </header>
  );
}
