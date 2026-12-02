// Adapted from OpenMausBot packages/phone-protocol/src/own-apps.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
const OWN_APPS_SERVER = "own_apps";
const isConnectedAppsServer = (server) => server === "composio" || server === OWN_APPS_SERVER;
export {
  OWN_APPS_SERVER,
  isConnectedAppsServer
};
