FROM python:3.12-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/uv

WORKDIR /srv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --extra whisper --no-install-project
COPY app ./app

# Created here so that new Docker volumes inherit the right owner.
RUN useradd --create-home loom && mkdir /data /storage && chown loom /data /storage
USER loom
ENV DATA_DIR=/data STORAGE_DIR=/storage PATH="/srv/.venv/bin:$PATH"

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
    CMD ["python", "-c", "import urllib.request as r; r.urlopen('http://127.0.0.1:8787/api/health')"]
# One process only: the job worker runs inside it. Proxy headers are trusted because compose
# does not publish this port, so only the frontend container can reach it.
CMD ["uvicorn", "--factory", "app.main:create_app", "--host", "0.0.0.0", "--port", "8787", \
     "--proxy-headers", "--forwarded-allow-ips", "*"]
