import { describe, expect, it } from "vitest";

import { installBridge } from "../api/bridge";
import * as core from "../api/core";
import { MOCK_FONT_DIRS, MockBridge, mockExportPresets, mockPresetCommands, mockWatermarkCommands } from "../api/mock";
import type { ErrorInfo, ExportReport, JobInfo } from "../api/types";
import {
  DEFAULT_IMAGE_WATERMARK_SIZE,
  DEFAULT_SUBFOLDER_TEMPLATE,
  MAX_RECENT_DESTINATIONS,
  addRecentDestination,
  defaultExportForm,
  describeExportJob,
  describeExportPreset,
  describeExportReport,
  exportMenuPresets,
  firstExportedPath,
  formForPreset,
  formFromPreset,
  formMatchesPreset,
  parseIntInput,
  presetFromForm,
  requestFromForm,
  restoreExportForm,
  restoreExportPresetId,
  restoreRecentDestinations,
  savedExport,
  splitTemplateLevel,
  switchWatermarkKind,
  toExportSettings,
  toFileNaming,
  toSubfolder,
  validateExportForm,
  validateNaming,
  validateSubfolder,
  validateWatermark,
  videoNotice,
} from "./exportLogic";

const err = (kind: ErrorInfo["kind"], message: string): ErrorInfo => ({
  kind,
  message,
  user_actionable: true,
  retryable: false,
  hint: null,
});

describe("書き出しの入力", () => {
  it("既定は JPEG 品質 90・元の大きさ・GPS を削除・連番・キーワードを書く", () => {
    const f = { ...defaultExportForm("display_p3"), destDir: "/out" };
    expect(validateExportForm(f)).toEqual({});
    // genzo-model の export.rs の JSON の形と同じ。
    expect(JSON.stringify(toExportSettings(f))).toBe(
      '{"format":{"jpeg":{"quality":90}},"color_space":"display_p3","size":"original","remove_gps":true,"on_conflict":"sequence","remove_keywords":false,"resolution_ppi":72,"output_sharpening":null,"watermark":null,"videos":"copy"}',
    );
  });

  it("TIFF・PNG と長辺の指定", () => {
    const f = {
      ...defaultExportForm("srgb"),
      format: "png16" as const,
      sizeMode: "long_edge" as const,
      longEdge: "2048",
      removeGps: false,
      removeKeywords: true,
      onConflict: "skip" as const,
      destDir: "/out",
    };
    expect(JSON.stringify(toExportSettings(f))).toBe(
      '{"format":"png16","color_space":"srgb","size":{"long_edge":2048},"remove_gps":false,"on_conflict":"skip","remove_keywords":true,"resolution_ppi":72,"output_sharpening":null,"watermark":null,"videos":"copy"}',
    );
    expect(toExportSettings({ ...f, format: "tiff16" })?.format).toBe("tiff16");
    expect(toExportSettings({ ...f, format: "png8" })?.format).toBe("png8");
  });

  it("品質は 1〜100 の整数", () => {
    const base = { ...defaultExportForm("srgb"), destDir: "/out" };
    expect(validateExportForm({ ...base, quality: "1" })).toEqual({});
    expect(validateExportForm({ ...base, quality: "100" })).toEqual({});
    expect(validateExportForm({ ...base, quality: "0" }).quality).toBeDefined();
    expect(validateExportForm({ ...base, quality: "101" }).quality).toBeDefined();
    expect(validateExportForm({ ...base, quality: "9.5" }).quality).toBeDefined();
    expect(validateExportForm({ ...base, quality: "" }).quality).toBeDefined();
    expect(toExportSettings({ ...base, quality: "0" })).toBeNull();
    // JPEG 以外では品質を見ない。
    expect(validateExportForm({ ...base, format: "tiff16", quality: "0" })).toEqual({});
  });

  it("長辺は 1〜65535 の整数", () => {
    const base = { ...defaultExportForm("srgb"), destDir: "/out", sizeMode: "long_edge" as const };
    expect(validateExportForm({ ...base, longEdge: "1" })).toEqual({});
    expect(validateExportForm({ ...base, longEdge: "65535" })).toEqual({});
    expect(validateExportForm({ ...base, longEdge: "0" }).longEdge).toBeDefined();
    expect(validateExportForm({ ...base, longEdge: "65536" }).longEdge).toBeDefined();
    // 元の大きさのときは見ない。
    expect(validateExportForm({ ...base, sizeMode: "original", longEdge: "0" })).toEqual({});
  });

  it("書き出し先は必須", () => {
    expect(validateExportForm(defaultExportForm("srgb")).destDir).toBeDefined();
    expect(validateExportForm({ ...defaultExportForm("srgb"), destDir: "  " }).destDir).toBeDefined();
  });

  it("整数の入力は全角と桁区切りも読む", () => {
    expect(parseIntInput("２０４８")).toBe(2048);
    expect(parseIntInput("2,048")).toBe(2048);
    expect(parseIntInput(" 90 ")).toBe(90);
    expect(parseIntInput("-1")).toBeNull();
    expect(parseIntInput("1e3")).toBeNull();
  });
});

