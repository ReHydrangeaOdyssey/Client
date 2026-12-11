import {assetPolicy} from "../../shared/io.js";

export const INITIAL_PROGRESS_SCENE = "assets/scene/scene_downloading.json";
export const SCENE_INDEX = "assets/scene/scene_index.json";

export function distributionDownloadPlan(files, initial) {
  const plan = assetPolicy("distributionDownloadPlan",
    files.map(entry => [entry.path, entry.size_bytes]), initial);
  if (!plan.ok) throw new Error(plan.error);
  return {totalBytes:plan.value.totalBytes, order:plan.value.order ?? files.keys()};
}

export function isOptionalScene(path) {
  const optional = assetPolicy("optionalDistributionScene", path);
  if (!optional.ok) throw new Error(optional.error);
  return optional.value;
}
