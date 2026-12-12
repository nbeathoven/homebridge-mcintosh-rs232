import unittest
from unittest.mock import mock_open, patch

import app
from network_watch import should_reconnect


class NetworkTests(unittest.TestCase):
    def test_only_sustained_disconnection_can_activate(self):
        down = ("30", False, False)
        self.assertTrue(should_reconnect(down, 3, 900))
        self.assertFalse(should_reconnect(down, 2, 900))
        self.assertFalse(should_reconnect(down, 3, 899))
        for sample in [("100", False, False), ("unknown", False, False),
                       ("30", True, False), ("30", False, True)]:
            self.assertFalse(should_reconnect(sample, 10, 1000))

    def test_optional_status(self):
        client = app.app.test_client()
        with patch("builtins.open", mock_open(read_data='{"attempted_at": 123}')):
            self.assertEqual(client.get("/state").json["network_recovery"], {"attempted_at": 123})
        with patch("builtins.open", mock_open(read_data="invalid")):
            self.assertNotIn("network_recovery", client.get("/state").json)
