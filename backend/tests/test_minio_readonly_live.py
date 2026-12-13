"""Opt-in real MinIO IAM test. Use only a disposable TEST_MINIO_ENDPOINT bucket."""
import os
from pathlib import Path
import tempfile
import unittest

from app.storage.blobs import MinioBlobStore


@unittest.skipUnless(os.environ.get("TEST_MINIO_ENDPOINT"), "requires disposable MinIO service")
class MinioReadonlyLiveTests(unittest.TestCase):
    def test_server_rejects_writes_and_out_of_prefix_reads(self):
        import boto3
        from botocore.config import Config
        from botocore.exceptions import ClientError

        endpoint = os.environ["TEST_MINIO_ENDPOINT"]
        bucket = os.environ["TEST_MINIO_BUCKET"]
        prefix = os.environ["TEST_MINIO_PREFIX"]
        root = boto3.client("s3", endpoint_url=endpoint, region_name="us-east-1",
                            aws_access_key_id=os.environ["TEST_MINIO_ROOT_USER"],
                            aws_secret_access_key=os.environ["TEST_MINIO_ROOT_PASSWORD"],
                            config=Config(signature_version="s3v4"))
        with tempfile.TemporaryDirectory() as d:
            reader = MinioBlobStore(endpoint_url=endpoint, bucket=bucket, prefix=prefix,
                                    access_key=os.environ["TEST_MINIO_READER_USER"],
                                    secret_key=os.environ["TEST_MINIO_READER_PASSWORD"],
                                    tmp_dir=Path(d), read_only=True, auto_create_bucket=False)
            key = reader.new_key()
            object_key = prefix.rstrip("/") + "/" + key
            outside = "outside/" + key
            root.put_object(Bucket=bucket, Key=object_key, Body=b"original")
            root.put_object(Bucket=bucket, Key=outside, Body=b"other-scope")
            try:
                reader.check_ready()
                with reader.materialize(key) as path:
                    self.assertEqual(path.read_bytes(), b"original")
                self.assertIn(key, list(reader.iter_keys()))
                # Bypass the Python guard: the storage service itself must refuse.
                for op in (lambda: reader.client.put_object(Bucket=bucket, Key=object_key, Body=b"bad"),
                           lambda: reader.client.delete_object(Bucket=bucket, Key=object_key),
                           lambda: reader.client.get_object(Bucket=bucket, Key=outside)):
                    with self.assertRaises(ClientError) as result:
                        op()
                    self.assertEqual(result.exception.response["ResponseMetadata"]["HTTPStatusCode"], 403)
                response = root.get_object(Bucket=bucket, Key=object_key)
                with response["Body"] as body:
                    self.assertEqual(body.read(), b"original")
            finally:
                root.delete_object(Bucket=bucket, Key=object_key)
                root.delete_object(Bucket=bucket, Key=outside)


if __name__ == "__main__":
    unittest.main()
