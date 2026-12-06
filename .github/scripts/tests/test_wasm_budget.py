import contextlib
import io
import json
import os
import random
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import wasm_budget

ARTIFACT = "drive-storage"
WASM_PATH = "workers/api/build/index_bg.wasm"
UPDATE = "wasm_budget.py update"


def noise(size, seed):
    """Incompressible bytes, so the gzip size tracks the input size."""
    return random.Random(seed).randbytes(size)


class WasmBudgetTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = Path(self.dir.name)
        (self.root / ".github").mkdir()
        (self.root / "workers/api/build").mkdir(parents=True)
        self.wasm = self.root / WASM_PATH
        self.budget_file = self.root / ".github/wasm-budget.json"
        self.env = patch.dict(os.environ)
        self.env.start()
        self.addCleanup(self.env.stop)
        os.environ.pop("GITHUB_STEP_SUMMARY", None)

    def write_wasm(self, data):
        self.wasm.write_bytes(data)
        return wasm_budget.gzip_size(data)

    def write_budget(self, gzip_bytes, tolerance=5, **extra):
        budget = {
            "tolerance_percent": tolerance,
            "artifacts": {ARTIFACT: {"path": WASM_PATH, "gzip_bytes": gzip_bytes}},
        }
        budget.update(extra)
        self.budget_file.write_text(json.dumps(budget), encoding="utf-8")

    def run_main(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = wasm_budget.main([*args, "--root", str(self.root)])
        return code, out.getvalue(), err.getvalue()

    def check(self, *args):
        return self.run_main("check", *args)

    def test_pass_at_budget(self):
        size = self.write_wasm(noise(2000, 1))
        self.write_budget(size)
        code, out, err = self.check()
        self.assertEqual(code, 0, err)
        self.assertIn(f"| {ARTIFACT} | {size:,} | {size:,} | +0.000% |", out)
        self.assertIn("| ok |", out)
        self.assertEqual(err, "")

    def test_default_subcommand_is_check(self):
        size = self.write_wasm(noise(2000, 1))
        self.write_budget(size)
        code, out, _ = self.run_main()
        self.assertEqual(code, 0)
        self.assertIn("within budget", out)

    def test_pass_at_exactly_five_percent(self):
        # A budget of 2000 gives a limit of exactly 2100 bytes.
        data = self.grow_to(2100)
        self.assertEqual(wasm_budget.gzip_size(data), 2100)
        self.write_budget(2000)
        code, out, err = self.check()
        self.assertEqual(code, 0, err)
        self.assertIn("+5.000%", out)
        self.assertNotIn("FAIL", out)

    def test_fail_one_byte_over_the_limit(self):
        data = self.grow_to(2101)
        self.assertEqual(wasm_budget.gzip_size(data), 2101)
        self.write_budget(2000)
        code, out, err = self.check()
        self.assertEqual(code, 1)
        self.assertIn("FAIL", out)
        self.assertIn(ARTIFACT, err)
        self.assertIn(UPDATE, err)
        # A failing row never reads as within the +5.000% limit.
        self.assertIn("+5.050%", out)

    def test_fractional_tolerance_uses_exact_math(self):
        self.write_wasm(noise(2000, 3))
        # 2.5% of 1000 is exactly 25, so the limit is 1025.
        self.assertEqual(wasm_budget.limit_bytes(1000, wasm_budget.Fraction("2.5")), 1025)
        self.assertEqual(wasm_budget.limit_bytes(999, wasm_budget.Fraction("2.5")), 1023)

    def grow_to(self, target):
        """Write a wasm file whose gzip size is exactly target bytes."""
        low, high = 1, target * 2
        while low < high:
            middle = (low + high) // 2
            if wasm_budget.gzip_size(noise(middle, 7)) < target:
                low = middle + 1
            else:
                high = middle
        for size in range(low - 8, low + 8):
            data = noise(size, 7)
            if wasm_budget.gzip_size(data) == target:
                self.wasm.write_bytes(data)
                return data
        self.fail(f"could not build an input with gzip size {target}")

    def test_shrink_hint_does_not_fail(self):
        size = self.write_wasm(noise(2000, 4))
        self.write_budget(size * 2)
        code, out, err = self.check()
        self.assertEqual(code, 0, err)
        self.assertIn("under budget", out)
        self.assertIn(UPDATE, out)
        self.assertIn(ARTIFACT, out)

    def test_small_shrink_inside_tolerance_has_no_hint(self):
        size = self.write_wasm(noise(2000, 4))
        self.write_budget(size + size // 100 + 1)
        code, out, _ = self.check()
        self.assertEqual(code, 0)
        self.assertNotIn("under budget", out)
        self.assertNotIn(UPDATE, out)

    def test_missing_artifact_fails_closed(self):
        self.write_budget(1000)
        code, out, err = self.check()
        self.assertEqual(code, 2)
        self.assertIn(ARTIFACT, err)
        self.assertIn("missing", err)
        self.assertIn(UPDATE, err)
        self.assertIn("ERROR", out)

    def test_empty_artifact_fails_closed(self):
        self.wasm.write_bytes(b"")
        self.write_budget(1000)
        code, _, err = self.check()
        self.assertEqual(code, 2)
        self.assertIn(ARTIFACT, err)
        self.assertIn("empty", err)

    def test_directory_in_place_of_artifact_fails_closed(self):
        self.wasm.mkdir()
        self.write_budget(1000)
        code, _, err = self.check()
        self.assertEqual(code, 2)
        self.assertIn(ARTIFACT, err)

    def test_missing_budget_file_fails_closed(self):
        self.write_wasm(noise(100, 5))
        code, _, err = self.check()
        self.assertEqual(code, 2)
        self.assertIn("cannot read budget file", err)

    def test_malformed_json_fails_closed(self):
        self.write_wasm(noise(100, 5))
        self.budget_file.write_text("{not json", encoding="utf-8")
        code, _, err = self.check()
        self.assertEqual(code, 2)
        self.assertIn("not valid JSON", err)

    def test_non_finite_number_fails_closed(self):
        self.write_wasm(noise(100, 5))
        self.budget_file.write_text(
            '{"tolerance_percent": NaN, "artifacts": {"a": {"path": "x", "gzip_bytes": 1}}}', encoding="utf-8"
        )
        code, _, err = self.check()
        self.assertEqual(code, 2)
        self.assertIn("NaN", err)

    def test_bad_tolerance_fails_closed(self):
        self.write_wasm(noise(100, 5))
        for tolerance in (-1, 51, 1000, "5", True, None):
            with self.subTest(tolerance=tolerance):
                self.write_budget(1000, tolerance=tolerance)
                code, _, err = self.check()
                self.assertEqual(code, 2)
                self.assertIn("tolerance_percent", err)

    def test_tolerance_bounds_are_inclusive(self):
        self.write_wasm(noise(100, 5))
        for tolerance in (0, 50):
            with self.subTest(tolerance=tolerance):
                self.write_budget(wasm_budget.gzip_size(self.wasm.read_bytes()), tolerance=tolerance)
                code, _, err = self.check()
                self.assertEqual(code, 0, err)

    def test_non_positive_or_non_integer_budget_fails_closed(self):
        self.write_wasm(noise(100, 5))
        for value in (0, -5, 1.5, "100", True, None):
            with self.subTest(value=value):
                self.write_budget(value)
                code, _, err = self.check()
                self.assertEqual(code, 2)
                self.assertIn("gzip_bytes", err)

    def test_unknown_keys_fail_closed(self):
        self.write_wasm(noise(100, 5))
        self.write_budget(1000, surprise=1)
        code, _, err = self.check()
        self.assertEqual(code, 2)
        self.assertIn("unknown keys", err)

        budget = {
            "tolerance_percent": 5,
            "artifacts": {ARTIFACT: {"path": WASM_PATH, "gzip_bytes": 1000, "extra": 1}},
        }
        self.budget_file.write_text(json.dumps(budget), encoding="utf-8")
        code, _, err = self.check()
        self.assertEqual(code, 2)
        self.assertIn("unknown keys", err)

    def test_missing_keys_and_empty_artifacts_fail_closed(self):
        self.write_wasm(noise(100, 5))
        for body in (
            {"tolerance_percent": 5},
            {"artifacts": {}},
            {"tolerance_percent": 5, "artifacts": {}},
            {"tolerance_percent": 5, "artifacts": {ARTIFACT: {"path": WASM_PATH}}},
            {"tolerance_percent": 5, "artifacts": {ARTIFACT: {"gzip_bytes": 5}}},
            {"tolerance_percent": 5, "artifacts": {ARTIFACT: []}},
            [],
        ):
            with self.subTest(body=body):
                self.budget_file.write_text(json.dumps(body), encoding="utf-8")
                code, _, err = self.check()
                self.assertEqual(code, 2)
                self.assertIn("error:", err)

    def test_budget_paths_must_stay_inside_the_repository(self):
        self.write_wasm(noise(100, 5))
        for path in ("/etc/passwd", "../outside.wasm", "workers/../../outside.wasm", ""):
            with self.subTest(path=path):
                budget = {"tolerance_percent": 5, "artifacts": {ARTIFACT: {"path": path, "gzip_bytes": 1000}}}
                self.budget_file.write_text(json.dumps(budget), encoding="utf-8")
                code, _, _ = self.check()
                self.assertEqual(code, 2)

    def test_artifact_override(self):
        size = self.write_wasm(noise(2000, 6))
        other = self.root / "other.wasm"
        other.write_bytes(noise(500, 8))
        self.write_budget(size)
        code, out, _ = self.check("--artifact", f"{ARTIFACT}={other}")
        self.assertEqual(code, 0)
        self.assertIn("under budget", out)

    def test_artifact_override_must_name_a_budgeted_artifact(self):
        self.write_wasm(noise(100, 5))
        self.write_budget(1000)
        code, _, err = self.check("--artifact", f"nope={self.wasm}")
        self.assertEqual(code, 2)
        self.assertIn("nope", err)
        code, _, err = self.check("--artifact", "no-equals-sign")
        self.assertEqual(code, 2)
        self.assertIn("name=path", err)

    def test_summary_file_output(self):
        size = self.write_wasm(noise(2000, 9))
        self.write_budget(size)
        summary = self.root / "summary.md"
        summary.write_text("earlier step\n", encoding="utf-8")
        os.environ["GITHUB_STEP_SUMMARY"] = str(summary)
        code, out, _ = self.check()
        self.assertEqual(code, 0)
        text = summary.read_text(encoding="utf-8")
        self.assertTrue(text.startswith("earlier step\n"))
        self.assertIn("| Artifact | Budget (bytes) | Actual (bytes) | Delta | Limit (bytes) | Status |", text)
        self.assertIn(f"| {ARTIFACT} | {size:,} | {size:,} |", text)
        self.assertIn(text.split("earlier step\n", 1)[1].strip(), out)

    def test_summary_is_written_for_a_failing_build(self):
        self.write_wasm(noise(4000, 9))
        self.write_budget(100)
        summary = self.root / "summary.md"
        os.environ["GITHUB_STEP_SUMMARY"] = str(summary)
        code, _, _ = self.check()
        self.assertEqual(code, 1)
        self.assertIn("FAIL", summary.read_text(encoding="utf-8"))

    def test_unwritable_summary_only_warns(self):
        size = self.write_wasm(noise(2000, 9))
        self.write_budget(size)
        os.environ["GITHUB_STEP_SUMMARY"] = str(self.root / "no-such-dir" / "summary.md")
        code, _, err = self.check()
        self.assertEqual(code, 0)
        self.assertIn("warning", err)

    def test_update_rewrites_and_round_trips(self):
        size = self.write_wasm(noise(3000, 10))
        self.write_budget(1000, tolerance=7)
        before = self.budget_file.read_text(encoding="utf-8")
        code, out, err = self.run_main("update")
        self.assertEqual(code, 0, err)
        self.assertIn("1,000 ->", out)
        after = self.budget_file.read_text(encoding="utf-8")
        self.assertNotEqual(before, after)
        self.assertTrue(after.endswith("}\n"))
        budget = wasm_budget.load_budget(self.budget_file)
        self.assertEqual(budget["tolerance_percent"], 7)
        self.assertEqual(budget["artifacts"][ARTIFACT], {"path": WASM_PATH, "gzip_bytes": size})
        code, _, err = self.check()
        self.assertEqual(code, 0, err)
        # A second update on the same build is a no-op.
        self.run_main("update")
        self.assertEqual(self.budget_file.read_text(encoding="utf-8"), after)

    def test_update_does_nothing_when_an_artifact_is_missing(self):
        self.write_budget(1000)
        before = self.budget_file.read_text(encoding="utf-8")
        code, _, err = self.run_main("update")
        self.assertEqual(code, 2)
        self.assertIn(ARTIFACT, err)
        self.assertEqual(self.budget_file.read_text(encoding="utf-8"), before)

    def test_update_does_nothing_for_a_malformed_budget(self):
        self.write_wasm(noise(100, 5))
        self.budget_file.write_text("{}", encoding="utf-8")
        code, _, _ = self.run_main("update")
        self.assertEqual(code, 2)
        self.assertEqual(self.budget_file.read_text(encoding="utf-8"), "{}")

    def test_check_never_rewrites_the_budget(self):
        size = self.write_wasm(noise(2000, 11))
        self.write_budget(size * 3)
        before = self.budget_file.read_text(encoding="utf-8")
        self.check()
        self.assertEqual(self.budget_file.read_text(encoding="utf-8"), before)

    def test_determinism(self):
        data = noise(5000, 12) + b"\0" * 5000
        self.assertEqual(wasm_budget.gzip_size(data), wasm_budget.gzip_size(bytes(data)))
        self.assertEqual(wasm_budget.gzip_size(data), wasm_budget.gzip_size(data))
        self.write_wasm(data)
        self.write_budget(wasm_budget.gzip_size(data))
        first = self.check()
        second = self.check()
        self.assertEqual(first, second)

    def test_committed_budget_is_valid(self):
        committed = Path(__file__).resolve().parents[2] / "wasm-budget.json"
        budget = wasm_budget.load_budget(committed)
        self.assertTrue(budget["artifacts"])

    def test_format_delta_rounds_away_from_zero(self):
        self.assertEqual(wasm_budget.format_delta(1050, 1000), "+5.000%")
        self.assertEqual(wasm_budget.format_delta(1051, 1000), "+5.100%")
        self.assertEqual(wasm_budget.format_delta(950, 1000), "-5.000%")
        self.assertEqual(wasm_budget.format_delta(1000, 1000), "+0.000%")
        self.assertEqual(wasm_budget.format_delta(100_001, 100_000), "+0.001%")


if __name__ == "__main__":
    unittest.main()
