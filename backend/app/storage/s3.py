import time
from pathlib import Path
from urllib.parse import quote

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from ..config import Settings
from .base import UploadTarget, attachment

UPLOAD_URL_TTL = 12 * 3600  # long enough to retry an upload well after recording


class S3Storage:
    def __init__(self, settings: Settings) -> None:
        self._bucket = settings.s3_bucket
        self._public_base_url = settings.s3_public_base_url.rstrip("/")
        self._url_ttl = settings.media_url_ttl_sec
        self._url_cache: dict[tuple[str, str | None], tuple[float, str]] = {}
        self._client = boto3.client(
            "s3",
            endpoint_url=settings.s3_endpoint_url or None,
            region_name=settings.s3_region,
            aws_access_key_id=settings.s3_access_key_id,
            aws_secret_access_key=settings.s3_secret_access_key,
            config=Config(
                signature_version="s3v4",
                # boto3 adds checksum trailers to its own uploads by default, which some
                # S3-compatible services reject. Send them only when an operation needs one.
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    def create_upload(self, video_id: str, key: str, content_type: str) -> UploadTarget:
        url = self._client.generate_presigned_url(
            "put_object",
            Params={"Bucket": self._bucket, "Key": key, "ContentType": content_type},
            ExpiresIn=UPLOAD_URL_TTL,
        )
        return UploadTarget("PUT", url, {"Content-Type": content_type})

    def size(self, key: str) -> int | None:
        try:
            return self._client.head_object(Bucket=self._bucket, Key=key)["ContentLength"]
        except ClientError as error:
            if error.response["ResponseMetadata"]["HTTPStatusCode"] == 404:
                return None
            raise

    def materialize(self, key: str, workdir: Path) -> Path:
        path = workdir / Path(key).name
        self._client.download_file(self._bucket, key, str(path))
        return path

    def put_file(self, key: str, source: Path, content_type: str) -> None:
        self._client.upload_file(
            str(source), self._bucket, key, ExtraArgs={"ContentType": content_type}
        )

    def delete(self, key: str) -> None:
        self._client.delete_object(Bucket=self._bucket, Key=key)

    def media_url(self, key: str, download_name: str | None = None) -> str:
        if self._public_base_url and not download_name:
            return f"{self._public_base_url}/{quote(key)}"
        # Every presigned URL is different, so reuse one for half its life. Otherwise each
        # status poll would make the browser download every thumbnail again.
        now = time.time()
        cached = self._url_cache.get((key, download_name))
        if cached and cached[0] > now:
            return cached[1]
        params = {"Bucket": self._bucket, "Key": key}
        if download_name:
            params["ResponseContentDisposition"] = attachment(download_name)
        url = self._client.generate_presigned_url(
            "get_object", Params=params, ExpiresIn=self._url_ttl
        )
        if len(self._url_cache) > 5000:
            self._url_cache.clear()
        self._url_cache[(key, download_name)] = (now + self._url_ttl / 2, url)
        return url
