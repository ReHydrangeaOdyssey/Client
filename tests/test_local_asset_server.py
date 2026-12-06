"""Local asset routing checks using synthetic paths, never the GameAssets submodule."""
import importlib.util
import hashlib
import json
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "serve_https", pathlib.Path(__file__).resolve().parents[1] / "tools" / "serve_https.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
data_spec = importlib.util.spec_from_file_location(
    "managed_assets", pathlib.Path(__file__).resolve().parents[1] / "tools" / "managed_assets.py")
managed = importlib.util.module_from_spec(data_spec)
data_spec.loader.exec_module(managed)
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
import build


class AssetRouting(unittest.TestCase):
    def test_server_requires_the_manifest_selected_by_the_served_index(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            index = root / "index.html"
            index.write_text('<meta name="client-build-id" content="">', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Client Build ID"):
                server.required_distribution_manifest(root)
            raw = index.read_bytes()
            version, manifest = build.finalize_static_manifest(
                None, [{"path":"index.html", "size_bytes":len(raw), "sha256":hashlib.sha256(raw).hexdigest()}], root)
            self.assertEqual(manifest["client_build_id"], build.client_build_id(version))
            self.assertEqual(manifest["files"][0]["sha256"], hashlib.sha256(index.read_bytes()).hexdigest())
            with self.assertRaisesRegex(ValueError, r"static_manifest\.json"):
                server.required_distribution_manifest(root)
            build.write_json("static_manifest.json", manifest, root)
            self.assertEqual(server.required_distribution_manifest(root), "static_manifest.json")

    def test_repository_packaging_keeps_unrecognized_committed_files(self):
        commit = "a" * 40
        paths = ["dict/" + path for path in managed.DICTIONARY_PATHS] + ["extra/raw"]
        objects = {f"{index:040x}": path for index, path in enumerate(paths, 1)}
        tree = b"".join(f"100644 blob {oid}\t{path}\0".encode() for oid, path in objects.items())
        plist = b'{"tc_ef_pvp_base_low_enemy_parts00 2.plist":{"path":"effects/tc_ef_pvp_base_low_enemy_parts00 2.plist","paths":{}}}'

        def git(command):
            operation, *args = command[3:]
            if operation == "rev-parse":
                self.assertEqual(args, ["HEAD:assets"])
                return commit.encode()
            if operation == "ls-tree":
                self.assertEqual(args[-1], commit)
                return tree
            if args[0] == "-e":
                return b""
            return {"extra/raw": b"\x00\xff", "dict/plist/assets_dict.json": plist}.get(objects[args[-1]], b"{}")

        with patch.object(managed.subprocess, "check_output", side_effect=git):
            source, files, manifest, digests = managed.prepare_repository(
                pathlib.Path("client"), pathlib.Path("assets"), None, None, build.unique_object)
        self.assertEqual(source, {"schema_version": 2, "commit_sha": commit, "release_tag": None})
        self.assertEqual(dict(files)["assets/extra/raw"], b"\x00\xff")
        self.assertEqual(dict(files)["assets/dict/plist/assets_dict.json"], plist)
        self.assertIn({"path": "./assets/extra/raw", "kind": "repository_data", "size_bytes": 2,
                       "sha256": hashlib.sha256(b"\x00\xff").hexdigest()}, manifest["files"])
        self.assertEqual(len(digests["files"]), 6)

    def test_dictionary_packaging_verifies_the_raw_six_file_set(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            paths = sorted(managed.DICTIONARY_PATHS)
            raw = b"{}"
            for path in paths:
                source = root / "dict" / path
                source.parent.mkdir(parents=True)
                source.write_bytes(raw)
            listing = root / "expected.json"
            listing.write_text(json.dumps({"files": [
                {"path": path, "sha256": hashlib.sha256(raw).hexdigest()} for path in paths
            ]}), encoding="utf-8")
            files = managed.prepare_dictionaries(listing, root, build.unique_object)
            self.assertEqual(files, [("assets/dict/" + path, raw) for path in paths])
            (root / "dict" / paths[0]).write_bytes(b"{ }")
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                managed.prepare_dictionaries(listing, root, build.unique_object)
            dictionary = root / "dict" / "png" / "assets_dict.json"
            dictionary.write_text('{"Sample.PNG":{}}', encoding="utf-8")
            self.assertIn(("assets/dict/png/assets_dict.json", b'{"Sample.PNG":{}}'),
                          managed.prepare_dictionaries(None, root, build.unique_object))
            dictionary.write_text('{"Sample.PNG":{},"sample.png":{}}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Duplicate dictionary asset name"):
                managed.prepare_dictionaries(None, root, build.unique_object)
            plist_path = root / "dict" / "plist" / "assets_dict.json"
            raw_plist = b'{"tc_ef_pvp_base_low_enemy_parts00 2.plist":{}," A  B .PLIST":{}}'
            plist_path.write_bytes(raw_plist)
            self.assertEqual(managed.validate_dictionary_names(raw_plist, "plist/assets_dict.json",
                                                               build.unique_object)[" A  B .PLIST"], {})
            for name in ("a\tb.plist", "a\nb.plist", "a\u3000b.plist"):
                with self.assertRaisesRegex(ValueError, "ASSET_DICTIONARY_FILENAME_INVALID"):
                    managed.validate_dictionary_names(json.dumps({name: {}}).encode(),
                                                      "plist/assets_dict.json", build.unique_object)

    def test_versioned_distribution_does_not_serve_leftovers_from_previous_build(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            source, destination, history = (root / name for name in ("new", "dist", "history"))
            for path in (source, destination, history):
                path.mkdir()
            (source / "static_manifest.json").write_text("new", encoding="utf-8")
            (destination / "obsolete.json").write_text("old", encoding="utf-8")
            build.replace_distribution(source, destination, history)
            self.assertFalse((destination / "obsolete.json").exists())
            self.assertEqual((destination / "static_manifest.json").read_text(encoding="utf-8"), "new")
            self.assertEqual(len(list(history.glob("previous-dist-*/dist/obsolete.json"))), 1)
            with self.assertRaises(OSError):
                build.replace_distribution(source, destination, history)
            self.assertTrue((destination / "static_manifest.json").is_file())

    def test_static_manifest_uses_version_prefix_and_root_relative_paths(self):
        self.assertEqual(build.client_build_id("abc"), 0xba7816bf8f01)
        with self.assertRaises(ValueError):
            build.client_build_id("")
        paths = ["assets/scene/home.json", "assets/scene/scene_index.json", "assets/scene/title.json"]
        files = [{"path": path, "size_bytes": 0, "sha256": "a" * 64} for path in paths]
        manifest = build.static_manifest(7, files)
        self.assertEqual(manifest["schema_version"], 2)
        self.assertEqual(manifest["client_build_id"], 7)
        self.assertEqual([entry["path"] for entry in manifest["files"]], ["./" + path for path in paths])
        self.assertEqual([entry["required_for"] for entry in manifest["files"]], ["scene", "client", "client"])
        build.verify_existing_build(manifest, build.static_manifest(7, files))
        files[0]["sha256"] = "b" * 64
        with self.assertRaisesRegex(ValueError, "different static content"):
            build.verify_existing_build(manifest, build.static_manifest(7, files))
        with tempfile.TemporaryDirectory() as temporary:
            history = pathlib.Path(temporary)
            build.reserve_build_identity(history, "version-a", manifest)
            build.reserve_build_identity(history, "version-a", manifest)
            with self.assertRaisesRegex(ValueError, "another version or content"):
                build.reserve_build_identity(history, "version-b", manifest)
            with self.assertRaisesRegex(ValueError, "another version or content"):
                build.reserve_build_identity(history, "version-a", build.static_manifest(7, files))

    def test_managed_packaging_checks_all_bytes_before_writing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            inputs, scenes, output = root / "input", root / "scenes", root / "dist"
            (inputs / "data").mkdir(parents=True)
            scenes.mkdir()
            (inputs / "data/items.csv").write_bytes(b"synthetic")
            (inputs / "unlisted.png").write_bytes(b"not public")
            (scenes / "title.json").write_bytes(b'{"synthetic":true}')
            entries = [{"path": "./assets/" + path, "kind": kind, "size_bytes": len(raw),
                        "sha256": hashlib.sha256(raw).hexdigest()}
                       for path, kind, raw in [("data/items.csv", "offline_item_csv", b"synthetic"),
                                               ("scene/title.json", "scene_json", b'{"synthetic":true}')]]
            manifest = root / "expectations.json"
            def prepare():
                manifest.write_text(json.dumps({"schema_version": 1, "files": entries}), encoding="utf-8")
                return managed.prepare(manifest, inputs, scenes, dict)
            prepared = prepare()
            managed.write(prepared, output)
            self.assertEqual((output / "assets/data/items.csv").read_bytes(), b"synthetic")
            self.assertEqual((output / "assets/scene/title.json").read_bytes(), b'{"synthetic":true}')
            self.assertFalse((output / "assets/unlisted.png").exists())
            entries[1]["sha256"] = "0" * 64
            with self.assertRaisesRegex(ValueError, "mismatch"):
                prepare()
            entries[0]["path"] = "./assets/data/../../outside.csv"
            with self.assertRaisesRegex(ValueError, "path/kind/order"):
                prepare()

    def test_only_materials_and_six_dictionaries_are_exposed(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            for relative in ["dict/png/assets_dict.json", "dict/exportjson/assets_dict.json",
                             "images/sample.png", "animation/sample.ExportJson"]:
                self.assertEqual(server.local_asset_path("/__local_assets/" + relative, root),
                                 root / relative)
            for relative in ["../secret.png", "%2e%2e/secret.png", ".git/config",
                             "images/../../secret.png", "images/a%5Cb.png", "dict/js/assets_dict.json",
                             "scene/title.json", "data/example.png", "test.js", "key.pem"]:
                with self.subTest(relative=relative), self.assertRaises(ValueError):
                    server.local_asset_path("/__local_assets/" + relative, root)
            self.assertIsNone(server.local_asset_path("/index.html", root))


if __name__ == "__main__":
    unittest.main()
