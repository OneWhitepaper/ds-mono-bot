// Adapted from OpenMausBot shared/tool-name.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
const SHELL_TOOL = "shell";
function nameIsCommand(name) {
  return /[\s/]/.test(name);
}
function toolIdentity(name) {
  return nameIsCommand(name) ? SHELL_TOOL : name;
}
export {
  SHELL_TOOL,
  nameIsCommand,
  toolIdentity
};
