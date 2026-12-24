import os
import unittest
from unittest import mock

from client import config


class ConfigPathTests(unittest.TestCase):
    def test_default_queue_dir_uses_windows_local_app_data(self) -> None:
        with mock.patch.object(config.platform, "system", return_value="Windows"), \
                mock.patch.dict(os.environ, {"LOCALAPPDATA": "local", "ENCODINGDB_STATE_DIR": ""}):
            self.assertEqual(config.default_queue_dir(), os.path.join("local", "EncodingDB", "queue"))

    def test_default_queue_dir_uses_linux_state_home(self) -> None:
        with mock.patch.object(config.platform, "system", return_value="Linux"), \
                mock.patch.dict(os.environ, {"XDG_STATE_HOME": "/tmp/xdg-state", "ENCODINGDB_STATE_DIR": ""}, clear=False), \
                mock.patch("os.path.expanduser", return_value="/tmp/home"):
            self.assertEqual(
                config.default_queue_dir(),
                os.path.join("/tmp/xdg-state", "EncodingDB", "queue"),
            )

    def test_default_queue_dir_uses_macos_application_support(self) -> None:
        with mock.patch.object(config.platform, "system", return_value="Darwin"), \
                mock.patch.dict(os.environ, {"ENCODINGDB_STATE_DIR": ""}, clear=False), \
                mock.patch("os.path.expanduser", return_value="/Users/tester"):
            self.assertEqual(
                config.default_queue_dir(),
                os.path.join("/Users/tester", "Library", "Application Support", "EncodingDB", "queue"),
            )


if __name__ == "__main__":
    unittest.main()
