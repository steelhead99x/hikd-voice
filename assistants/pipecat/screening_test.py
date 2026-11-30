#!/usr/bin/env python3
import unittest
from screening import BLACKLIST_DEFLECTION, is_blacklisted_name, parse_name_blacklist_text

class ScreeningTest(unittest.TestCase):
    def test_fake_names(self):
        lst = parse_name_blacklist_text("Mabel Testblock, Zed Fakeblocked\nchris")
        self.assertTrue(is_blacklisted_name("Mabel Testblock", lst))
        self.assertFalse(is_blacklisted_name("Mabel", lst))
        self.assertTrue(is_blacklisted_name("Chris Example", lst))
        self.assertFalse(is_blacklisted_name("Christine", lst))
        self.assertNotRegex(BLACKLIST_DEFLECTION, r"Kyle|KD|blacklist")

if __name__ == "__main__":
    unittest.main()
