FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HOME=/models \
    XDG_CACHE_HOME=/models/cache

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system madchatter \
    && useradd --system --gid madchatter --home-dir /app --create-home madchatter \
    && mkdir -p /models \
    && chown -R madchatter:madchatter /models /app

WORKDIR /app
COPY media-worker/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY --chown=madchatter:madchatter media-worker/media_worker ./media_worker

USER madchatter
EXPOSE 8090
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["uvicorn", "media_worker.api:app", "--host", "0.0.0.0", "--port", "8090", "--no-access-log"]
