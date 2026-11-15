# dsh-cloudflare execution image: the full DSH host in a container.
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Pin the DSH build (S2 v1).
RUN npm i -g @deepseek-ai/dsh@0.2.2-rc.1

# The S2 provider bundle (workspace package) is baked into the profile at build.
# COPY s2 /opt/dsh-s2
# RUN dsh plugin --profile web add /opt/dsh-s2/packages/bundle-s2

ENV HOME=/root \
    DSH_S2_ENDPOINT=https://api.dsh.example
EXPOSE 8080
COPY entrypoint.sh /usr/local/bin/dsh-entrypoint.sh
RUN chmod +x /usr/local/bin/dsh-entrypoint.sh
ENTRYPOINT ["sh", "/usr/local/bin/dsh-entrypoint.sh"]
