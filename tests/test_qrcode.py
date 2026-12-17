import unittest

from server.qrcode import generate_qr_matrix, qr_png, qr_svg


class TestQrCode(unittest.TestCase):
    def test_matrix_has_valid_finder_patterns(self) -> None:
        matrix = generate_qr_matrix("http://192.168.0.167:8765")
        size = len(matrix)
        self.assertGreaterEqual(size, 21)
        self.assertEqual(len(matrix[0]), size)
        # Top-left finder outer border is 7x7 dark ring
        self.assertEqual(matrix[0][:7], [1, 1, 1, 1, 1, 1, 1])
        self.assertEqual(matrix[6][:7], [1, 1, 1, 1, 1, 1, 1])
        # Center of finder pattern is dark
        self.assertEqual(matrix[3][3], 1)

    def test_svg_and_png_outputs(self) -> None:
        svg = qr_svg("http://192.168.0.167:8765")
        self.assertIn("<svg", svg)
        self.assertIn('fill="#ffffff"', svg)
        self.assertIn('fill="#000000"', svg)

        png = qr_png("http://192.168.0.167:8765")
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))


if __name__ == "__main__":
    unittest.main()
