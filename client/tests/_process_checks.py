"""Assertions for real cancellation tests that observe every Popen call."""
import os


def assert_owned_process_stopped(processes):
    assert processes
    child, *helpers = processes
    assert child.poll() is not None
    if os.name == "nt":
        assert len(helpers) == 1
        helper = helpers[0]
        assert helper.args == ["taskkill", "/PID", str(child.pid), "/T", "/F"]
        assert helper.poll() == 0
    else:
        assert not helpers
