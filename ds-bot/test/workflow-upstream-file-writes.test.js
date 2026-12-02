// Behavioral assertions adapted from OpenMausBot shared/skill-burger/file-writes.test.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
import { describe } from "node:test";
import { expect, it } from "./fixtures/workflow-upstream-expect.js";
import { draftWorkflow } from "../src/shared/workflows/draft.js";
import { workflowSchema } from "../src/shared/workflows/format.js";
import { burgerLayers } from "../src/shared/workflows/layers.js";
let sequence = 0;
const ask = { id: "ask", role: "user", kind: "text", text: "Prepare the reports" };
const tool = (name, input) => ({
  id: `m${++sequence}`,
  role: "bot",
  kind: "activity",
  tool: { name, ok: true, input: JSON.stringify(input) }
});
const write = (path, content) => tool("Write", { file_path: path, content });
const shell = (command, cwd) => tool("Bash", { command, ...cwd ? { cwd } : {} });
const runs = (commands) => draftWorkflow([ask, ...commands.map((command) => shell(command))]).workflow.steps.map((step) => step.kind === "shell" && step.run);
describe("file writes in a saved workflow", () => {
  it.each([
    ["/reports/north/summary.md", "/reports/south/summary.md"],
    ["C:\\reports\\north\\summary.md", "C:\\reports\\south\\summary.md"]
  ])("keeps both files when %s and %s have the same basename", (north, south) => {
    const draft = draftWorkflow([ask, write(north, "North totals"), write(south, "South totals")]);
    expect(draft).not.toBeNull();
    expect(draft.workflow.steps.map((step) => step.kind === "file" && step.path)).toEqual([north, south]);
    expect(workflowSchema.safeParse(draft.workflow).success).toBe(true);
  });
  it("keeps redirects to different directories and quoted filenames", () => {
    const commands = [
      "printf north > north/report.csv",
      "printf south > south/report.csv",
      'printf detail > "north detailed.csv"',
      'printf summary > "north summary.csv"'
    ];
    expect(runs(commands)).toEqual(commands);
  });
  it("keeps relative output paths in different working directories", () => {
    const draft = draftWorkflow([
      ask,
      shell("printf north > report.csv", "/reports/north"),
      shell("printf south > report.csv", "/reports/south")
    ]);
    expect(draft).not.toBeNull();
    expect(draft.workflow.steps.map((step) => step.kind === "shell" && step.cwd)).toEqual(["/reports/north", "/reports/south"]);
  });
  it("keeps the same filename written after moving into different folders", () => {
    const commands = ["cd north && printf north > report.csv", "cd south && printf south > report.csv"];
    expect(runs(commands)).toEqual(commands);
  });
  it("keeps an output written on different computers", () => {
    const command = "python make_report.py > report.csv";
    const layers = burgerLayers([
      ask,
      shell(command),
      tool("mcp__computer__exec", { command }),
      tool("mcp__localComputer__exec", { command })
    ]);
    expect(layers.map((layer) => layer.where)).toEqual(["bot", "vm", "yourComputer"]);
    expect(layers.every((layer) => layer.tries === void 0)).toBe(true);
  });
  it("keeps the CSV header and every append before copying the finished report", () => {
    const commands = [
      "printf 'name,score\\n' > report.csv",
      "printf 'Ada,10\\n' >> report.csv",
      "printf 'Bob,20\\n' >> report.csv",
      "cp report.csv backup.csv"
    ];
    const draft = draftWorkflow([ask, ...commands.map((command) => shell(command))]);
    expect(draft.workflow.steps.map((step) => step.kind === "shell" && step.run)).toEqual(commands);
    expect(draft.layers.every((layer) => layer.tries === void 0)).toBe(true);
  });
  it("keeps a write, an append and a later rewrite of one file in order", () => {
    const commands = ["printf header > log.txt", "printf row >> log.txt", "printf fresh > log.txt"];
    expect(runs(commands)).toEqual(commands);
  });
  it("still keeps only the last try when the same full path is written again", () => {
    const layers = burgerLayers([
      ask,
      write("/reports/summary.md", "Draft"),
      shell("printf draft > ./out/../report.csv", "/reports"),
      write("/reports/summary.md", "Finished"),
      shell("printf finished > /reports/report.csv")
    ]);
    expect(layers.map((layer) => [layer.args, layer.tries])).toEqual([
      [{ path: "/reports/summary.md", content: "Finished" }, 1],
      [{ command: "printf finished > /reports/report.csv" }, 1]
    ]);
  });
});
