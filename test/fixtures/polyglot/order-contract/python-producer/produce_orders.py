import json
import sys
import unittest


ORDERS = [
    {"orderId": "ord-100", "amountCents": 2500, "currency": "USD", "sourceRevision": "rev-2026-01"},
    {"orderId": "ord-200", "amountCents": 4999, "currency": "EUR", "sourceRevision": "rev-2026-02"},
]


def emit_ndjson(version: str) -> str:
    lines = []
    for item in ORDERS:
        if version == "v1":
            record = {
                "orderId": item["orderId"],
                "amountCents": item["amountCents"],
                "currency": item["currency"],
            }
        elif version == "v2":
            record = dict(item)
        else:
            raise ValueError(f"Unsupported producer version: {version}")
        lines.append(json.dumps(record, sort_keys=True))
    return "\n".join(lines) + "\n"


class OrderProducerTests(unittest.TestCase):
    def test_v1_omits_source_revision(self):
        rows = [json.loads(line) for line in emit_ndjson("v1").strip().splitlines()]
        self.assertEqual(len(rows), 2)
        self.assertNotIn("sourceRevision", rows[0])

    def test_v2_emits_source_revision(self):
        rows = [json.loads(line) for line in emit_ndjson("v2").strip().splitlines()]
        self.assertEqual(rows[0]["sourceRevision"], "rev-2026-01")
        self.assertEqual(rows[1]["sourceRevision"], "rev-2026-02")


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "--test":
        suite = unittest.defaultTestLoader.loadTestsFromTestCase(OrderProducerTests)
        result = unittest.TextTestRunner(verbosity=1).run(suite)
        sys.exit(0 if result.wasSuccessful() else 1)
    version = sys.argv[1] if len(sys.argv) >= 2 else "v1"
    sys.stdout.write(emit_ndjson(version))
