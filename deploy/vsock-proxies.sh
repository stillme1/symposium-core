#!/bin/bash
# One vsock proxy per provider (Anthropic, Deepgram, Amazon Polly); ports must match server/netutil.py. Exits if any dies (systemd restarts).
CONF=/etc/nitro_enclaves/midwife-vsock-proxy.yaml
vsock-proxy 8000 api.anthropic.com 443 --config "$CONF" &
vsock-proxy 8003 api.deepgram.com 443 --config "$CONF" &
vsock-proxy 8004 polly.ap-southeast-2.amazonaws.com 443 --config "$CONF" &
wait -n
