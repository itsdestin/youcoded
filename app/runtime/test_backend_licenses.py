"""Exercise the backend's actual package selection against disposable package trees."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).parent.resolve()


class BackendLicensesTest(unittest.TestCase):
    def pack(self, root, bundled):
        script = (HERE / "build-backend.sh").read_text()
        # WHY: run the shell's real selection, without installing npm or bundling the app, so a notice lost by
        # moving or narrowing it is caught here.
        select = script.split("# --- packages kept outside the bundle", 1)[1].split("\n", 1)[1].split("# --- pack ---", 1)[0]
        stage, deps, modules = root / "stage", root / "deps", root / "deps/node_modules"
        (stage / "node_modules").mkdir(parents=True)
        for name in ("node-pty", "koffi", "pdfjs-dist", "jose", "@mozilla/readability"):
            (modules / name).mkdir(parents=True)
            (modules / name / "package.json").write_text(json.dumps({"name": name, "version": "1.0.0"}))
        for relative in ("node-pty/lib/index.js", "node-pty/lib/index.d.ts", "koffi/index.js", "koffi/build/koffi/musl_arm64/koffi.node",
                         "koffi/build/koffi/win32_x64/koffi.node", "pdfjs-dist/legacy/build/pdf.mjs", "pdfjs-dist/legacy/build/pdf.worker.mjs",
                         "pdfjs-dist/cmaps/a", "pdfjs-dist/standard_fonts/a", "pdfjs-dist/wasm/a", "pdfjs-dist/iccs/a",
                         "jose/LICENSE.md", "jose/index.js", "@mozilla/readability/LICENSE.md", "node-pty/third_party/LICENSE.md", "jose/docs/NOTICE"):
            file = modules / relative
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text("copyright and permission notice\n")
        (root / "packages.json").write_text(json.dumps({"bundled": bundled, "separate": []}))
        env = {**os.environ, "STAGE": str(stage), "DEPS": str(deps), "OUT": str(root), "HERE": str(HERE)}
        result = subprocess.run(["bash", "-eu", "-c", select], env=env, capture_output=True, text=True)
        return stage, result

    def test_bundled_packages_keep_their_notices_and_are_recorded(self):
        with tempfile.TemporaryDirectory(prefix="yc-backend-license-") as temp:
            stage, result = self.pack(Path(temp), ["jose", "@mozilla/readability"])
            self.assertEqual(result.returncode, 0, result.stderr)
            for relative in ("jose/LICENSE.md", "jose/docs/NOTICE", "@mozilla/readability/LICENSE.md", "node-pty/third_party/LICENSE.md"):
                self.assertEqual((stage / "legal/npm-notices" / relative).read_text(), "copyright and permission notice\n")
            components = {c["name"]: c for c in json.loads((stage / "legal/npm-components.json").read_text())["components"]}
            self.assertTrue(components["jose"]["bundled_into_backend"])
            self.assertFalse(components["jose"]["retained_after_platform_trim"])
            self.assertTrue(components["koffi"]["retained_after_platform_trim"])
            self.assertFalse((stage / "node_modules/jose").exists())
            self.assertFalse((stage / "node_modules/koffi/build/koffi/win32_x64").exists())
            self.assertFalse((stage / "node_modules/node-pty/lib/index.d.ts").exists())

    def test_a_bundled_package_without_an_inventory_entry_stops_the_build(self):
        with tempfile.TemporaryDirectory(prefix="yc-backend-license-") as temp:
            _, result = self.pack(Path(temp), ["jose", "left-pad"])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("left-pad", result.stderr)


if __name__ == "__main__":
    unittest.main()
