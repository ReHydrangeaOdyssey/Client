"""Local asset routing checks using synthetic paths, never the GameAssets submodule."""
import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "serve_https", pathlib.Path(__file__).resolve().parents[1] / "tools" / "serve_https.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


class AssetRouting(unittest.TestCase):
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
