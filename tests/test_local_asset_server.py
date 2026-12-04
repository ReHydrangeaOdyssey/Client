"""Local asset routing checks using synthetic paths, never the GameAssets submodule."""
import importlib.util
import hashlib
import json
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "serve_https", pathlib.Path(__file__).resolve().parents[1] / "tools" / "serve_https.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
data_spec = importlib.util.spec_from_file_location(
    "managed_assets", pathlib.Path(__file__).resolve().parents[1] / "tools" / "managed_assets.py")
managed = importlib.util.module_from_spec(data_spec)
data_spec.loader.exec_module(managed)


class AssetRouting(unittest.TestCase):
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
