import {multiplyBatch} from "../../graphics/sprite-animation.js";

export function buildQuestFieldNodes(actors, localNodes) {
  const parts = actors.flatMap(({instance_id, matrix, alpha}) =>
    localNodes(instance_id).map((node, index) => ({node, matrix, alpha, ref:`quest.${instance_id}.${index}`})));
  if (!parts.length) return [];
  const matrices = multiplyBatch(parts.map(({node, matrix}) => [matrix, node.matrix]));
  return parts.map(({node, alpha, ref}, index) => {
    const [r, g, b, opacity] = node.tint ?? [1, 1, 1, 1];
    // Effective opacity = local part opacity multiplied by the actor's opacity.
    return {...node, ref, matrix:matrices[index],
      ...(alpha === 1 ? {} : {tint:[r, g, b, opacity * alpha]}), interactive:false};
  });
}
