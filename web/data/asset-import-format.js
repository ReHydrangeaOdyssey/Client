import {parsePlist} from "../graphics/plist.js";
import {rustCore} from "../shared/rust-core.js";
import {demuxUsm} from "../video/usm-demux.js";

export async function validateImportFormat(file, extension) {
  if (!file.size) throw new Error("空の素材は保存できません。");
  if (extension === "usm") {
    await demuxUsm(file);
    return;
  }
  if (extension === "png" || extension === "jpg") {
    const signature = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const mime = rustCore().image_mime(extension, signature);
    const image = await createImageBitmap(file.slice(0, file.size, mime));
    image.close();
    return;
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  switch (extension) {
    case "hca":
      rustCore().validate_hca_import(bytes);
      return;
    case "plist":
      parsePlist(bytes);
      return;
    case "ExportJson": {
      const result = JSON.parse(rustCore().parse_export_json(bytes));
      if (!result.ok) throw new Error(result.error);
      return;
    }
    default:
      throw new Error("未対応の素材形式です: " + extension);
  }
}
