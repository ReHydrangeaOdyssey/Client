"""Prepare an immutable local dictionary generation without rebuilding Client."""
import argparse
import hashlib
import json
import pathlib
import re
import subprocess
import tempfile

from build import ROOT, unique_object, validate_publication_manifest
from managed_assets import dictionary_paths, validate_dictionary_names

EXTENSIONS = ("css", "exportjson", "hca", "html", "jpg", "js", "json", "plist", "png", "usm")
MANIFEST = "asset_dictionary_manifest.json"
MAX_SAFE_INTEGER = (1 << 53) - 1


def dictionary_input(repository, commit):
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("A fixed 40-character GameAssets commit SHA is required")
    for extension in EXTENSIONS:
        path = f"{extension}/assets_dict.json"
        raw = subprocess.check_output(["git", "-C", str(repository), "cat-file", "blob", f"{commit}:dict/{path}"])
        entries = validate_dictionary_names(raw, path, unique_object)
        dictionary_paths(entries)
        if any(set(entry) != {"path", "paths"} for entry in entries.values()):
            raise ValueError("Unexpected dictionary entry field: " + path)
        yield path, raw


def publish_dictionary(output, repository, commit, version):
    if not 1 <= version <= MAX_SAFE_INTEGER:
        raise ValueError("Dictionary version must be a positive safe integer")
    generations = output / "dictionaries"
    generations.mkdir(parents=True, exist_ok=True)
    latest = output / MANIFEST
    previous = json.loads(latest.read_bytes(), object_pairs_hook=unique_object) if latest.is_file() else None
    if previous is not None and version < previous["dictionary_version"]:
        raise ValueError("Dictionary version cannot decrease")
    files = list(dictionary_input(repository, commit))
    manifest = {
        "schema_version": 1,
        "dictionary_version": version,
        "dictionary_schema_version": 1,
        "source_commit_sha": commit,
        "files": [{"path":path, "size_bytes":len(raw), "sha256":hashlib.sha256(raw).hexdigest()}
                  for path, raw in files],
    }
    data = (json.dumps(manifest, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    if previous is not None and version == previous["dictionary_version"] and latest.read_bytes() != data:
        raise ValueError("Dictionary version already has a different manifest")
    destination = generations / str(version)
    with tempfile.TemporaryDirectory(prefix=".dictionary-publication-", dir=output) as folder:
        scratch = pathlib.Path(folder)
        staged = scratch / str(version)
        staged.mkdir()
        for path, raw in files:
            target = staged / path
            target.parent.mkdir()
            target.write_bytes(raw)
        (staged / MANIFEST).write_bytes(data)
        current_build = output / "static_manifest.json"
        if current_build.is_file():
            raw_build = current_build.read_bytes()
            build = json.loads(raw_build, object_pairs_hook=unique_object)
            identifier = build.get("client_build_id") if isinstance(build, dict) else None
            if type(identifier) is not int or not 1 <= identifier < 1 << 48:
                raise ValueError("Invalid published Client Build ID")
            fixed_build = output / "builds" / str(identifier) / current_build.name
            if fixed_build.read_bytes() != raw_build:
                raise ValueError("Latest and fixed Client Build manifests differ")
            validate_publication_manifest(fixed_build, staged)
        if destination.exists():
            if (destination / MANIFEST).read_bytes() != data or any(
                    (destination / path).read_bytes() != raw for path, raw in files):
                raise ValueError("Immutable dictionary version has different files")
        else:
            staged.rename(destination)
        candidate = scratch / MANIFEST
        candidate.write_bytes(data)
        candidate.replace(latest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=pathlib.Path)
    parser.add_argument("--game-assets", type=pathlib.Path, default=ROOT / "assets")
    parser.add_argument("--commit", required=True)
    parser.add_argument("--dictionary-version", required=True, type=int)
    args = parser.parse_args()
    try:
        publish_dictionary(args.output, args.game_assets, args.commit, args.dictionary_version)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"DICTIONARY_PUBLICATION_FAILED: {error}\n")


if __name__ == "__main__":
    main()
