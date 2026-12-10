import {rustCore} from "../../shared/rust-core.js";

export function buildQuestFieldNodes(actors, localNodes) {
  const parts = actors.flatMap(({instance_id, matrix, alpha}) =>
    localNodes(instance_id).map((node, index) => ({node, matrix, alpha, ref:`quest.${instance_id}.${index}`})));
  if (!parts.length) return [];
  const pairs = parts.map(({node, matrix}) => [matrix, node.matrix]);
  const opacities = Float64Array.from(parts.flatMap(({node, alpha}) => [node.tint ? node.tint[3] : 1, alpha]));
  const [matricesJson, opacity] = rustCore().quest_field_geometry(JSON.stringify([pairs]), opacities);
  const matrices = JSON.parse(matricesJson);
  return parts.map(({node, alpha, ref}, index) => {
    const [r, g, b] = node.tint ?? [1, 1, 1, 1];
    return {...node, ref, matrix:matrices[index],
      ...(alpha === 1 ? {} : {tint:[r, g, b, opacity[index]]}), interactive:false};
  });
}
