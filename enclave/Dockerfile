# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# The enclave image. Its hash (PCR0) is what users' browsers check, so every input is pinned:
# the Dockerfile frontend (the line above) and the base image by digest, the wheels by hash, the code by
# git commit, and every timestamp by SOURCE_DATE_EPOCH. Build it only with enclave/build.sh, which also
# pins BuildKit and nitro-cli.
FROM python:3.12.12-slim-bookworm@sha256:593bd06efe90efa80dc4eee3948be7c0fde4134606dd40d8dd8dbcade98e669c
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONHASHSEED=0
WORKDIR /app
COPY --chmod=644 enclave/requirements.txt /app/requirements.txt
# Optional build secret "pip_cert": a CA bundle for builds behind a TLS-intercepting proxy. It never
# enters the image, and the wheel hashes guarantee the same bytes either way.
RUN --mount=type=secret,id=pip_cert,required=false \
    if [ -s /run/secrets/pip_cert ]; then export PIP_CERT=/run/secrets/pip_cert; fi; \
    pip install --no-cache-dir --no-compile --require-hashes --only-binary=:all: -r /app/requirements.txt \
 && rm /app/requirements.txt
# Only what runs in the enclave: no tests, no dev stand-ins, no learning loop.
# Which model runs each role is part of the image, so it's covered by the published hash.
# Uncomment to change (Claude model ids).
# ENV PERSONA_MODEL=claude-sonnet-5-5 GUARD_MODEL=claude-haiku-5-5
COPY --chmod=644 llm.py /app/
COPY --chmod=644 engine/__init__.py engine/pack.py engine/experience.py engine/composer.py engine/session.py /app/engine/
COPY --chmod=644 server/__init__.py server/attestation.py server/cbor.py server/channel.py server/enclave.py server/netutil.py server/resume.py server/tts.py server/vault.py server/voice.py server/aws_nitro_root_g1.pem /app/server/
# The enclave's init ignores PATH, WORKDIR and ENV: full path, and the app folder set explicitly.
CMD ["/usr/local/bin/python3", "-u", "-c", "import os, sys, runpy; os.chdir('/app'); sys.path.insert(0, '/app'); runpy.run_module('server.enclave', run_name='__main__')"]
