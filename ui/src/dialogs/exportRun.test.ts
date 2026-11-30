// 書き出しの開始と、ダイアログを開かない書き出し（EXP-10）のテスト（コア・アプリのコマンドは MockBridge、フォルダの
// 選択は差し替える）。

import { beforeEach, describe, expect, it, vi } from "vitest";

import { installBridge } from "../api/bridge";
import { MockBridge, mockExportPresets } from "../api/mock";
import type { CatalogStatus, ExportReport, JobState, PresetInfo } from "../api/types";
import { appStore } from "../state/app";
import { defaultExportForm, restoreExportForm, savedExport } from "./exportLogic";
import {
  EXPORT_STORE_KEY,
  RECENT_DESTINATIONS_KEY,
  exportWithPreset,
  exportWithPrevious,
  recentDestinations,
  startExport,
} from "./exportRun";
import { clearResults, resultEntries } from "./resultLog";
import { loadStored, saveStored } from "./storage";

const picked = vi.hoisted(() => ({ folder: null as string | null, asked: [] as string[] }));
vi.mock("./native", () => ({
  chooseFolder: async (title: string) => {
    picked.asked.push(title);
    return picked.folder;
  },
}));

const catalog = {
  catalog_path: "/p/catalog.db",
  core_settings: { default_export_color_space: "srgb" },
} as unknown as CatalogStatus;

const report = (over: Partial<ExportReport> = {}): ExportReport => ({
  dest_dir: "/out",
  items: [
    {
      variant_id: 1,
      outcome: {
        status: "written",
        path: "/out/2026/2026-10-13/DSC01234.jpg",
        replaced: false,
        backend: "cpu",
        warnings: [],
        render_deps: null,
      },
    },
  ],
  written: 1,
  skipped: 0,
  failed: 0,
  cancelled: false,
  ...over,
});

let mock: MockBridge;
let jobState: JobState;
let jobReport: ExportReport;

/** 送った書き出しのコマンド。 */
const exportCommands = () =>
  mock.calls
    .filter((c) => c.command === "core_execute")
    .map((c) => c.args?.command as { type: string })
    .filter((c) => c.type === "export");
const revealed = () => mock.calls.filter((c) => c.command === "reveal_path").map((c) => c.args?.path);
const toasts = () => appStore.get().toasts.map((t) => t.message);
/** 書き出しの終わりの知らせ（結果の記録）を待つ。 */
const settle = async () => {
  await vi.waitFor(() => expect(resultEntries().length + revealed().length).toBeGreaterThan(0));
  await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  const data = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
  };
  picked.folder = null;
  picked.asked = [];
  jobState = "succeeded";
  jobReport = report();
  mock = new MockBridge();
  installBridge(mock);
  mock.responses.set("reveal_path", undefined);
  mock.responses.set("core_execute", (args?: Record<string, unknown>) => {
    const c = args?.command as { type: string; job_id?: number };
    if (c.type === "export") return { type: "job_started", job_id: 31 };
    if (c.type === "job") {
      return {
        type: "job",
        job_id: c.job_id,
        kind: "export",
        state: jobState,
        done: 1,
        total: 1,
        result: { type: "export", ...jobReport },
        error: null,
      };
    }
    return { type: "ok" };
  });
  clearResults();
  appStore.set({ catalog, catalogError: null, jobs: {}, toasts: [], dialog: null, mode: "grid" });
});

