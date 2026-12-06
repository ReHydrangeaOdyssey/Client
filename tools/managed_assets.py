"""Package only explicitly listed Client data after checking Release expectations."""
import hashlib
import json
import pathlib
import re

MAX_SAFE = 9007199254740991
DICTIONARY_PATHS = {f"{ext}/assets_dict.json" for ext in
                    ("png", "jpg", "hca", "usm", "plist", "exportjson")}


def dictionary_digests(expected_path, unique_object):
    expected = json.loads(expected_path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    if not isinstance(expected, dict) or set(expected) != {"files"} or not isinstance(expected["files"], list):
        raise ValueError("Invalid dictionary digest list")
    digests = {}
    for entry in expected["files"]:
        if not isinstance(entry, dict) or set(entry) != {"path", "sha256"}:
            raise ValueError("Invalid dictionary digest entry")
        path, sha256 = entry["path"], entry["sha256"]
        if (not isinstance(path, str) or path not in DICTIONARY_PATHS or path in digests
                or not isinstance(sha256, str) or not re.fullmatch("[0-9a-f]{64}", sha256)):
            raise ValueError("Invalid or duplicate dictionary digest")
        digests[path] = sha256
    if set(digests) != DICTIONARY_PATHS:
        raise ValueError("Dictionary digest list must cover all six dictionaries")
    return digests


def prepare_dictionaries(expected_path, root, unique_object):
    digests = dictionary_digests(expected_path, unique_object) if expected_path is not None else None
    source_root = (root / "dict").resolve()
    files = []
    for path in sorted(DICTIONARY_PATHS):
        source = (source_root / path).resolve()
        if not source.is_relative_to(source_root):
            raise ValueError("Dictionary source escapes dictionary root")
        raw = source.read_bytes()
        if digests is not None and hashlib.sha256(raw).hexdigest() != digests[path]:
            raise ValueError("Dictionary SHA-256 mismatch: " + path)
        entries = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
        extension = path.split("/")[0]
        names = set()
        if not isinstance(entries, dict):
            raise ValueError("Invalid dictionary object: " + path)
        for name in entries:
            if not re.fullmatch(r"[A-Za-z0-9_()\-]+\." + extension, name, re.IGNORECASE | re.ASCII):
                raise ValueError(f"Invalid dictionary asset name in {path}: {name}")
            key = name.lower()
            if key in names:
                raise ValueError(f"Duplicate dictionary asset name in {path}: {name}")
            names.add(key)
        files.append(("assets/dict/" + path, raw))
    return files


def allowed_path(kind, path):
    reserved = {
        "data/character/character_quest_display.json": "character_quest_display_json",
        "data/skill/skill_quest_display.json": "skill_quest_display_json",
    }
    expected = "quest_metadata_json" if path.startswith("data/quest_metadata/") else reserved.get(path)
    if expected is not None and kind != expected:
        return False
    masters = {name + "_csv": f"data/{name}/{name}_master.csv"
               for name in ("character", "skill", "ability", "tactics")}
    masters["formation_csv"] = "data/formation/formation.csv"
    if kind in masters:
        return path == masters[kind]
    if kind == "offline_item_csv":
        return path.startswith("data/") and path.endswith(".csv")
    if kind == "scene_json":
        return re.fullmatch(r"scene/[a-z][a-z0-9_]*\.json", path) and path != "scene/scene_index.json"
    if kind == "fallback_asset":
        return path.startswith("fallback_assets/") and path.endswith((".png", ".jpg"))
    if kind == "quest_json":
        return re.fullmatch(r"quest/(0|[1-9][0-9]*)\.json", path)
    if kind == "gacha_json":
        return re.fullmatch(r"gacha/gacha_(rare|normal)_(0|[1-9][0-9]*)\.json", path)
    if kind == "quest_metadata_json":
        match = re.fullmatch(r"data/quest_metadata/(0|[1-9][0-9]{0,9})\.json", path)
        return match is not None and int(match[1]) <= 4294967295
    if kind in ("character_quest_display_json", "skill_quest_display_json"):
        domain = kind.split("_", 1)[0]
        return path == f"data/{domain}/{domain}_quest_display.json"
    if kind == "quest_rewards_json":
        return path.endswith(".json") and not path.startswith(("scene/", "master_data/", "fallback_assets/"))
    if kind == "display_dictionary":
        return path.endswith(".json") and not path.startswith(("scene/", "data/", "quest/", "gacha/", "fallback_assets/", "dict/"))
    return False


def prepare(manifest_path, root, scenes, unique_object):
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    if (not isinstance(manifest, dict) or set(manifest) != {"schema_version", "files"}
            or type(manifest["schema_version"]) is not int or manifest["schema_version"] != 1
            or not isinstance(manifest["files"], list) or not manifest["files"]):
        raise ValueError("Invalid managed data manifest")
    result, previous, masters = [], "", set()
    for entry in manifest["files"]:
        if not isinstance(entry, dict) or set(entry) != {"path", "kind", "size_bytes", "sha256"}:
            raise ValueError("Invalid managed data entry")
        path, kind = entry["path"], entry["kind"]
        if (not isinstance(path, str) or not path.startswith("./assets/") or path <= previous
                or any(ord(c) < 32 or ord(c) == 127 or c in "\\:%?#" for c in path)
                or any(p in ("", ".", "..") for p in path[2:].split("/"))
                or not isinstance(kind, str) or not allowed_path(kind, path[9:])):
            raise ValueError("Invalid managed data path/kind/order")
        previous = path
        if kind.endswith("_csv"):
            if kind in masters:
                raise ValueError("Duplicate managed CSV kind")
            masters.add(kind)
        if (type(entry["size_bytes"]) is not int or not 0 < entry["size_bytes"] <= MAX_SAFE
                or not isinstance(entry["sha256"], str) or not re.fullmatch("[0-9a-f]{64}", entry["sha256"])):
            raise ValueError("Invalid managed data size/hash")
        source_root = scenes.resolve() if kind == "scene_json" else root.resolve()
        relative = path.removeprefix("./assets/scene/") if kind == "scene_json" else path[9:]
        source = (source_root / relative).resolve()
        if not source.is_relative_to(source_root):
            raise ValueError("Managed data source escapes input root")
        raw = source.read_bytes()
        if len(raw) != entry["size_bytes"] or hashlib.sha256(raw).hexdigest() != entry["sha256"]:
            raise ValueError("Managed data size/hash mismatch: " + path)
        result.append((path[2:], raw))
    return result


def write(files, destination):
    for path, raw in files:
        target = destination / pathlib.PurePosixPath(path)
        if not target.resolve().is_relative_to(destination.resolve()):
            raise ValueError("Managed data output escapes distribution root")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
