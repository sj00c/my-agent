FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium python3 ca-certificates fonts-noto-core fonts-noto-cjk tini \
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
