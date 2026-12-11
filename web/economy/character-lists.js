import {boundary, ok} from "../shared/io.js";
import {portraitRect} from "../graphics/scene-geometry.js";

export function characterLists(gameAssets, showError, current) {
  let session;
  const requests = new WeakMap();
  function isCurrent(active) {
    const source = gameAssets();
    return current() && session === active && source === active.source &&
      source.questCatalogRevision === active.revision && source.hasVerifiedCharacterMaster === active.hasMaster;
  }
  function reset() {
    if (session?.imageUrl) URL.revokeObjectURL(session.imageUrl);
    session = null;
  }
  function display(list, records, labels = null, imageUrl = null) {
    list.replaceChildren(...records.map(({character_id, owned_instance_id}) => {
      const item = document.createElement("li");
      if (imageUrl) {
        const image = document.createElement("img");
        image.src = imageUrl;
        image.alt = "";
        image.width = image.height = 40;
        image.loading = "lazy";
        item.append(image);
      }
      const label = labels?.get(character_id);
      item.append(`${label ?? `Character ID ${character_id}`}${labels && !label ? "（Master未収録）" : ""}・所持個体 ${owned_instance_id}`);
      return item;
    }));
  }
  async function presentation(active) {
    const [names, image] = await Promise.all([
      active.hasMaster ? boundary(() => active.source.characterChoices()) : ok(null),
      boundary(() => active.source.readCharacterFallbackImage()),
    ]);
    const result = image.ok ? image.value : image;
    const bitmap = result.ok ? result.value : null;
    let imageUrl = null;
    try {
      if (!isCurrent(active)) return null;
      if (!names.ok) showError(names.error, "キャラクター名を読み込めませんでした。", "CHARACTER_NAME_READ_FAILED");
      if (!result.ok) showError(result.error, "キャラクター画像を読み込めませんでした。", "CHARACTER_FALLBACK_LOAD_FAILED");
      if (bitmap) {
        const thumbnail = await boundary(async () => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 40;
          const rectangle = portraitRect(bitmap, canvas.width);
          if (!rectangle.ok) throw new Error(rectangle.error);
          canvas.getContext("2d").drawImage(bitmap, ...rectangle.value);
          const blob = await new Promise(resolve => canvas.toBlob(resolve));
          if (!blob) throw new Error("キャラクター画像を生成できませんでした。");
          return isCurrent(active) ? URL.createObjectURL(blob) : null;
        });
        if (thumbnail.ok) {
          if (isCurrent(active)) active.imageUrl = imageUrl = thumbnail.value;
          else if (thumbnail.value) URL.revokeObjectURL(thumbnail.value);
        }
        else if (isCurrent(active)) showError(thumbnail.error, "キャラクター画像を表示できませんでした。", "CHARACTER_FALLBACK_LOAD_FAILED");
      }
      return {labels:names.ok && names.value ? new Map(names.value.map(entry => [entry.character_id, entry.label])) : null, imageUrl};
    } finally { bitmap?.close(); }
  }
  return {
    clear(list) { requests.delete(list); list.replaceChildren(); },
    render(list, records) {
      const request = Symbol();
      requests.set(list, request);
      display(list, records);
      if (!records.length) return;
      const source = gameAssets();
      const revision = source.questCatalogRevision;
      const hasMaster = source.hasVerifiedCharacterMaster;
      if (session && (session.source !== source || session.revision !== revision || session.hasMaster !== hasMaster)) reset();
      const active = session ??= {source, revision, hasMaster};
      active.ready ??= presentation(active);
      void active.ready.then(result => {
        if (result && isCurrent(active) && requests.get(list) === request)
          display(list, records, result.labels, result.imageUrl);
      }).catch(error => {
        if (isCurrent(active)) showError(error.message, "キャラクター画像を表示できませんでした。", "CHARACTER_FALLBACK_LOAD_FAILED");
      });
    },
    reset,
  };
}
