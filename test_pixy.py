import unittest
import numpy as np

from pixy import best_match, normalise


class FaceMatchingTests(unittest.TestCase):
    def setUp(self):
        self.reference = np.zeros(128, dtype=np.float32)
        self.reference[0] = 1.0

    def test_normalise_returns_unit_vector(self):
        value = np.arange(1, 129, dtype=np.float32)
        result = normalise(value)
        self.assertAlmostEqual(float(np.linalg.norm(result)), 1.0, places=5)

    def test_matches_legacy_single_vector(self):
        name, score = best_match(self.reference, {"known": self.reference})
        self.assertEqual(name, "known")
        self.assertAlmostEqual(score, 1.0, places=5)

    def test_matches_best_of_multiple_samples(self):
        first = np.zeros(128, dtype=np.float32)
        first[1] = 1.0
        samples = np.stack([first, self.reference])
        name, score = best_match(self.reference, {"known": samples})
        self.assertEqual(name, "known")
        self.assertAlmostEqual(score, 1.0, places=5)

    def test_rejects_low_similarity_as_stranger(self):
        other = np.zeros(128, dtype=np.float32)
        other[1] = 1.0
        name, score = best_match(self.reference, {"known": other}, threshold=0.363)
        self.assertEqual(name, "stranger")
        self.assertAlmostEqual(score, 0.0, places=5)

    def test_empty_database_is_stranger(self):
        name, score = best_match(self.reference, {})
        self.assertEqual(name, "stranger")
        self.assertLess(score, 0.0)


if __name__ == "__main__":
    unittest.main()

[executed on device: Z (c7320ae1-9a22-493d-9666-93d1ada563ea)]