describe("前回の設定", () => {
  it("保存したものを戻す", () => {
    const f = { ...defaultExportForm("adobe_rgb"), format: "tiff16" as const, destDir: "/out" };
    const saved = JSON.parse(JSON.stringify(savedExport(f, "srgb")));
    expect(restoreExportForm(saved, "srgb")).toEqual(f);
  });

  it("既定の色空間を設定で変えていれば、新しい既定を使う", () => {
    const f = { ...defaultExportForm("adobe_rgb"), destDir: "/out" };
    const saved = savedExport(f, "srgb");
    expect(restoreExportForm(saved, "display_p3").colorSpace).toBe("display_p3");
    expect(restoreExportForm(saved, "display_p3").destDir).toBe("/out");
  });

  it("壊れた値は既定値", () => {
    expect(restoreExportForm(null, "srgb")).toEqual(defaultExportForm("srgb"));
    expect(restoreExportForm("x", "display_p3")).toEqual(defaultExportForm("display_p3"));
    const r = restoreExportForm(
      { v: 1, defaultColorSpace: "srgb", form: { format: "gif", removeGps: "yes", onConflict: "keep", quality: 80 } },
      "srgb",
    );
    expect(r.format).toBe("jpeg");
    expect(r.removeGps).toBe(true);
    // 保存した値にない項目（キーワードを書き出さない。v1 の organize-a で足した）は既定値。
    expect(r.removeKeywords).toBe(false);
    expect(r.onConflict).toBe("sequence");
    expect(r.quality).toBe("90");
  });
});

describe("ファイル名の規則と書き出しプリセット（EXP-02）", () => {
  const base = () => ({ ...defaultExportForm("srgb"), destDir: "/out" });

  it("ファイル名: 既定は元のファイル名。テンプレートを使うときだけ規則を渡す", () => {
    const f = base();
    expect(f.rename).toBe(false);
    expect(toFileNaming(f)).toBeNull();
    const named = { ...f, rename: true, template: "{date}-{seq}", sequenceStart: "７", sequenceDigits: 3 };
    expect(validateExportForm(named)).toEqual({});
    expect(toFileNaming(named)).toEqual({
      template: "{date}-{seq}",
      custom_text: "",
      sequence_start: 7,
      sequence_digits: 3,
    });
    expect(validateNaming({ ...named, template: " " })).toContain("テンプレート");
    expect(validateNaming({ ...named, customText: "a/b" })).toBe("任意の文字に「/」は使えません");
    expect(validateNaming({ ...named, sequenceStart: "-1" })).toContain("開始番号");
    expect(validateNaming({ ...named, sequenceDigits: 10 })).toBe("連番の桁数は 1〜9 です");
    expect(validateExportForm({ ...named, template: "" }).naming).toBeDefined();
    expect(toFileNaming({ ...named, template: "" })).toBeNull();
  });

  it("入力 → プリセット → 入力（書き出し先は選んだときだけ保存する）", () => {
    const f = {
      ...base(),
      format: "png16" as const,
      sizeMode: "long_edge" as const,
      longEdge: "1024",
      rename: true,
      template: "{name}-{text}",
      customText: "京都",
    };
    const p = presetFromForm(f, false);
    expect(p).toEqual({
      export: {
        format: "png16",
        color_space: "srgb",
        size: { long_edge: 1024 },
        remove_gps: true,
        on_conflict: "sequence",
        remove_keywords: false,
        resolution_ppi: 72,
        output_sharpening: null,
        watermark: null,
        videos: "copy",
      },
      destination: null,
      file_naming: { template: "{name}-{text}", custom_text: "京都", sequence_start: 1, sequence_digits: 4 },
      subfolder: null,
      open_folder: false,
    });
    expect(presetFromForm(f, true)?.destination).toBe("/out");
    expect(presetFromForm({ ...f, destDir: " " }, true)?.destination).toBeNull();
    expect(presetFromForm({ ...f, longEdge: "0" }, false)).toBeNull();
    // プリセットを選ぶと入力をその値にする（書き出し先がなければ今のまま）。
    const other = { ...defaultExportForm("display_p3"), destDir: "/今の場所" };
    const back = formFromPreset(p!, other);
    expect(back.format).toBe("png16");
    expect(back.longEdge).toBe("1024");
    expect(back.colorSpace).toBe("srgb");
    expect(back.destDir).toBe("/今の場所");
    expect(back.rename).toBe(true);
    expect(back.customText).toBe("京都");
    expect(formMatchesPreset(back, p!)).toBe(true);
    expect(formMatchesPreset({ ...back, quality: "50" }, p!)).toBe(true);
    expect(formMatchesPreset({ ...back, longEdge: "800" }, p!)).toBe(false);
    // JPEG の品質。名前の規則のないプリセットは元のファイル名にする。
    const jpeg = formFromPreset(
      {
        export: { ...p!.export, format: { jpeg: { quality: 72 } }, size: "original" },
        destination: "/web",
        file_naming: null,
      },
      back,
    );
    expect(jpeg.format).toBe("jpeg");
    expect(jpeg.quality).toBe("72");
    expect(jpeg.sizeMode).toBe("original");
    expect(jpeg.destDir).toBe("/web");
    expect(jpeg.rename).toBe(false);
    expect(describeExportPreset(p!)).toBe("PNG（16bit）・sRGB・長辺 1,024 px・GPS を削除・名前 {name}-{text}・書き出し先は選ぶ");
  });

  it("更新では、画面が知らない項目（新しい版のアプリが足した項目など）を残す", () => {
    const f = base();
    const known = presetFromForm(f, false)!;
    const future = {
      ...known,
      export: { ...known.export, future_option: { amount: "standard" } },
      future_top: { text: "©" },
    } as unknown as Parameters<typeof presetFromForm>[2];
    const updated = presetFromForm({ ...f, quality: "70" }, false, future) as unknown as Record<string, unknown>;
    expect(updated.future_top).toEqual({ text: "©" });
    expect((updated.export as Record<string, unknown>).future_option).toEqual({ amount: "standard" });
    expect((updated.export as Record<string, unknown>).format).toEqual({ jpeg: { quality: 70 } });
  });

  it("前回の設定: ファイル名の規則と選んだプリセットを戻す（前の版の保存には無いので既定）", () => {
    const f = { ...base(), rename: true, template: "{seq}", sequenceDigits: 2 };
    const saved = JSON.parse(JSON.stringify(savedExport(f, "srgb", "00000000000000e1")));
    expect(restoreExportForm(saved, "srgb")).toEqual(f);
    expect(restoreExportPresetId(saved)).toBe("00000000000000e1");
    const old = { v: 1, defaultColorSpace: "srgb", form: { format: "png8", destDir: "/o" } };
    const r = restoreExportForm(old, "srgb");
    expect(r.rename).toBe(false);
    expect(r.template).toBe("{name}");
    expect(r.sequenceDigits).toBe(4);
    expect(restoreExportPresetId(old)).toBeNull();
    expect(restoreExportPresetId(null)).toBeNull();
  });
});

