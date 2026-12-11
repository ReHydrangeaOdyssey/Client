import {assetPolicy} from "../../shared/io.js";

export function checkImportCandidate(source) {
  return assetPolicy("assetImportCandidate", source.name, source.size);
}

export function addImportName(names, name) {
  const key = name.toLowerCase();
  names.set(key, (names.get(key) ?? 0) + 1);
}

export function isUniqueImportName(names, name) {
  return names.get(name.toLowerCase()) === 1;
}
