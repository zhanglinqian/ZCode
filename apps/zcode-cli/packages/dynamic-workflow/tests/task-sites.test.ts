import { describe, expect, it } from "vitest";
import { compileWorkflowScript, createWorkflowProgram } from "../src/compiler/compile.js";
import { collectSites } from "../src/analysis/sites.js";
import { analyzeWorkflowScript } from "../src/analysis/analyze.js";
import { collectSitePhases } from "../src/analysis/site-phases.js";
import { lowerWorkflowScript } from "../src/lowering/index.js";

// 具名任务行（`task(name, status, detail?)`）的编译面：站点收集、facade 类型、降级，
// 以及词法出生阶段（sitePhases 认它——走查把 task 调用点的当时阶段记在 taskClaims 里）。

const taskScript = [
  'phase("A");',
  "const p = future(async () => {",
  '  task("macOS 构建", "running", "构建中");',
  "});",
  'phase("B");',
  "await p;",
  "return 1;",
].join("\n");

describe("task sites — 站点收集", () => {
  it("为 task 调用分配 per-kind id 并占全局 order，不挪动其他站点的 id", () => {
    const bare = [
      'const a = agent("a");',
      "const paths = await files.glob(\"*.ts\");",
      'report(paths);',
      "return 1;",
    ].join("\n");
    const withTask = [
      'const a = agent("a");',
      'task("macOS 构建", "queued");',
      "const paths = await files.glob(\"*.ts\");",
      'report(paths);',
      "return 1;",
    ].join("\n");
    const ids = (script: string): string[] => {
      const table = collectSites(createWorkflowProgram(script));
      return [
        ...table.actors,
        ...table.asks,
        ...table.reports,
        ...table.worldReads,
        ...table.tasks,
      ]
        .sort((left, right) => left.order - right.order)
        .map((site) => site.id);
    };
    expect(ids(withTask)).toEqual(["actor#1", "task#1", "world-read#1", "report#1"]);
    // task 自己的计数器独立：删掉它，其余站点的 id 逐字不变。
    expect(ids(bare)).toEqual(["actor#1", "world-read#1", "report#1"]);
  });

  it("facade 类型检查：闭集之外的 status 编译不过，合法调用零诊断", () => {
    expect(compileWorkflowScript('task("构建", "queued", "Mac");\nreturn 1;').ok).toBe(true);
    const bad = compileWorkflowScript('task("构建", "in-progress");\nreturn 1;');
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.some((diagnostic) => diagnostic.message.includes("in-progress"))).toBe(
      true,
    );
  });

  it("降级为 __host.task(siteId, name, status, detail) 并进 siteIds", () => {
    const result = lowerWorkflowScript('task("macOS 构建", "queued", "Mac");\nreturn 1;');
    expect(result.ok).toBe(true);
    expect(result.lowered?.siteIds).toEqual(["task#1"]);
    expect(result.lowered?.code).toContain('__host.task("task#1", "macOS 构建", "queued", "Mac")');
  });
});

describe("task sites — 词法出生阶段", () => {
  it("并发 future 里的 task 归它出生时的阶段（A），不归发射时刻的当前阶段（B）", () => {
    const analysis = analyzeWorkflowScript(taskScript);
    expect(analysis.ok).toBe(true);
    const table = collectSites(createWorkflowProgram(taskScript));
    expect(table.tasks.map((site) => site.id)).toEqual(["task#1"]);
    const phases = collectSitePhases(analysis.core!);
    expect(phases.get("task#1")).toBe("A");
    // task 不是一步：没有进 issue 事件流。
    expect(
      analysis.core?.trace.events.some((event) => event.at === "issue" && event.step === "task#1"),
    ).toBe(false);
  });

  it("被两个不同阶段调用的 helper 里的 task 不进表（引擎退回动态当前阶段）", () => {
    const script = [
      'function mark() { task("共享", "running"); }',
      'phase("A");',
      "mark();",
      'phase("B");',
      "mark();",
      "return 1;",
    ].join("\n");
    const analysis = analyzeWorkflowScript(script);
    expect(analysis.ok).toBe(true);
    const table = collectSites(createWorkflowProgram(script));
    expect(table.tasks.map((site) => site.id)).toEqual(["task#1"]);
    expect(collectSitePhases(analysis.core!).get("task#1")).toBeUndefined();
  });
});