describe("出力シャープ・透かし・解像度・動画（EXP-03・EXP-05）", () => {
  const base = () => ({ ...defaultExportForm("srgb"), destDir: "/out" });
  const textMark = () => ({
    ...base(),
    watermark: true,
    watermarkText: "© 2026 山田",
    watermarkFont: "/fonts/a.ttc",
    watermarkFontIndex: "1",
    watermarkColor: "#ff0000",
  });

  it("出力シャープと解像度を ExportSettings にする", () => {
    const s = toExportSettings({ ...base(), resolution: "300", sharpen: true, sharpenMedia: "matte_paper", sharpenAmount: "high" });
    expect(s?.resolution_ppi).toBe(300);
    expect(s?.output_sharpening).toEqual({ media: "matte_paper", amount: "high" });
    expect(toExportSettings({ ...base(), sharpen: false })?.output_sharpening).toBeNull();
    for (const bad of ["0", "1201", "7.5", ""]) {
      expect(validateExportForm({ ...base(), resolution: bad }).resolution).toBeDefined();
      expect(toExportSettings({ ...base(), resolution: bad })).toBeNull();
    }
  });

  it("文字の透かしは genzo-model の Watermark の JSON の形にする", () => {
    const s = toExportSettings(textMark());
    expect(JSON.stringify(s?.watermark)).toBe(
      '{"content":{"text":{"text":"© 2026 山田","font":"/fonts/a.ttc","font_index":1,"color":"#FF0000"}},"anchor":"bottom_right","size":4,"opacity":60,"margin":2}',
    );
    // 付けない・画像。
    expect(toExportSettings({ ...textMark(), watermark: false })?.watermark).toBeNull();
    const img = toExportSettings({ ...base(), watermark: true, watermarkKind: "image", watermarkImage: "/logo.png", watermarkSize: "20" });
    expect(img?.watermark?.content).toEqual({ image: { path: "/logo.png" } });
  });

  it("透かしの入力を確かめる（コアの Watermark::problem と同じ範囲）", () => {
    expect(validateWatermark(textMark())).toBeNull();
    const cases: [Partial<ReturnType<typeof textMark>>, string][] = [
      [{ watermarkText: " " }, "文字を入れて"],
      [{ watermarkText: "あ".repeat(201) }, "200 文字まで"],
      [{ watermarkText: "1\n2\n3\n4\n5\n6" }, "5 行まで"],
      [{ watermarkText: "a\tb" }, "制御文字"],
      [{ watermarkFont: "" }, "フォント"],
      [{ watermarkFontIndex: "256" }, "番号"],
      [{ watermarkColor: "red" }, "#RRGGBB"],
      [{ watermarkSize: "0" }, "大きさ"],
      [{ watermarkOpacity: "101" }, "不透明度"],
      [{ watermarkMargin: "26" }, "余白"],
      [{ watermarkKind: "image", watermarkImage: "" }, "画像"],
    ];
    for (const [patch, needle] of cases) {
      const f = { ...textMark(), ...patch };
      expect(validateWatermark(f)).toContain(needle);
      expect(validateExportForm(f).watermark).toBeDefined();
      expect(toExportSettings(f)).toBeNull();
    }
    // 最後の改行は行に数えない（コアの str::lines と同じ）。
    expect(validateWatermark({ ...textMark(), watermarkText: "1\n2\n3\n4\n5\n" })).toBeNull();
    // 付けないときは見ない。
    expect(validateWatermark({ ...textMark(), watermark: false, watermarkText: "" })).toBeNull();
  });

  it("透かしの種類を替えると、既定のままの大きさは新しい種類の既定にする", () => {
    const f = textMark();
    expect(switchWatermarkKind(f, "image").watermarkSize).toBe(String(DEFAULT_IMAGE_WATERMARK_SIZE));
    expect(switchWatermarkKind(switchWatermarkKind(f, "image"), "text").watermarkSize).toBe("4");
    expect(switchWatermarkKind({ ...f, watermarkSize: "7" }, "image").watermarkSize).toBe("7");
  });

  it("書き出しプリセットに保存して戻す（省略された項目は既定値として比べる）", () => {
    const f = { ...textMark(), sharpen: true, sharpenMedia: "glossy_paper" as const, resolution: "240", videos: false };
    const p = presetFromForm(f, false)!;
    expect(p.export.videos).toBe("skip");
    const back = formFromPreset(p, base());
    expect(back.watermark).toBe(true);
    expect(back.watermarkText).toBe("© 2026 山田");
    expect(back.watermarkFontIndex).toBe("1");
    expect(back.sharpenMedia).toBe("glossy_paper");
    expect(back.resolution).toBe("240");
    expect(back.videos).toBe(false);
    expect(formMatchesPreset(back, p)).toBe(true);
    expect(formMatchesPreset({ ...back, watermarkOpacity: "30" }, p)).toBe(false);
    // 古いプリセット（項目がない）は、出力シャープなし・透かしなし・72 ppi・動画をコピー。
    const old = { export: { format: { jpeg: { quality: 80 } }, color_space: "srgb", size: "original", remove_gps: false, on_conflict: "sequence" }, destination: null, file_naming: null } as const;
    const restored = formFromPreset(old as unknown as Parameters<typeof formFromPreset>[0], f);
    expect(restored.sharpen).toBe(false);
    expect(restored.watermark).toBe(false);
    expect(restored.resolution).toBe("72");
    expect(restored.videos).toBe(true);
    expect(formMatchesPreset(restored, old as unknown as Parameters<typeof formMatchesPreset>[1])).toBe(true);
    expect(describeExportPreset(p)).toContain("透かし「© 2026 山田」");
    expect(describeExportPreset(p)).toContain("出力シャープ 光沢紙・標準");
    expect(describeExportPreset(p)).toContain("動画は書き出さない");
  });

  it("別の OS で作ったプリセット（コアが書き出し先・フォントを外したもの）: 書き出し先は今のまま、フォントは選び直す", () => {
    const f = textMark();
    const p = presetFromForm(f, false)!;
    const mark = p.export.watermark!;
    const foreign = {
      ...p,
      destination: null,
      export: { ...p.export, watermark: { ...mark, content: { text: { ..."text" in mark.content ? mark.content.text : { text: "" }, font: "" } } } },
    } as unknown as Parameters<typeof formFromPreset>[0];
    const back = formFromPreset(foreign, { ...f, destDir: "/here" });
    expect(back.destDir).toBe("/here");
    expect(back.watermark).toBe(true);
    expect(back.watermarkFont).toBe("");
    expect(validateWatermark(back)).toBe("透かしの文字のフォントのファイルを選んでください");
  });

  it("前回の設定に戻す（前の版の保存には無いので既定）", () => {
    const f = { ...textMark(), sharpen: true, watermarkAnchor: "top_left" as const };
    expect(restoreExportForm(JSON.parse(JSON.stringify(savedExport(f, "srgb"))), "srgb")).toEqual(f);
    const old = restoreExportForm({ v: 1, defaultColorSpace: "srgb", form: { format: "png8", watermarkAnchor: "nowhere" } }, "srgb");
    expect(old.watermark).toBe(false);
    expect(old.watermarkAnchor).toBe("bottom_right");
    expect(old.videos).toBe(true);
  });

  it("動画の注意書き", () => {
    expect(videoNotice({ videos: true, removeGps: false }, 0)).toBeNull();
    expect(videoNotice({ videos: true, removeGps: false }, 2)?.text).toContain("動画 2 本は再エンコードせずに元のファイルのままコピー");
    const gps = videoNotice({ videos: true, removeGps: true }, 1);
    expect(gps?.level).toBe("warn");
    expect(gps?.text).toContain("位置情報");
    expect(videoNotice({ videos: false, removeGps: false }, 3)?.text).toContain("動画 3 本は書き出しません");
  });

  it("透かしの見本・フォントのフォルダのコマンドの形（api/core.ts と mock.ts）", async () => {
    const mock = new MockBridge();
    installBridge(mock);
    const { sent } = mockWatermarkCommands(mock);
    const mark = toExportSettings({ ...textMark(), watermarkText: "漢 A" })!.watermark!;
    const p = await core.watermarkPreview(mark, 300, 200);
    expect([p.width, p.height, p.mark_width]).toEqual([300, 200, 120]);
    expect(p.warnings).toEqual(["フォントにない文字があります: 漢"]);
    expect(p).not.toHaveProperty("type");
    expect(sent[0]).toEqual({ type: "watermark_preview", watermark: mark, width: 300, height: 200 });
    expect(await core.systemFontDirs()).toEqual(MOCK_FONT_DIRS);
    expect(sent[1]).toEqual({ type: "system_font_dirs" });
  });
});

