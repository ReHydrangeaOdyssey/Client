import {readOpfsFile} from "../shared/io.js";

let selectedBuild = null;

export function selectClientBuild(build) { selectedBuild = build; }
export function selectedClientBuild() { return selectedBuild; }

export function buildStorageParts(id, path) {
  const parts = path.split("/");
  return parts[0] === "assets" ? ["assets", ".versions", String(id), ...parts.slice(1)]
    : ["game", "versions", String(id), ...parts];
}

export function openBuildFile(id, path) {
  return readOpfsFile(buildStorageParts(id, path));
}
