ARG PLAYWRIGHT_VERSION=1.56.0
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble AS ci
ARG PLAYWRIGHT_VERSION
ENV CI_PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ffmpeg \
    && ffprobe -version \
    && rm -rf /var/lib/apt/lists/*

FROM ci AS base
ENV DEBIAN_FRONTEND=noninteractive PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 HOST=0.0.0.0 PORT=8088 DATA_DIR=/data DISPLAY=:99 PULSE_SERVER=unix:/tmp/pulse.sock
RUN apt-get update && apt-get install -y --no-install-recommends pulseaudio fluxbox x11-utils tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN python3 -I -S -c 'import fcntl'
COPY package.json package-lock.json ./
COPY LICENSE THIRD_PARTY_NOTICES.md ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json browser-entry.ts ./
COPY src ./src
COPY third-party ./third-party
COPY public ./public
COPY deploy ./deploy
RUN npm run build && npm prune --omit=dev && mkdir -p -m 700 /data && chmod +x deploy/entrypoint.sh
EXPOSE 8088
ENTRYPOINT ["/usr/bin/tini","--","/app/deploy/entrypoint.sh"]
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:8088/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

FROM base AS ocr
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv tesseract-ocr tesseract-ocr-eng tesseract-ocr-rus \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/screen-ocr \
    && /opt/screen-ocr/bin/pip install --no-cache-dir Pillow==12.0.0
ENV SCREEN_OCR_PYTHON=/opt/screen-ocr/bin/python

FROM base AS standard
