"""Reject any Wrangler environment with Workers Logs or Traces turned off."""

import subprocess
import tomllib
from pathlib import Path


def main():
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "*wrangler*.toml"]
    ).decode().split("\0")
    failures = []
    for path in filter(None, tracked):
        worker = tomllib.loads(Path(path).read_text())
        default = worker.get("observability", {})
        for environment, config in {"default": {}, **worker.get("env", {})}.items():
            # Wrangler treats an explicit environment table as a full override.
            observability = config.get("observability", default)
            if (observability.get("enabled") is not True
                    or observability.get("logs", {}).get("enabled") is not True
                    or observability.get("traces", {}).get("enabled") is not True):
                failures.append(f"{path} ({environment}): Workers Logs and Traces must both be enabled")
    if failures:
        raise SystemExit("\n".join(failures))


if __name__ == "__main__":
    main()
