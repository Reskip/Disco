ARG BASE_IMAGE=python:3.11-slim
FROM ${BASE_IMAGE}
ARG INSTALL_ASR=false
ARG INSTALL_SPEAKER=false
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 VOICE_DATA_ROOT=/data HTTP_PORT=1985 \
    GO2RTC_BINARY=/usr/local/bin/go2rtc GO2RTC_CONFIG=/config/go2rtc.yaml
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data/audio /data/state /data/transcripts /data/spool /config \
    && chown -R 1000:10 /data
WORKDIR /app
COPY requirements*.txt ./
RUN if [ "$INSTALL_ASR" = "true" ]; then pip install --no-cache-dir -r requirements-asr.txt; \
    else pip install --no-cache-dir -r requirements.txt; fi \
    && if [ "$INSTALL_SPEAKER" = "true" ]; then pip install --no-cache-dir -r requirements-speaker.txt; fi
COPY voice_worker ./voice_worker
COPY supervisor.py ./supervisor.py
# Supply the verified Linux go2rtc binary in an external build context.
COPY go2rtc /usr/local/bin/go2rtc
RUN chmod 755 /usr/local/bin/go2rtc && chmod -R a+rX /app
USER 1000:10
EXPOSE 1985
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import os,urllib.request; urllib.request.urlopen('http://'+os.environ.get('HTTP_HOST','192.168.5.200')+':1985/health', timeout=3).read()"
CMD ["python", "/app/supervisor.py"]
