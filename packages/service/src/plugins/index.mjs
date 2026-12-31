// Public entry point for Kiroshi's plugin package installation, trust, user grants,
// registry-free Agent package store, host operations, unified authenticated dispatcher,
// and unified JS/Wasm backend runner.
export { apiErrorHttpStatus, createOperationDispatcher } from "./dispatcher.mjs";
export { CONNECTIONS_FILE, createConnections, HostOperationConfigError } from "./connections.mjs";
export { createHostOperations } from "./host-operations.mjs";
export { PLUGIN_STATE_FILE } from "./state-store.mjs";
export {
  createAgentPackageStore,
  createPluginManager,
  GRANTS_FILE,
  PluginLifecycleError,
  PLUGINS_FILE,
} from "./manager.mjs";
export { createPluginRunner } from "./runner.mjs";
export { fetchPackageSource, PackageSourceError } from "./sources.mjs";
export {
  extractTarball,
  integrityFileKey,
  isExcludedLocalFile,
  packDirectoryToTarball,
  packTarball,
  readTarballEntries,
  sha512Integrity,
  verifyDirectoryMatchesEntries,
  verifyIntegrity,
} from "./tarball.mjs";
