import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("minio_init", Path(__file__).resolve().parents[1] / "minio-init.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class MinioPolicyTests(unittest.TestCase):
    def test_policy_is_scoped_to_bucket_and_prefix_and_has_no_mutations(self):
        policy = module.read_policy("test-bucket", "documents/team-a")
        statements = policy["Statement"]
        self.assertEqual({a for s in statements for a in s["Action"]},
                         {"s3:GetBucketLocation", "s3:ListBucket", "s3:GetObject"})
        self.assertEqual(statements[-1]["Resource"], ["arn:aws:s3:::test-bucket/documents/team-a/*"])
        self.assertEqual(statements[1]["Condition"]["StringLike"]["s3:prefix"], ["documents/team-a/*"])

    def test_policy_rejects_wildcards_that_expand_access(self):
        for bucket, prefix in [("*", ""), ("test-bucket", "*"), ("test-bucket", "${aws:username}")]:
            with self.assertRaises(ValueError):
                module.read_policy(bucket, prefix)
