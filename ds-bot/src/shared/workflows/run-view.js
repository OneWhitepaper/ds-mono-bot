// Adapted from OpenMausBot shared/skill-burger/run-view.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
import { caseOf } from "./format.js";
export function runRows(workflow, steps) {
  let lastCase = "";
  return workflow.steps.map((step) => {
    const on = caseOf(step);
    const heading = on && `${on.decide}:${on.case}` !== lastCase ? on.case : void 0;
    lastCase = on ? `${on.decide}:${on.case}` : "";
    const got = steps.get(step.id);
    return {
      id: step.id,
      label: step.label,
      depth: on ? 1 : 0,
      ...heading ? { caseHeading: heading } : {},
      ...step.kind === "decide" && got?.case ? { chosen: got.case } : {},
      state: got?.state ?? "pending",
      ...got?.error ? { error: got.error } : {},
      ...got?.detail ? { detail: got.detail } : {}
    };
  });
}
