"""Run repo shell checks using the same Python as pytest on Windows."""
import os
from pathlib import Path
import shlex
import shutil
import sys


def bash_path():
    if os.name == "nt":
        # WindowsApps/bash.exe is a WSL launcher, with a different filesystem.
        git = shutil.which("git")
        if git:
            candidate = Path(git).resolve().parents[1] / "bin" / "bash.exe"
            if candidate.is_file():
                return str(candidate)
    return shutil.which("bash")


def install_python3(directory):
    executable = shlex.quote(Path(sys.executable).as_posix())
    path = directory / "python3"
    path.write_text(f'#!/bin/sh\nexec {executable} "$@"\n', encoding="utf-8", newline="\n")
    path.chmod(0o755)