describe("フォルダ分け（EXP-09）", () => {
  const base = () => ({ ...defaultExportForm("srgb"), destDir: "/out" });
  const sub = (template: string) => ({ ...base(), subfolder: true, subfolderTemplate: template });

  it("既定は分けない。オンにしたときだけテンプレートを渡す（前後の空白は除く）", () => {
    expect(base().subfolder).toBe(false);
    expect(base().subfolderTemplate).toBe(DEFAULT_SUBFOLDER_TEMPLATE);
    expect(toSubfolder(base())).toBeNull();
    expect(toSubfolder(sub(" {year}/{year}-{month}-{day} "))).toBe("{year}/{year}-{month}-{day}");
    // オフなら、テンプレートが誤っていても気にしない。
    expect(validateExportForm({ ...sub("../x"), subfolder: false })).toEqual({});
  });

  it("テンプレートを確かめる（コアの parse_subfolder と同じ規則）", () => {
    for (const ok of ["{year}-{month}-{day}", "納品/{camera}", "2026\\京都", "{date} {camera}", "a/b/c/d/e/f/g/h"]) {
      expect(validateSubfolder(sub(ok)), ok).toBeNull();
    }
    expect(validateSubfolder(sub("  "))).toContain("テンプレートを入れてください");
    expect(validateSubfolder(sub("/2026"))).toContain("名前のない階層");
    expect(validateSubfolder(sub("2026/"))).toContain("名前のない階層");
    expect(validateSubfolder(sub("a//b"))).toContain("名前のない階層");
    expect(validateSubfolder(sub("../外"))).toBe("「..」はフォルダの名前に使えません");
    expect(validateSubfolder(sub("a/./b"))).toBe("「.」はフォルダの名前に使えません");
    expect(validateSubfolder(sub("{seq}"))).toContain("「{seq}」はフォルダ分けには使えません");
    expect(validateSubfolder(sub("{name}"))).toContain("フォルダ分けには使えません");
    expect(validateSubfolder(sub("C:/photos"))).toBe("「:」はフォルダの名前に使えません");
    expect(validateSubfolder(sub("a/b/c/d/e/f/g/h/i"))).toBe("フォルダ分けは 8 階層までです");
    expect(validateSubfolder(sub("あ".repeat(201)))).toContain("200 文字まで");
    // `{{`・`}}` は波かっこそのもの（コアの parse_template と同じ）: 「{seq}」という名前のフォルダは作れる。
    expect(validateSubfolder(sub("{{seq}}"))).toBeNull();
    expect(validateSubfolder(sub("{{{year}}}/{{メモ}}"))).toBeNull();
    expect(toSubfolder(sub("{{seq}}"))).toBe("{{seq}}");
    expect(validateSubfolder(sub("{{{seq}}}"))).toContain("「{seq}」はフォルダ分けには使えません");
    expect(validateSubfolder(sub("{{a:b}}"))).toBe("「:」はフォルダの名前に使えません");
    expect(splitTemplateLevel("{{{year}}}-{ day }x{")).toEqual({ tokens: ["year", "day"], literal: "{}-x{" });
    // 誤りがあれば、書き出しの依頼もプリセットも作らない。
    expect(validateExportForm(sub("{seq}")).subfolder).toBeDefined();
    expect(toSubfolder(sub("{seq}"))).toBeNull();
    expect(requestFromForm(sub("{seq}"))).toBeNull();
    expect(presetFromForm(sub("{seq}"), false)).toBeNull();
  });

  it("書き出しプリセットに保存して戻す（前の版のプリセットには無いので、分けない）", () => {
    const f = { ...sub("{camera}/{year}"), openFolder: true };
    const p = presetFromForm(f, true)!;
    expect(p.subfolder).toBe("{camera}/{year}");
    expect(p.open_folder).toBe(true);
    expect(describeExportPreset(p)).toContain("書き出し先 /out・フォルダ分け {camera}/{year}・書き出した後に場所を表示");
    const back = formFromPreset(p, base());
    expect([back.subfolder, back.subfolderTemplate, back.openFolder]).toEqual([true, "{camera}/{year}", true]);
    expect(formMatchesPreset(back, p)).toBe(true);
    expect(formMatchesPreset({ ...back, subfolderTemplate: "{year}" }, p)).toBe(false);
    expect(formMatchesPreset({ ...back, subfolder: false }, p)).toBe(false);
    expect(formMatchesPreset({ ...back, openFolder: false }, p)).toBe(false);
    // 前の版のプリセット（項目がない）: 分けない・表示しない。テンプレートの入力欄は今の値のまま。
    const { subfolder: _s, open_folder: _o, ...old } = p;
    const fromOld = formFromPreset(old, { ...base(), subfolderTemplate: "今の値" });
    expect([fromOld.subfolder, fromOld.subfolderTemplate, fromOld.openFolder]).toEqual([false, "今の値", false]);
    expect(formMatchesPreset(fromOld, old)).toBe(true);
  });

  it("前回の設定に戻す（前の版の保存には無いので既定）", () => {
    const f = { ...sub("{year}"), openFolder: true };
    const r = restoreExportForm(JSON.parse(JSON.stringify(savedExport(f, "srgb"))), "srgb");
    expect(r).toEqual(f);
    const { subfolder: _s, subfolderTemplate: _t, openFolder: _o, ...old } = f;
    const fromOld = restoreExportForm({ v: 1, form: old, defaultColorSpace: "srgb" }, "srgb");
    expect([fromOld.subfolder, fromOld.subfolderTemplate, fromOld.openFolder]).toEqual([false, DEFAULT_SUBFOLDER_TEMPLATE, false]);
  });

  it("書き出し・名前の例のコマンドの形（フォルダ分けをするときだけ subfolder を送る）", async () => {
    const mock = new MockBridge();
    installBridge(mock);
    const { sent } = mockPresetCommands(mock);
    const format = { jpeg: { quality: 90 } };
    const plain = await core.exportNamePreview(null, format);
    expect(plain.examples[0].destination).toBe("DSC01234.jpg");
    expect(sent[0]).toEqual({ type: "export_name_preview", file_naming: null, format });
    const split = await core.exportNamePreview(null, format, "{year}/{year}-{month}-{day}");
    expect(split.examples[0].destination).toBe("2026/2026-10-13/DSC01234.jpg");
    expect(sent[1]).toEqual({ type: "export_name_preview", file_naming: null, subfolder: "{year}/{year}-{month}-{day}", format });
    expect((await core.exportNamePreview(null, format, "{seq}")).error).toContain("フォルダ分けのテンプレート");
    mock.responses.set("core_execute", () => ({ type: "job_started", job_id: 7 }));
    const settings = toExportSettings(base())!;
    expect(await core.exportVariants([1], settings, "/out")).toBe(7);
    expect(await core.exportVariants([1], settings, "/out", null, "{camera}")).toBe(7);
    const commands = mock.calls.filter((c) => c.command === "core_execute").map((c) => c.args?.command);
    expect(commands.slice(-2)).toEqual([
      { type: "export", variant_ids: [1], settings, dest_dir: "/out" },
      { type: "export", variant_ids: [1], settings, dest_dir: "/out", subfolder: "{camera}" },
    ]);
  });
});

