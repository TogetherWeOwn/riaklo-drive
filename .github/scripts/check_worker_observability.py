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
            logs = observability.get("logs", {})
            traces = observability.get("traces", {})
            location = f"{path} ({environment})"
            if (observability.get("enabled") is not True
                    or logs.get("enabled") is not True or traces.get("enabled") is not True):
                failures.append(f"{location}: Workers Logs and Traces must both be enabled")
            for section, settings in (("observability", observability), ("logs", logs), ("traces", traces)):
                rate = settings.get("head_sampling_rate", 1)
                if type(rate) not in (int, float) or not 0 < rate <= 1:
                    failures.append(f"{location}: {section}.head_sampling_rate must be above 0 and at most 1")
            if observability.get("redact_query_string") is not True or logs.get("invocation_logs") is not False:
                failures.append(f"{location}: Redact query strings and disable invocation logs")
    if failures:
        raise SystemExit("\n".join(failures))


if __name__ == "__main__":
    main()
