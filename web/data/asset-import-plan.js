import {assetPolicy, boundary, ok} from "../shared/io.js";
import {importCandidate} from "./asset-import-candidate.js";
import {importDirectFiles} from "./asset-import-controller.js";
import {addImportName, checkImportCandidate, isUniqueImportName} from "./asset-import-directory.js";

export function selectImportCandidates(sources, onExcluded) {
  const candidates = [];
  for (const source of sources) {
    const check = checkImportCandidate(source);
    if (!check.ok) throw new Error(check.error);
    if (check.value === null) candidates.push(source);
    else onExcluded(source, check.value);
  }
  return candidates;
}

export async function prioritizeImportCandidates(candidates, needed, candidatePaths) {
  if (!needed?.size) return candidates;
  const priority = [];
  const remaining = [];
  for (const source of candidates) {
    const paths = await candidatePaths(source);
    (paths.some(path => needed.has(path)) ? priority : remaining).push(source);
  }
  return [...priority, ...remaining];
}

export async function savePlannedImports(planned, {
  skipped, sourceKind, label, move, excludedCount, job, place, importFile, total,
  choosePendingAssignment, chooseImportOverwrite, onDirectStart, onDirectResult, onCandidateStart, onCandidateResult,
  priorityPaths, afterPriority,
}) {
  const signal = job.controller.signal;
  const direct = new Set(planned.filter(item => item.result.hash === undefined && !skipped.has(item)));
  const isPriority = item => priorityPaths?.size && !skipped.has(item) && item.result.paths?.some(path => {
    const key = assetPolicy("assetPathKey", path);
    return key.ok && priorityPaths.has(key.value);
  });
  const early = new Set(afterPriority ? planned.filter(item => isPriority(item) && !direct.has(item)) : []);
  const saveCandidate = async item => {
    const {source, result: plan} = item;
    signal.throwIfAborted();
    onCandidateStart(source);
    const attempt = skipped.has(item) ? ok(ok({status: "skipped"})) :
      await boundary(() => source.useFile(file => importCandidate(file, importFile, job, total, plan, {
        choosePendingAssignment, chooseImportOverwrite,
      })));
    const result = attempt.ok ? attempt.value : attempt;
    if (!result.ok && signal.aborted && result.code !== "ASSET_IMPORT_RECOVERY_REQUIRED") signal.throwIfAborted();
    return onCandidateResult(source, result);
  };
  for (const item of early) if (!await saveCandidate(item)) return;
  if (direct.size) {
    const priority = afterPriority ? [...direct].filter(isPriority) : [];
    const prior = new Set(priority);
    onDirectStart();
    await importDirectFiles({
      sourceKind, label, move, entries:[...priority, ...[...direct].filter(item => !prior.has(item))],
      excludedCount, signal, place, onResult:onDirectResult, priorityCount:priority.length, afterPriority,
    });
  } else await afterPriority?.();
  for (const item of planned) {
    if (direct.has(item) || early.has(item)) continue;
    if (!await saveCandidate(item)) break;
  }
}

export async function planImportCandidates(candidates, {plan, preflight, signal, progress, onFailure, chooseGroup}) {
  const planned = [];
  const names = new Map();
  for (const {name} of candidates) addImportName(names, name);
  for (const source of candidates) {
    signal.throwIfAborted();
    progress(`取込計画の確認中…\n${source.path}`);
    const attempt = await boundary(async () => {
      const match = isUniqueImportName(names, source.name) ? await preflight(source.name, source.size) : null;
      return match ?? source.useFile(file => plan(file));
    });
    if (!attempt.ok) {
      if (attempt.code !== "ASSET_IMPORT_RECOVERY_REQUIRED") signal.throwIfAborted();
      onFailure(source, attempt);
      if (stopImportAfter(attempt))
        return {planned, failure: attempt};
      continue;
    }
    signal.throwIfAborted();
    let result = attempt.value;
    if (result.status === "selection_required") {
      const group = await chooseGroup(source.name, result.groups);
      signal.throwIfAborted();
      if (group !== null)
        result = {...result, status: "matched", group, paths: result.groups[group]};
    }
    planned.push({source, result});
  }
  return {planned};
}

export function stopImportAfter(failure) {
  return failure.kind === "storage_full" ||
    ["ASSET_IMPORT_DICTIONARY_CHANGED", "ASSET_IMPORT_SOURCE_UNAVAILABLE", "ASSET_IMPORT_WORKER_STOPPED",
      "ASSET_IMPORT_RECOVERY_REQUIRED"].includes(failure.code);
}

export async function chooseConflictingSources(planned, signal, chooseSource) {
  const placements = new Map();
  for (const item of planned) {
    for (const path of item.result.paths ?? []) {
      const items = placements.get(path);
      if (items) items.push(item);
      else placements.set(path, [item]);
    }
  }
  const skipped = new Set();
  for (const [path, items] of placements) {
    signal.throwIfAborted();
    if (items.length < 2) continue;
    const conflicts = items.filter(item => !skipped.has(item));
    if (new Set(conflicts.map(item => item.result.hash)).size < 2) continue;
    const selected = await chooseSource(path, conflicts.map(item => ({
      path: `${item.source.path} → ${item.result.paths.join("、")}`,
      item,
    })));
    signal.throwIfAborted();
    const approvedHash = selected?.item.result.hash;
    for (const item of conflicts) if (item.result.hash !== approvedHash) skipped.add(item);
  }
  return skipped;
}