describe("書き出しの使い勝手（EXP-10）", () => {
  const base = () => ({ ...defaultExportForm("srgb"), destDir: " /out " });

  it("入力から書き出しの依頼を作る（誤りがあれば作らない）", () => {
    const f = { ...base(), rename: true, template: "{date}-{seq}", subfolder: true, subfolderTemplate: "{year}", openFolder: true };
    expect(requestFromForm(f)).toEqual({
      settings: toExportSettings(f),
      destDir: "/out",
      naming: { template: "{date}-{seq}", custom_text: "", sequence_start: 1, sequence_digits: 4 },
      subfolder: "{year}",
      openFolder: true,
    });
    expect(requestFromForm(base())).toMatchObject({ naming: null, subfolder: null, openFolder: false });
    expect(requestFromForm({ ...base(), destDir: "" })).toBeNull();
    expect(requestFromForm({ ...base(), quality: "0" })).toBeNull();
    expect(requestFromForm({ ...base(), rename: true, template: "" })).toBeNull();
  });

  it("プリセットだけで書き出すときの入力（書き出し先のないプリセットは、選んだフォルダ）", () => {
    const [web] = mockExportPresets();
    const f = formForPreset(web.export!, "display_p3", null);
    expect(f.destDir).toBe("/home/u/Pictures/web");
    expect([f.format, f.quality, f.longEdge, f.colorSpace]).toEqual(["jpeg", "80", "2048", "srgb"]);
    expect(requestFromForm(f)).toMatchObject({ destDir: "/home/u/Pictures/web", subfolder: null, openFolder: false });
    const noDest = { ...web.export!, destination: null, subfolder: "{year}", open_folder: true };
    expect(requestFromForm(formForPreset(noDest, "srgb", null))).toBeNull();
    expect(requestFromForm(formForPreset(noDest, "srgb", "/picked"))).toMatchObject({
      destDir: "/picked",
      subfolder: "{year}",
      openFolder: true,
    });
    // 透かしのファイルを選び直す必要があるプリセット（別の OS で作った。コアがパスを空にする）は、依頼を作れない。
    const foreign = {
      ...web.export!,
      export: { ...web.export!.export, watermark: { content: { image: { path: "" } }, size: 20 } },
    };
    expect(requestFromForm(formForPreset(foreign, "srgb", null))).toBeNull();
  });

  it("最近使った書き出し先（新しい順。同じものは 1 つ。古いものから捨てる）", () => {
    expect(restoreRecentDestinations(null)).toEqual([]);
    expect(restoreRecentDestinations("x")).toEqual([]);
    expect(restoreRecentDestinations(["/a", 1, "", " /b/ ", "/a/", null])).toEqual(["/a", "/b"]);
    let list: string[] = [];
    list = addRecentDestination(list, "/out/web");
    list = addRecentDestination(list, "D:\\写真\\納品\\");
    list = addRecentDestination(list, " /out/web/ ");
    expect(list).toEqual(["/out/web", "D:\\写真\\納品"]);
    expect(addRecentDestination(list, "  ")).toEqual(list);
    // ドライブ・ルートそのものは末尾の区切りを残す。
    expect(addRecentDestination([], "C:\\")).toEqual(["C:\\"]);
    expect(addRecentDestination([], "/")).toEqual(["/"]);
    for (let i = 0; i < 12; i++) list = addRecentDestination(list, `/d${i}`);
    expect(list).toHaveLength(MAX_RECENT_DESTINATIONS);
    expect(list[0]).toBe("/d11");
    expect(list).not.toContain("/out/web");
  });

  it("すぐ書き出すメニューのプリセット（使えるものだけ。フォルダ → 名前の順）", () => {
    const [web] = mockExportPresets();
    const entries = exportMenuPresets([
      { ...web, id: "e2", name: "印刷", folder: "仕事", export: { ...web.export!, destination: null } },
      web,
      { ...web, id: "e3", name: "未来", export: undefined, problem: "新しい版のアプリで作ったプリセットです" },
    ]);
    expect(entries.map((e) => e.label)).toEqual(["プリセット: Web 用", "プリセット: 仕事 / 印刷（書き出し先を選ぶ）"]);
    expect(entries.map((e) => e.preset.id)).toEqual([web.id, "e2"]);
    expect(exportMenuPresets(null)).toEqual([]);
  });

  it("書き出した後に場所を表示するファイル（最初に書いた写真か、コピーした動画）", () => {
    const report = (items: ExportReport["items"]): ExportReport => ({
      dest_dir: "/out",
      items,
      written: 0,
      skipped: 0,
      failed: 0,
      cancelled: false,
    });
    expect(firstExportedPath(report([]))).toBeNull();
    expect(
      firstExportedPath(
        report([
          { variant_id: 1, outcome: { status: "skipped", reason: "x", existing: "/out/a.jpg" } },
          { variant_id: 2, outcome: { status: "failed", error: err("storage", "x") } },
          { variant_id: 3, outcome: { status: "copied", path: "/out/2026/v.mp4", bytes: 1, full_hash: "h", warnings: [] } },
          {
            variant_id: 4,
            outcome: { status: "written", path: "/out/2026/b.jpg", replaced: false, backend: "cpu", warnings: [], render_deps: null },
          },
        ]),
      ),
    ).toBe("/out/2026/v.mp4");
    expect(firstExportedPath(report([{ variant_id: 1, outcome: { status: "skipped", reason: "x", existing: null } }]))).toBeNull();
  });
});

