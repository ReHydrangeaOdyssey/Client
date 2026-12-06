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

ROOT = pathlib.Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
SCENE_NAME = re.compile(r"[a-z][a-z0-9_]*", re.ASCII)
ENTRY_SCENE = "title"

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
    if ENTRY_SCENE not in {item["scene_name"] for item in entries}:
        raise SceneInputError("BUILD_TITLE_MISSING", "タイトル画面のデータがありません。画面データのフォルダーに title.json を用意してください。")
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
    settings = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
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
    settings = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    if not isinstance(settings, dict) or set(settings) != {"schema_version", "release_id", "release_tag"}:
        raise ValueError("GameAssets source requires schema_version, release_id and release_tag")
    if type(settings["schema_version"]) is not int or settings["schema_version"] != 1:
        raise ValueError("Unsupported GameAssets source schema")
    if type(settings["release_id"]) is not int or not 0 < settings["release_id"] <= 9007199254740991:
        raise ValueError("GameAssets release_id must be a positive JavaScript-safe integer")
    if not isinstance(settings["release_tag"], str) or not settings["release_tag"]:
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


def static_manifest(identifier, files):
    entries = []
    for entry in files:
        path = entry["path"]
        scene = path.startswith("assets/scene/") and path not in {
            "assets/scene/title.json", "assets/scene/scene_index.json",
        }
        entries.append({**entry, "path": "./" + path, "required_for": "scene" if scene else "client"})
    return {"schema_version": 2, "client_build_id": identifier, "files": entries}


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
        existing = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client-version", help="Immutable version string for the Schema 2 static manifest")
    parser.add_argument("--scenes", type=pathlib.Path, default=ROOT / "assets" / "scene",
                        help="Scene source directory (default: Client/assets/scene)")
    parser.add_argument("--api-config", type=pathlib.Path,
                        help="Deployment API origins and request/stream budgets (optional)")
    parser.add_argument("--game-assets-config", type=pathlib.Path,
                        help="Fixed Release expectation source JSON (schema_version, release_id, release_tag)")
    parser.add_argument("--game-assets-manifest", type=pathlib.Path,
                        help="Expected file list from the configured Release (required with --game-assets-config)")
    parser.add_argument("--managed-assets-root", type=pathlib.Path, default=ROOT / "assets",
                        help="Explicitly listed redistributable data inputs; unlisted files are never copied")
    parser.add_argument("--dictionary-digests", type=pathlib.Path,
                        help="Expected SHA-256 list for the six Client-distributed dictionaries")
    parser.add_argument("--package-dictionaries", action="store_true",
                        help="Package the six fixed dictionary files without a digest list")
    parser.add_argument("--asset-source", choices=("submodule", "opfs"), default="opfs",
                        help="Read materials from browser OPFS (default), or serve test materials directly from assets")
    args = parser.parse_args()
    scratch = ExitStack()
    try:
        identifier = None if args.client_version is None else client_build_id(args.client_version)
        output = DIST if identifier is None else pathlib.Path(scratch.enter_context(
            tempfile.TemporaryDirectory(prefix="reorsg-build-", dir=ROOT)))
        configuration = runtime_configuration(args.api_config)
        configuration["local_asset_source"] = args.asset_source == "submodule"
        if (args.game_assets_config is None) != (args.game_assets_manifest is None):
            raise ValueError("--game-assets-config and --game-assets-manifest must be supplied together")
        managed = []
        if args.game_assets_config is not None:
            source = game_assets_configuration(args.game_assets_config)
            configuration["game_assets"] = True
            managed = managed_assets.prepare(args.game_assets_manifest, args.managed_assets_root,
                                             args.scenes, unique_object)
        if args.package_dictionaries or args.dictionary_digests is not None:
            managed.extend(managed_assets.prepare_dictionaries(
                args.dictionary_digests, args.managed_assets_root, unique_object))
        scenes(args.scenes, write=False)
        subprocess.run(["cargo", "build", "--offline", "--locked", "--release",
                        "--target", "wasm32-unknown-unknown"], cwd=ROOT, check=True)
        output.mkdir(exist_ok=True)
        # Old output is not implicitly removed; only current build files enter the manifest.
        web_root = ROOT / "web"
        web_files = sorted(path for path in web_root.rglob("*") if path.is_file())
        for path in web_files:
            target = output / path.relative_to(web_root)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
        if identifier is not None:
            index = output / "index.html"
            html = index.read_text(encoding="utf-8")
            marker = '<meta name="client-build-id" content="">'
            if html.count(marker) != 1:
                raise ValueError("Missing unique Client Build ID marker")
            index.write_text(html.replace(marker, marker.replace('content=""', f'content="{identifier}"')),
                             encoding="utf-8")
        shutil.copyfile(ROOT / "LICENSE", output / "LICENSE")
        subprocess.run(["wasm-bindgen", "--target", "web", "--no-typescript",
                        "--out-dir", str(output / "pkg"),
                        str(ROOT / "target/wasm32-unknown-unknown/release/reorsg_client.wasm")],
                       cwd=ROOT, check=True)
        entries = scenes(args.scenes, destination=output)
        managed_assets.write(managed, output)
        write_json("assets/scene/scene_index.json", {"scenes": entries}, output)
        write_json("runtime_config.json", configuration, output)
        paths = [path.relative_to(web_root).as_posix() for path in web_files]
        paths += ["LICENSE", "pkg/reorsg_client.js", "pkg/reorsg_client_bg.wasm",
                  "assets/scene/scene_index.json", "runtime_config.json"]
        paths += ["assets/scene/" + item["scene_name"] + ".json" for item in entries]
        if args.game_assets_config is not None:
            write_json("game_assets_source.json", source, output)
            paths.append("game_assets_source.json")
        manifest = [{"path": path, "size_bytes": (output / path).stat().st_size, "sha256": hashlib.sha256((output / path).read_bytes()).hexdigest()}
                    for path in sorted(paths)]
        if identifier is not None:
            candidate = static_manifest(identifier, manifest)
            marker = DIST / "static_manifest.json"
            existing = json.loads(marker.read_text(encoding="utf-8"), object_pairs_hook=unique_object) if marker.is_file() else None
            verify_existing_build(existing, candidate)
            reserve_build_identity(ROOT / ".build-history", args.client_version, candidate)
            write_json("static_manifest.json", candidate, output)
            replace_distribution(output, DIST, ROOT / ".build-history")
        else:
            version = hashlib.sha256(json.dumps(manifest, separators=(",", ":")).encode()).hexdigest()
            write_json("distribution.json", {"version": version, "files": manifest})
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
    print("Built dist. Start: python tools/serve_https.py", file=sys.stderr)
    return 0

if __name__ == "__main__":
    sys.exit(main())
