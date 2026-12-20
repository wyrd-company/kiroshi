// Public entry point for Kiroshi's plugin package installation, trust, user grants,
// registry-free Agent package store, and unified JS/Wasm backend runner.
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
