from pathlib import Path
from typing import Literal

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """All configuration. Each field is read from the environment variable of the same name."""

    model_config = SettingsConfigDict(env_file=("../.env", ".env"), extra="ignore")

    owner_password: str = ""
    api_token: str = ""  # optional bearer token for scripts
    secret_key: str = ""  # signs cookies and media links; generated in data_dir when empty

    data_dir: Path = Path("data")  # SQLite database, generated secret, temp files, Whisper models
    storage_mode: Literal["local", "s3"] = "local"
    storage_dir: Path = Path("storage")
    max_upload_mb: int = 5000  # R2 and S3 cap a single PUT at 5 GiB
    media_url_ttl_sec: int = 6 * 3600

    s3_endpoint_url: str = ""
    s3_region: str = "auto"
    s3_bucket: str = ""
    s3_access_key_id: str = ""
    s3_secret_access_key: str = ""
    s3_public_base_url: str = ""

    transcriber: Literal["faster_whisper", "openai", "none", "mock"] = "faster_whisper"
    whisper_model: str = "base.en"
    whisper_language: str = ""  # empty means detect automatically
    openai_api_key: str = ""
    openai_base_url: str = "https://api.openai.com/v1"  # Groq: https://api.groq.com/openai/v1
    openai_whisper_model: str = "whisper-1"

    @model_validator(mode="after")
    def check(self) -> "Settings":
        if self.owner_password in ("", "change-me"):
            raise ValueError("Set OWNER_PASSWORD to a password of your own")
        if self.storage_mode == "s3":
            required = ("s3_bucket", "s3_access_key_id", "s3_secret_access_key")
            missing = [name.upper() for name in required if not getattr(self, name)]
            if missing:
                raise ValueError(f"STORAGE_MODE=s3 also needs {', '.join(missing)}")
        if self.transcriber == "openai" and not self.openai_api_key:
            raise ValueError("TRANSCRIBER=openai also needs OPENAI_API_KEY")
        return self