describe("書き出しの開始", () => {
  it("ジョブを始め、前回の設定と書き出し先を覚え、終わったら結果を知らせる", async () => {
    const form = {
      ...defaultExportForm("srgb"),
      destDir: "/out",
      subfolder: true,
      subfolderTemplate: "{year}/{year}-{month}-{day}",
    };
    await startExport([1, 2], form, "00000000000000e1");
    expect(exportCommands()).toEqual([
      expect.objectContaining({ variant_ids: [1, 2], dest_dir: "/out", subfolder: "{year}/{year}-{month}-{day}" }),
    ]);
    expect(appStore.get().jobs[31]?.label).toBe("書き出し: 2 件");
    expect(loadStored(EXPORT_STORE_KEY)).toEqual(savedExport(form, "srgb", "00000000000000e1"));
    expect(recentDestinations()).toEqual(["/out"]);
    await settle();
    expect(resultEntries()[0].message).toBe("書き出し: 1 枚を書き出しました");
    // 選んでいなければ、書き出したファイルの場所は表示しない。
    expect(revealed()).toEqual([]);
  });

  it("選んでいれば、書き出した後に、最初に書いたファイルの場所を表示する", async () => {
    await startExport([1], { ...defaultExportForm("srgb"), destDir: "/out", openFolder: true }, null);
    await settle();
    expect(revealed()).toEqual(["/out/2026/2026-10-13/DSC01234.jpg"]);
  });

  it("1 枚も書けなかったら、場所は表示しない", async () => {
    jobReport = report({
      items: [{ variant_id: 1, outcome: { status: "skipped", reason: "同じ名前のファイルがあります", existing: "/out/a.jpg" } }],
      written: 0,
      skipped: 1,
    });
    await startExport([1], { ...defaultExportForm("srgb"), destDir: "/out", openFolder: true }, null);
    await settle();
    expect(resultEntries()[0].message).toContain("1 枚は飛ばしました");
    expect(revealed()).toEqual([]);
  });

  it("入力に誤りがあれば始めない（前回の設定も変えない）", async () => {
    await expect(startExport([1], defaultExportForm("srgb"), null)).rejects.toThrow("書き出しの設定に誤りがあります");
    expect(exportCommands()).toEqual([]);
    expect(loadStored(EXPORT_STORE_KEY)).toBeNull();
    expect(recentDestinations()).toEqual([]);
  });
});

describe("前回と同じ設定で書き出す", () => {
  it("前回の設定・書き出し先・プリセットのまま、ダイアログを開かずに始める", async () => {
    const form = { ...defaultExportForm("srgb"), destDir: "/last", format: "png16" as const };
    saveStored(EXPORT_STORE_KEY, savedExport(form, "srgb", "00000000000000e1"));
    await exportWithPrevious([3, 4]);
    expect(appStore.get().dialog).toBeNull();
    expect(exportCommands()).toEqual([
      expect.objectContaining({ variant_ids: [3, 4], dest_dir: "/last", settings: expect.objectContaining({ format: "png16" }) }),
    ]);
    expect(toasts()).toContain("前回と同じ設定で書き出しています（2 件）");
    expect((loadStored(EXPORT_STORE_KEY) as { presetId: string }).presetId).toBe("00000000000000e1");
    await settle();
  });

  it("前回の設定がなければ、書き出しのダイアログを開く", async () => {
    await exportWithPrevious([3]);
    expect(appStore.get().dialog).toEqual({ kind: "export", variantIds: [3] });
    expect(exportCommands()).toEqual([]);
    expect(toasts()[0]).toContain("前回の書き出しの設定がまだない");
  });

  it("前回の設定のままでは書き出せなければ（書き出し先がないなど）、ダイアログを開く", async () => {
    saveStored(EXPORT_STORE_KEY, savedExport(defaultExportForm("srgb"), "srgb", null));
    await exportWithPrevious([3]);
    expect(appStore.get().dialog).toEqual({ kind: "export", variantIds: [3] });
    expect(exportCommands()).toEqual([]);
    expect(toasts()[0]).toContain("前回の設定のままでは書き出せない");
  });

  it("写真を選んでいなければ何もしない。始められなければ知らせる", async () => {
    await exportWithPrevious([]);
    expect(appStore.get().dialog).toBeNull();
    expect(toasts()).toEqual([]);
    saveStored(EXPORT_STORE_KEY, savedExport({ ...defaultExportForm("srgb"), destDir: "/last" }, "srgb", null));
    mock.responses.set("core_execute", () => {
      throw { kind: "invalid_input", message: "カタログが開いていません", user_actionable: true, retryable: false, hint: null };
    });
    await exportWithPrevious([3]);
    expect(toasts()[0]).toContain("書き出しを始められません");
  });
});

