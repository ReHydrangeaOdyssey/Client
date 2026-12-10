"""Build the offline WASM shell. Scene inputs must be real editor outputs."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import managed_assets
from publish_build import build_manifest, check_artifact_size, publication_version, publish_build

ROOT = pathlib.Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
SCENE_NAME = re.compile(r"[a-z][a-z0-9_]*", re.ASCII)
ENTRY_SCENE = "title"
INITIAL_PROGRESS_SCENE = "scene_downloading"
SCENE_INDEX = "assets/scene/scene_index.json"
RETIRED_IMPORT_MODULE = re.compile(
    r"data/(?:asset-(?:import|ready|repair|direct-placement)[\w-]*|pending-assets?[\w-]*"
    r"|asset-operation-(?:recovery|replacement)|asset-preferences|character-name-import)\.js",
    re.ASCII,
)

class SceneInputError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code

def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)


def scenes(source, *, write=True, destination=DIST):
    if not source.is_dir():
        raise SceneInputError("BUILD_SCENE_DIRECTORY_MISSING",
                              f"画面データのフォルダーが見つかりません。指定先を確認してください。\n対象：{source}")
    entries = []
    ids = set()
    target = destination / "assets" / "scene"
    pending = []
    mismatches = []
    for path in sorted(source.glob("*.json")):
        name = path.stem
        if name == "scene_index" or not SCENE_NAME.fullmatch(name):
            raise SceneInputError("BUILD_SCENE_FILENAME_INVALID", f"画面データのファイル名を確認してください。\n対象：{path.name}")
        raw = path.read_bytes()
        if len(raw) > 8_000_000:
            raise SceneInputError("BUILD_SCENE_TOO_LARGE", f"画面データのサイズが上限を超えています。\n対象：{path.name}")
        try:
            data = json.loads(raw, object_pairs_hook=unique_object)
        except ValueError as error:
            raise SceneInputError("BUILD_SCENE_JSON_INVALID", f"画面データを読み込めませんでした。JSONの内容を確認してください。\n対象：{path.name}") from error
        if (not isinstance(data, dict) or type(data.get("version")) is not int
                or data["version"] != 2 or data.get("scene") != name):
            mismatches.append(f"{path.name} (expected version=2, scene={name})")
            continue
        assets = data.get("assets")
        bgm = assets.get("bgm") if isinstance(assets, dict) else None
        if not isinstance(bgm, dict):
            raise SceneInputError(
                "BUILD_SCENE_BGM_INVALID",
                f"{path.name}: assets.bgm をJSONオブジェクトで指定してください。"
                "BGM指定がない場合は空のオブジェクト {} を指定してください。"
                "\nこの検査はScene JSONの設定が対象です。音源ファイルは不要です。",
            )
        # SceneID = big-endian integer of SHA-256(UTF-8(name))[0:6].
        scene_id = int.from_bytes(hashlib.sha256(name.encode("utf-8")).digest()[:6], "big")
        if scene_id == 0 or scene_id in ids:
            raise SceneInputError("BUILD_SCENE_ID_INVALID", f"画面データの識別子を確定できませんでした。\n対象：{path.name}")
        ids.add(scene_id)
        entries.append({"scene_id": scene_id, "scene_name": name})
        pending.append((path.name, raw))
    if mismatches:
        raise SceneInputError("BUILD_SCENE_METADATA_INVALID",
                              "画面データの名前またはバージョンが一致しません。\n対象：" + "、".join(mismatches))
    names = {item["scene_name"] for item in entries}
    if ENTRY_SCENE not in names:
        raise SceneInputError("BUILD_TITLE_MISSING", "タイトル画面のデータがありません。画面データのフォルダーに title.json を用意してください。")
    if INITIAL_PROGRESS_SCENE not in names:
        raise SceneInputError("BUILD_INITIAL_PROGRESS_SCENE_MISSING",
                              f"初回準備画面のデータがありません。画面データのフォルダーに {INITIAL_PROGRESS_SCENE}.json を用意してください。")
    if write:
        target.mkdir(parents=True, exist_ok=True)
        for name, raw in pending:
            (target / name).write_bytes(raw)
    return entries

def write_json(name, value, destination=DIST):
    (destination / name).parent.mkdir(parents=True, exist_ok=True)
    (destination / name).write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")),
                             encoding="utf-8")

def runtime_configuration(path):
    result = {"entry_scene": ENTRY_SCENE}
    if path is None:
        return result
    settings = read_json(path)
    origins = ("client_origin", "public_api_origin")
    limits = ("api_timeout_ms", "api_max_response_bytes", "api_max_frame_bytes")
    if not isinstance(settings, dict) or set(settings) != set(origins + limits):
        raise ValueError("API configuration requires exactly the two origins and three limits")
    for key in origins:
        value = settings[key]
        if not isinstance(value, str):
            raise ValueError(key + " must be an HTTPS origin")
        parsed = urllib.parse.urlsplit(value)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                or parsed.password is not None or parsed.path not in ("", "/")
                or parsed.query or parsed.fragment):
            raise ValueError(key + " must be an HTTPS origin")
        # Accessing port validates malformed or out-of-range port numbers.
        parsed.port
    for key in limits:
        if type(settings[key]) is not int or not 0 < settings[key] <= 9007199254740991:
            raise ValueError(key + " must be a positive JavaScript-safe integer")
    result.update(settings)
    return result


def game_assets_configuration(path):
    settings = read_json(path)
    if not isinstance(settings, dict) or set(settings) != {"schema_version", "commit_sha", "release_tag"}:
        raise ValueError("GameAssets source requires schema_version, commit_sha and release_tag")
    if type(settings["schema_version"]) is not int or settings["schema_version"] != 2:
        raise ValueError("Unsupported GameAssets source schema")
    if not isinstance(settings["commit_sha"], str) or not re.fullmatch("[0-9a-f]{40}", settings["commit_sha"]):
        raise ValueError("Invalid GameAssets commit_sha")
    if settings["release_tag"] is not None and (not isinstance(settings["release_tag"], str) or not settings["release_tag"]):
        raise ValueError("GameAssets release_tag must not be empty")
    return settings


def client_build_id(version):
    if not version:
        raise ValueError("Client version must not be empty")
    # Client Build ID = big-endian integer of SHA-256(UTF-8(version))[0:6].
    identifier = int.from_bytes(hashlib.sha256(version.encode("utf-8")).digest()[:6], "big")
    if identifier == 0:
        raise ValueError("Client Build ID must not be zero")
    return identifier


def static_file_entries(output, paths):
    entries = []
    for path in sorted(paths):
        target = output / path
        entries.append({
            "path": path,
            "size_bytes": target.stat().st_size,
            "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
        })
    return entries


def static_manifest(identifier, files):
    entries = []
    for entry in files:
        path = entry["path"]
        scene = path.startswith("assets/scene/") and path not in {
            "assets/scene/title.json", f"assets/scene/{INITIAL_PROGRESS_SCENE}.json", SCENE_INDEX,
        }
        required = "optional" if path == "asset_dictionary_sha256.json" else "scene" if scene else "client"
        entries.append({**entry, "path": "./" + path, "required_for": required})
    return {"schema_version": 2, "client_build_id": identifier, "files": entries}


def finalize_static_manifest(version, files, output):
    if version is None:
        # Derive the local test version from the output before inserting its own ID.
        version = "local-" + hashlib.sha256(json.dumps(files, separators=(",", ":")).encode()).hexdigest()
    identifier = client_build_id(version)
    index = output / "index.html"
    html = index.read_text(encoding="utf-8")
    placeholder = '<meta name="client-build-id" content="">'
    if html.count(placeholder) != 1:
        raise ValueError("Missing unique Client Build ID marker")
    page = html.replace(placeholder, f'<meta name="client-build-id" content="{identifier}">').encode("utf-8")
    index.write_bytes(page)
    next(entry for entry in files if entry["path"] == "index.html").update(
        size_bytes=len(page), sha256=hashlib.sha256(page).hexdigest())
    worker_entry = next((entry for entry in files if entry["path"] == "sw.js"), None)
    if worker_entry is not None:
        worker = output / "sw.js"
        script = worker.read_bytes()
        marker = b"const CLIENT_BUILD_ID = 0;"
        if script.count(marker) != 1:
            raise ValueError("Missing unique Service Worker Build ID marker")
        script = script.replace(marker, f"const CLIENT_BUILD_ID = {identifier};".encode("ascii"))
        worker.write_bytes(script)
        worker_entry.update(size_bytes=len(script), sha256=hashlib.sha256(script).hexdigest())
    return version, static_manifest(identifier, files)


def verify_existing_build(existing, candidate):
    if existing is None:
        return
    if existing["client_build_id"] == candidate["client_build_id"] and existing != candidate:
        raise ValueError("Client Build ID already identifies different static content")


def reserve_build_identity(history, version, candidate):
    history.mkdir(parents=True, exist_ok=True)
    path = history / f'{candidate["client_build_id"]}.json'
    record = {"client_version": version, "static_manifest": candidate}
    try:
        with path.open("x", encoding="utf-8") as stream:
            json.dump(record, stream, ensure_ascii=False, separators=(",", ":"))
    except FileExistsError:
        existing = read_json(path)
        if existing != record:
            raise ValueError("Client Build ID is already reserved for another version or content") from None


def replace_distribution(source, destination, history):
    backup = None
    if destination.exists():
        backup = pathlib.Path(tempfile.mkdtemp(prefix="previous-dist-", dir=history)) / "dist"
        destination.rename(backup)
    try:
        source.rename(destination)
    except OSError:
        if backup is not None:
            backup.rename(destination)
        raise


def stage_scenes(managed, extra_scenes, scene_source):
    for path, raw in managed:
        if (path.startswith("assets/scene/") and path.count("/") == 2
                and path.endswith(".json") and path != SCENE_INDEX):
            (scene_source / pathlib.PurePosixPath(path).name).write_bytes(raw)
    if extra_scenes is not None:
        scenes(extra_scenes, write=False)
        for path in extra_scenes.glob("*.json"):
            target = scene_source / path.name
            raw = path.read_bytes()
            if target.exists() and target.read_bytes() != raw:
                raise ValueError("Scene が GameAssets の固定コミットと一致しません: " + path.name)
            target.write_bytes(raw)
    scenes(scene_source, write=False)


def copy_web_files(web_root, output):
    paths = []
    for source in sorted(path for path in web_root.rglob("*") if path.is_file()):
        relative = source.relative_to(web_root)
        path = relative.as_posix()
        if RETIRED_IMPORT_MODULE.fullmatch(path):
            continue
        root, _, name = path.partition("/")
        if root.lower() == "assets" and managed_assets.local_collection_path(name):
            raise ValueError("Character collection files must be imported locally: " + path)
        target = output / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        if path != "config.cfg":
            paths.append(path)
    return paths


def validate_publication_manifest(path, dictionary=None):
    arguments = [str(path.resolve())]
    if dictionary is not None:
        arguments.append(str(dictionary.resolve()))
    subprocess.run(["cargo", "run", "--offline", "--locked", "--bin", "check-published-masters",
                    "--", "--build-manifest", *arguments], cwd=ROOT, check=True)


def published_dictionary_root(root):
    latest = root / "asset_dictionary_manifest.json"
    if not latest.is_file():
        raise ValueError("公開先に独立辞書の目録がありません。先に publish_dictionary.py で辞書世代を作成してください。")
    manifest = read_json(latest)
    version = manifest.get("dictionary_version") if isinstance(manifest, dict) else None
    if type(version) is not int or not 1 <= version < 1 << 53:
        raise ValueError("Invalid published dictionary version")
    fixed = root / "dictionaries" / str(version)
    if (fixed / latest.name).read_bytes() != latest.read_bytes():
        raise ValueError("Latest and fixed dictionary manifests differ")
    return fixed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client-version", help="Explicit immutable Client version (default: derive from output)")
    parser.add_argument("--publication-root", type=pathlib.Path,
                        help="Separate output directory for immutable Client generations")
    parser.add_argument("--character-fallback", type=pathlib.Path,
                        help="Explicit redistributable PNG for assets/fallback_assets/character.png")
    parser.add_argument("--scenes", type=pathlib.Path,
                        help="Additional Scene source directory (default: pinned GameAssets scenes)")
    parser.add_argument("--api-config", type=pathlib.Path,
                        help="Deployment API origins and request/stream budgets (optional)")
    parser.add_argument("--game-assets-config", type=pathlib.Path,
                        help="Optional Schema 2 metadata for the pinned GameAssets commit")
    parser.add_argument("--game-assets-manifest", type=pathlib.Path,
                        help="Explicit kind classifications for GameAssets files")
    parser.add_argument("--managed-assets-root", type=pathlib.Path, default=ROOT / "assets",
                        help="Local GameAssets repository containing the pinned commit")
    parser.add_argument("--dictionary-digests", type=pathlib.Path,
                        help="Expected SHA-256 list for the six Client-distributed dictionaries")
    args = parser.parse_args()
    if args.publication_root is not None:
        if args.publication_root.resolve() == DIST.resolve() or DIST.resolve() in args.publication_root.resolve().parents:
            parser.error("--publication-root must be outside dist")
    publication = args.publication_root is not None
    verify_release = publication or args.client_version is not None
    scratch = ExitStack()
    try:
        dictionary = published_dictionary_root(args.publication_root) if publication else None
        output = pathlib.Path(scratch.enter_context(
            tempfile.TemporaryDirectory(prefix="reorsg-build-", dir=ROOT)))
        configuration = runtime_configuration(args.api_config)
        declared = game_assets_configuration(args.game_assets_config) if args.game_assets_config else None
        source, managed, inventory, digests = managed_assets.prepare_repository(
            ROOT, args.managed_assets_root, args.game_assets_manifest,
            declared["release_tag"] if declared else None, unique_object)
        if args.character_fallback is not None:
            managed_assets.add_character_fallback(args.character_fallback, managed, inventory)
        if declared is not None and source != declared:
            raise ValueError("GameAssets source does not match the Client gitlink")
        if args.dictionary_digests is not None:
            supplied = managed_assets.dictionary_digests(args.dictionary_digests, unique_object)
            if supplied != {entry["path"]: entry["sha256"] for entry in digests["files"]}:
                raise ValueError("GameAssets dictionary digest list does not match the fixed commit")
        configuration["game_assets"] = True
        if not any(entry["path"] == managed_assets.CHARACTER_FALLBACK for entry in inventory["files"]):
            message = (
                f"必須のキャラクター代替画像 {managed_assets.CHARACTER_FALLBACK} がありません。"
                "固定GameAssetsに含めるか、--character-fallback で配布可能なPNGを指定してください。"
            )
            if verify_release:
                raise ValueError(message)
            print(f"起動復旧画面のみ確認できます。{message}", file=sys.stderr)
        scene_source = pathlib.Path(scratch.enter_context(
            tempfile.TemporaryDirectory(prefix="reorsg-scenes-", dir=ROOT)))
        stage_scenes(managed, args.scenes, scene_source)
        subprocess.run(["cargo", "build", "--offline", "--locked", "--release", "--lib",
                        "--target", "wasm32-unknown-unknown"], cwd=ROOT, check=True)
        output.mkdir(exist_ok=True)
        paths = copy_web_files(ROOT / "web", output)
        shutil.copyfile(ROOT / "LICENSE", output / "LICENSE")
        subprocess.run(["wasm-bindgen", "--target", "web", "--no-typescript",
                        "--out-dir", str(output / "pkg"),
                        str(ROOT / "target/wasm32-unknown-unknown/release/reorsg_client.wasm")],
                       cwd=ROOT, check=True)
        entries = scenes(scene_source, destination=output)
        write_json(SCENE_INDEX, {"scenes": entries}, output)
        managed_assets.write(managed, output)
        managed_assets.verify_publication(inventory, output)
        write_json("runtime_config.json", configuration, output)
        paths += ["LICENSE", "pkg/reorsg_client.js", "pkg/reorsg_client_bg.wasm",
                  SCENE_INDEX, "runtime_config.json"]
        paths += ["assets/scene/" + item["scene_name"] + ".json" for item in entries]
        for name, document in (("game_assets_source.json", source), ("game_assets_manifest.json", inventory),
                               ("asset_dictionary_sha256.json", digests)):
            write_json(name, document, output)
            paths.append(name)
        if verify_release:
            subprocess.run(["cargo", "run", "--offline", "--locked", "--bin", "check-published-masters",
                            "--", str(output)], cwd=ROOT, check=True)
        files = static_file_entries(output, paths)
        version = args.client_version
        if publication and version is None:
            version = publication_version(source["commit_sha"], files, inventory)
        version, candidate = finalize_static_manifest(version, files, output)
        history = ROOT / ".build-history"
        if verify_release:
            managed_paths = {item["path"] for item in inventory["files"]}
            if any("./assets/scene/" + item["scene_name"] + ".json" not in managed_paths for item in entries):
                raise ValueError("Published Scenes must be present in the fixed GameAssets commit.")
            generation = build_manifest(version, candidate["client_build_id"], source["commit_sha"], files, inventory)
        if publication:
            publish_build(args.publication_root, output, generation, validate_publication_manifest,
                          lambda path: validate_publication_manifest(path, dictionary),
                          lambda document: reserve_build_identity(history / "publications", version, document))
        else:
            if verify_release:
                release_manifest = output / "static_manifest.json"
                for entry in generation["files"]:
                    check_artifact_size(entry["path"], entry["size_bytes"])
                check_artifact_size("config.cfg", (output / "config.cfg").stat().st_size)
                write_json(release_manifest.name, generation, output)
                check_artifact_size(release_manifest.name, release_manifest.stat().st_size)
                validate_publication_manifest(release_manifest, output / "assets" / "dict")
            marker = DIST / "static_manifest.json"
            existing = read_json(marker) if marker.is_file() else None
            verify_existing_build(existing, candidate)
            reserve_build_identity(history, version, candidate)
            write_json("static_manifest.json", candidate, output)
            replace_distribution(output, DIST, history)
    except SceneInputError as error:
        print(f"{error}\nエラーコード：{error.code}", file=sys.stderr)
        if error.__cause__ is not None:
            print(f"詳細：{error.__cause__}", file=sys.stderr)
        return 1
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"テスト用ファイルを作成できませんでした。\nエラーコード：CLIENT_BUILD_FAILED\n詳細：{error}", file=sys.stderr)
        return 1
    finally:
        scratch.close()
    if publication:
        print(f"Published Build {version} to {args.publication_root}", file=sys.stderr)
    else:
        print("Built dist. Start: python tools/serve_https.py", file=sys.stderr)
    return 0

if __name__ == "__main__":
    sys.exit(main())