describe("書き出しの結果", () => {
  const report = (over: Partial<ExportReport>): ExportReport => ({
    dest_dir: "/out",
    items: [],
    written: 0,
    skipped: 0,
    failed: 0,
    cancelled: false,
    ...over,
  });

  it("動画のコピーの数と警告", () => {
    const n = describeExportReport(
      report({
        written: 1,
        copied: 2,
        items: [
          { variant_id: 1, outcome: { status: "copied", path: "/out/V.mp4", bytes: 10, full_hash: "ab", warnings: ["動画は上書きしません（同じ名前のファイルがあるため、連番を付けました）"] } },
        ],
      }),
    );
    expect(n.level).toBe("success");
    expect(n.message).toBe("書き出し: 1 枚を書き出しました、動画 2 本をコピーしました");
    expect(n.detail).toContain("動画は上書きしません");
    expect(describeExportReport(report({ copied: 1 })).message).toBe("書き出し: 動画 1 本をコピーしました");
  });

  it("すべて書けたら成功", () => {
    const n = describeExportReport(report({ written: 3 }));
    expect(n.level).toBe("success");
    expect(n.message).toBe("書き出し: 3 枚を書き出しました");
    expect(n.detail).toContain("書き出し先: /out");
  });

  it("原本の保護・飛ばしの理由をまとめる", () => {
    const n = describeExportReport(
      report({
        written: 1,
        skipped: 2,
        failed: 2,
        items: [
          { variant_id: 1, outcome: { status: "failed", error: err("protected_destination", "原本です") } },
          { variant_id: 2, outcome: { status: "failed", error: err("protected_destination", "原本です") } },
          { variant_id: 3, outcome: { status: "skipped", reason: "同じ名前のファイルがあるため、書き出しませんでした", existing: "/out/a.jpg" } },
          { variant_id: 4, outcome: { status: "skipped", reason: "動画を書き出さない設定です", existing: null } },
        ],
      }),
    );
    expect(n.level).toBe("warning");
    expect(n.message).toBe("書き出し: 1 枚を書き出しました、2 枚は飛ばしました、2 枚は失敗しました");
    expect(n.detail).toContain("・原本と同じ場所・同じ名前（2 枚）");
    expect(n.detail).toContain("例: 原本と同じ場所・同じ名前になるため書き出しませんでした（原本は変更していません）");
    expect(n.detail).toContain("同じ名前のファイルがあるため、書き出しませんでした（1 枚）");
    expect(n.detail).toContain("連番");
  });

  it("失敗はエラーの種類ごとにまとめる（パスの違う文を別の理由にしない）", () => {
    const items: ExportReport["items"] = Array.from({ length: 300 }, (_, i) => ({
      variant_id: i + 1,
      outcome: {
        status: "failed" as const,
        error: {
          ...err("file_access", `ファイルにアクセスできません（/m/ext/IMG_${i}.ARW）: 見つかりません`),
          hint: "ドライブの接続・権限を確かめてください",
        },
      },
    }));
    items.push({ variant_id: 999, outcome: { status: "failed", error: err("storage", "空き容量が足りません") } });
    const n = describeExportReport(report({ failed: 301, items }));
    expect(n.detail?.split("\n")).toEqual([
      "失敗:",
      "・ファイルにアクセスできない（300 枚）",
      "　例: ファイルにアクセスできません（/m/ext/IMG_0.ARW）: 見つかりません",
      "　例: ファイルにアクセスできません（/m/ext/IMG_1.ARW）: 見つかりません",
      "　→ ドライブの接続・権限を確かめてください",
      "・空き容量・書き込みの問題（1 枚）",
      "　例: 空き容量が足りません",
      "書き出し先: /out",
    ]);
  });

  it("1 枚も書けなければエラー、取り消しは警告", () => {
    expect(
      describeExportReport(
        report({ failed: 1, items: [{ variant_id: 1, outcome: { status: "failed", error: err("storage", "容量不足") } }] }),
      ).level,
    ).toBe("error");
    const c = describeExportReport(report({ written: 2, cancelled: true }));
    expect(c.level).toBe("warning");
    expect(c.message).toBe("書き出しを取り消しました: 2 枚を書き出しました");
  });

  it("ジョブの失敗は二重に知らせない", () => {
    const info = (over: Partial<JobInfo>): JobInfo => ({
      job_id: 1,
      kind: "export",
      state: "succeeded",
      done: 1,
      total: 1,
      result: null,
      error: null,
      ...over,
    });
    expect(describeExportJob(info({ state: "failed" }))).toBeNull();
    expect(describeExportJob(info({ state: "cancelled" }))?.message).toBe("書き出しを取り消しました");
    expect(describeExportJob(info({ result: { type: "export", ...report({ written: 1 }) } }))?.level).toBe("success");
  });
});
