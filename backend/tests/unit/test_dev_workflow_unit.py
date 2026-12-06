import os
from pathlib import Path
import shutil
import subprocess

import pytest


PROJECT_ROOT = Path(__file__).resolve().parents[3]
RUN_BACKEND_TESTS_SCRIPT = PROJECT_ROOT / "scripts" / "run-backend-tests.sh"


@pytest.mark.unit
def test_dev_server_defaults_to_auto_reload_in_local_development():
    from app import resolve_dev_server_options

    opts = resolve_dev_server_options(environ={}, dotenv_values={})
    assert opts == {
        "debug": True,
        "use_reloader": True,
        "host": "127.0.0.1",
        "port": 5000,
    }


@pytest.mark.unit
def test_dev_server_respects_env_and_dotenv_overrides():
    from app import resolve_dev_server_options

    from_dotenv = resolve_dev_server_options(
        environ={},
        dotenv_values={"MAHJAR_DEBUG": "false", "HOST": "0.0.0.0", "PORT": "5050"},
    )
    assert from_dotenv == {
        "debug": False,
        "use_reloader": False,
        "host": "0.0.0.0",
        "port": 5050,
    }

    overridden = resolve_dev_server_options(
        environ={"MAHJAR_DEBUG": "true", "MAHJAR_USE_RELOADER": "false"},
        dotenv_values={"MAHJAR_DEBUG": "false"},
    )
    assert overridden == {
        "debug": True,
        "use_reloader": False,
        "host": "127.0.0.1",
        "port": 5000,
    }


@pytest.mark.unit
@pytest.mark.parametrize("env_name", ["production", "prod", "PRODUCTION"])
def test_dev_server_never_enables_debug_or_reloader_in_production(env_name):
    from app import resolve_dev_server_options

    opts_env = resolve_dev_server_options(
        environ={
            "MAHJAR_ENV": env_name,
            "MAHJAR_DEBUG": "true",
            "MAHJAR_USE_RELOADER": "true",
        },
        dotenv_values={},
    )
    assert opts_env["debug"] is False
    assert opts_env["use_reloader"] is False

    opts_dotenv = resolve_dev_server_options(
        environ={},
        dotenv_values={
            "MAHJAR_ENV": env_name,
            "MAHJAR_DEBUG": "true",
            "MAHJAR_USE_RELOADER": "true",
        },
    )
    assert opts_dotenv["debug"] is False
    assert opts_dotenv["use_reloader"] is False


@pytest.mark.unit
def test_run_backend_tests_script_supports_windows_venv_pytest_and_lf_endings():
    raw = RUN_BACKEND_TESTS_SCRIPT.read_bytes()
    assert b"\r\n" not in raw

    text = raw.decode("utf-8")
    for expected in (
        "$ROOT_DIR/venv/bin/pytest",
        "$ROOT_DIR/.venv/bin/pytest",
        "$ROOT_DIR/.venv/Scripts/pytest.exe",
        "$ROOT_DIR/venv/Scripts/pytest.exe",
        "$ROOT_DIR/.venv/Scripts/pytest",
        "$ROOT_DIR/venv/Scripts/pytest",
        'exec "$PYTEST" "$@"',
    ):
        assert expected in text


@pytest.mark.unit
def test_run_backend_tests_script_discovers_windows_venv_without_activation(tmp_path):
    if os.name == "nt":
        git_bash = Path(r"C:\Program Files\Git\bin\bash.exe")
        if not git_bash.is_file():
            bash_on_path = shutil.which("bash")
            assert bash_on_path, "bash executable not found on Windows"
            git_bash = Path(bash_on_path)

        env = os.environ.copy()
        path_parts = [
            part
            for part in env.get("PATH", "").split(os.pathsep)
            if ".venv" not in part.lower() and "\\venv" not in part.lower()
        ]
        env["PATH"] = os.pathsep.join(path_parts)

        proc = subprocess.run(
            [str(git_bash), str(RUN_BACKEND_TESTS_SCRIPT), "--version"],
            cwd=str(PROJECT_ROOT),
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0
        assert "pytest" in (proc.stdout + proc.stderr).lower()
    else:
        scripts_dir = tmp_path / "scripts"
        scripts_dir.mkdir(parents=True)
        script_copy = scripts_dir / "run-backend-tests.sh"
        script_copy.write_bytes(RUN_BACKEND_TESTS_SCRIPT.read_bytes())
        script_copy.chmod(0o755)

        win_scripts = tmp_path / ".venv" / "Scripts"
        win_scripts.mkdir(parents=True)
        pytest_stub = win_scripts / "pytest.exe"
        pytest_stub.write_text("#!/usr/bin/env bash\necho \"STUB_PYTEST:$*\"\n", encoding="utf-8")
        pytest_stub.chmod(0o755)

        proc = subprocess.run(
            ["bash", str(script_copy), "-m", "smoke", "-q"],
            cwd=str(tmp_path),
            env={"PATH": "/usr/bin:/bin"},
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0
        assert "STUB_PYTEST:-m smoke -q" in proc.stdout
