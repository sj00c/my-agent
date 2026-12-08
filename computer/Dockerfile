FROM debian:bookworm-slim
# Contract version with the server; must equal IMAGE_VERSION.computer in server/setup.ts.
LABEL my-bot.image-version="2"
# Debian mirror host serving /debian and /debian-security (e.g. ftp.kr.debian.org) for networks that block
# deb.debian.org; empty keeps the image's default sources.
ARG AGENT_DESK_APT_MIRROR=
RUN if [ -n "$AGENT_DESK_APT_MIRROR" ]; then sed -i "s#deb.debian.org#$AGENT_DESK_APT_MIRROR#g" /etc/apt/sources.list.d/debian.sources; fi \
    && apt-get update && apt-get install -y --no-install-recommends chromium python3 ca-certificates fonts-noto-core fonts-noto-cjk tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 browser && useradd --uid 1000 --gid browser --create-home browser \
    && mkdir /profile /workspace && chown browser:browser /profile /workspace
COPY computer/start.sh /usr/local/bin/start-computer
RUN chmod 755 /usr/local/bin/start-computer
COPY computer/proxy.py /usr/local/bin/computer-proxy.py
USER 1000:1000
ENV HOME=/profile
WORKDIR /workspace
EXPOSE 9223
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start-computer"]