describe("プリセットで書き出す", () => {
  const [web] = mockExportPresets();

  it("プリセットの設定・書き出し先で始め、前回の設定として覚える", async () => {
    await exportWithPreset([5], web);
    expect(picked.asked).toEqual([]);
    expect(exportCommands()).toEqual([
      expect.objectContaining({
        variant_ids: [5],
        dest_dir: "/home/u/Pictures/web",
        file_naming: web.export!.file_naming,
        settings: expect.objectContaining({ format: { jpeg: { quality: 80 } }, size: { long_edge: 2048 } }),
      }),
    ]);
    expect(toasts()).toContain("プリセット「Web 用」で書き出しています（1 件）");
    // 次の「前回と同じ設定で書き出す」は、このプリセットの設定になる。
    const saved = loadStored(EXPORT_STORE_KEY);
    expect(restoreExportForm(saved, "srgb").destDir).toBe("/home/u/Pictures/web");
    expect((saved as { presetId: string }).presetId).toBe(web.id);
    expect(recentDestinations()).toEqual(["/home/u/Pictures/web"]);
    await settle();
  });

  it("書き出し先のないプリセットは、その場でフォルダを選ぶ（取り消したら何もしない）", async () => {
    const noDest: PresetInfo = { ...web, export: { ...web.export!, destination: null, subfolder: "{camera}" } };
    saveStored(RECENT_DESTINATIONS_KEY, ["/recent"]);
    await exportWithPreset([5], noDest);
    expect(picked.asked).toEqual(["「Web 用」の書き出し先のフォルダを選ぶ"]);
    expect(exportCommands()).toEqual([]);
    expect(toasts()).toEqual([]);
    picked.folder = "/picked";
    await exportWithPreset([5], noDest);
    expect(exportCommands()).toEqual([expect.objectContaining({ dest_dir: "/picked", subfolder: "{camera}" })]);
    expect(recentDestinations()).toEqual(["/picked", "/recent"]);
    await settle();
  });

  it("プリセットだけでは書き出せなければ、そのプリセットを選んだ状態でダイアログを開く", async () => {
    // 別の OS で作ったプリセット（コアが透かしのファイルのパスを空にする）。
    const foreign: PresetInfo = {
      ...web,
      export: {
        ...web.export!,
        export: { ...web.export!.export, watermark: { content: { image: { path: "" } }, size: 20 } },
      },
    };
    await exportWithPreset([5], foreign);
    expect(appStore.get().dialog).toEqual({ kind: "export", variantIds: [5], presetId: web.id });
    expect(exportCommands()).toEqual([]);
    expect(toasts()[0]).toContain("「Web 用」だけでは書き出せない");
    // 書き出し先のないプリセットで、その場で選んだフォルダは、ダイアログの書き出し先に引き継ぐ（前回の書き出し先に
    // 戻さない）。
    picked.folder = "/picked";
    await exportWithPreset([5], { ...foreign, export: { ...foreign.export!, destination: null } });
    expect(appStore.get().dialog).toEqual({ kind: "export", variantIds: [5], presetId: web.id, destDir: "/picked" });
    expect(exportCommands()).toEqual([]);
  });

  it("使えないプリセットは知らせるだけ", async () => {
    await exportWithPreset([5], { ...web, export: undefined, problem: "新しい版のアプリで作ったプリセットです" });
    expect(exportCommands()).toEqual([]);
    expect(toasts()).toEqual(["書き出しプリセット「Web 用」は使えません"]);
  });
});
