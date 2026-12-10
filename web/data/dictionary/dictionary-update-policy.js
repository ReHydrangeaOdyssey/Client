import {assetPolicy, boundary, fail, fetchBytes, ok} from "../../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, guardedWrite, withLocks} from "../storage/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../storage/settings-file.js";

const overrideName = "config_cfg_override.yaml";
const operatorName = "operator_config.yaml";
const decoder = new TextDecoder("utf-8", {fatal:true});

function validated(method, text) {
  const result = assetPolicy(method, text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function readDictionaryPolicy() {
  const [operator, automatic] = await Promise.all([readSettingText(operatorName), readDictionaryUpdatePreference()]);
  return {
    operator:operator === null ? null : validated("operatorDictionarySettings", operator).update_asset_dictionary,
    automatic,
  };
}

export async function readDictionaryUpdatePreference() {
  const override = await readSettingText(overrideName);
  return override === null ? true : validated("dictionaryUpdateSettings", override).update_asset_dictionary ?? true;
}

export async function fetchDictionaryPolicy(signal) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const received = await fetchBytes("config.cfg", {updatePolicy:true, limit:limit.value, signal});
  if (!received.ok) return received;
  const decoded = await boundary(() => decoder.decode(received.value));
  if (!decoded.ok) return Object.assign(decoded, {path:received.path, diagnostic:"invalid_operator_policy"});
  const text = decoded.value;
  const parsed = assetPolicy("operatorDictionarySettings", text);
  if (!parsed.ok) return {...fail("運営の辞書更新設定が不正です。"), path:received.path,
    diagnostic:"invalid_operator_policy"};
  return ok({enabled:parsed.value.update_asset_dictionary, text});
}

export function saveOperatorPolicy(text, {locked = false} = {}) {
  const save = () => writeValidatedSetting(operatorName, "operator_config.pending.yaml", text,
    saved => validated("operatorDictionarySettings", saved));
  return locked ? save() : withLocks(ASSET_STORAGE_WRITE_LOCKS, save);
}

export function saveDictionaryUpdatePreference(automatic, epoch) {
  if (typeof automatic !== "boolean") throw new TypeError("Invalid dictionary update preference");
  return guardedWrite(epoch, async () => {
    await writeValidatedSetting(overrideName, "config_cfg_override.pending.yaml",
      `update_asset_dictionary: ${automatic}\n`, saved => validated("dictionaryUpdateSettings", saved));
    return ok(null);
  });
}
