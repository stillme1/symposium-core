#!/bin/bash
# Builds the enclave image (EIF) and prints its PCR0. The same script runs in public CI
# (.github/workflows/enclave.yml) and on the server, so both should print the same PCR0.
#   enclave/build.sh [--image-only] [out_dir]      from the repo root; needs docker
# Pinned, besides what the Dockerfile pins:
#   - buildx and BuildKit (the builder that turns the Dockerfile into an image);
#   - every timestamp, to SOURCE_DATE_EPOCH=0 (file times inside the image, and its metadata);
#   - nitro-cli and its kernel blobs, through the Amazon Linux image digest: that image is locked to
#     one Amazon Linux release, so dnf installs the same nitro-cli version every time. Each package's
#     header hash and each blob's hash go into out/nitro-cli.version, published with the PCR0.
# --image-only stops after the Docker image and prints its ID (for checking that step alone).
# Env: PIP_CERT=<CA bundle> behind a TLS-intercepting proxy (never enters the image);
#      BUILDX_CREATE_ARGS=<extra arguments to "docker buildx create"> (e.g. a proxy; never needed in CI).
set -euo pipefail
BUILDX_VERSION=v0.20.1
BUILDX_SHA256=8c38f60308a895fa570f1410e453c5de11aafd65a99fa99965d96d24b6225a78   # buildx-v0.20.1.linux-amd64
BUILDKIT=moby/buildkit:v0.20.2@sha256:c457984bd29f04d6acc90c8d9e717afe3922ae14665f3187e0096976fe37b1c8
NITRO=amazonlinux:2023@sha256:edd3297df7d444ab9a7896b763d5305d4bab57d2fb3943e831c1713b97d32d9d   # release 2023.12.20261120
TAG=symposium-enclave:build
IMAGE_ONLY=0; [ "${1:-}" = "--image-only" ] && { IMAGE_ONLY=1; shift; }
OUT=${1:-out}; mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd)
cd "$(dirname "$0")/.."
export SOURCE_DATE_EPOCH=0 DOCKER_CONFIG=${DOCKER_CONFIG:-$HOME/.docker}

# 1. The pinned buildx client, checked by hash.
PLUGIN=$DOCKER_CONFIG/cli-plugins/docker-buildx
if ! echo "$BUILDX_SHA256  $PLUGIN" | sha256sum -c --status 2>/dev/null; then
  mkdir -p "$(dirname "$PLUGIN")"
  curl -fsSL -o "$PLUGIN.tmp" "https://github.com/docker/buildx/releases/download/$BUILDX_VERSION/buildx-$BUILDX_VERSION.linux-amd64"
  echo "$BUILDX_SHA256  $PLUGIN.tmp" | sha256sum -c --status || { echo "buildx checksum mismatch" >&2; exit 1; }
  chmod +x "$PLUGIN.tmp" && mv "$PLUGIN.tmp" "$PLUGIN"
fi

# 2. The Docker image, built by the pinned BuildKit, every timestamp set to the epoch.
docker buildx rm symposium-enclave >/dev/null 2>&1 || true
docker buildx create --name symposium-enclave --driver docker-container \
  --driver-opt "image=$BUILDKIT" ${BUILDX_CREATE_ARGS:-} >/dev/null
trap 'docker buildx rm symposium-enclave >/dev/null 2>&1 || true' EXIT
docker buildx build --builder symposium-enclave --no-cache --pull --provenance=false --sbom=false \
  --build-arg SOURCE_DATE_EPOCH ${PIP_CERT:+--secret id=pip_cert,src=$PIP_CERT} -f enclave/Dockerfile \
  --output "type=docker,name=$TAG,rewrite-timestamp=true" --platform linux/amd64 .
IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$TAG")
echo "$IMAGE_ID" > "$OUT/image.id"
echo "IMAGE $IMAGE_ID"
[ "$IMAGE_ONLY" = 1 ] && exit 0

# 3. The EIF, by the pinned nitro-cli (in a container; build-enclave needs no enclave hardware).
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v "$OUT":/out "$NITRO" bash -euc "
  dnf install -y -q aws-nitro-enclaves-cli aws-nitro-enclaves-cli-devel docker >/dev/null
  export NITRO_CLI_ARTIFACTS=/tmp/nitro HOME=/root; mkdir -p /tmp/nitro
  # What built the EIF, recorded: each package's exact version and signed header hash, and the kernel blobs' hashes.
  rpm -q --qf '%{NAME}-%{VERSION}-%{RELEASE}.%{ARCH} sha256header=%{SHA256HEADER}\n' \
    aws-nitro-enclaves-cli aws-nitro-enclaves-cli-devel > /out/nitro-cli.version
  sha256sum /usr/share/nitro_enclaves/blobs/* >> /out/nitro-cli.version || echo blobs: not found >> /out/nitro-cli.version
  nitro-cli build-enclave --docker-uri $TAG --output-file /out/enclave.eif > /out/eif.json"
PCR0=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['Measurements']['PCR0'])" "$OUT/eif.json")
echo "$PCR0" > "$OUT/pcr0.txt"
echo "nitro-cli: $(tr '\n' ' ' < "$OUT/nitro-cli.version")"
echo "PCR0 $PCR0"
