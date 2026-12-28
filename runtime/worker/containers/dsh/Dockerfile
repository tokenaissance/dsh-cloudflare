FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl iproute2 \
 && rm -rf /var/lib/apt/lists/*
RUN npm i -g @deepseek-ai/dsh@0.4.0-rc.1
RUN npm i -g esbuild@0.28.2
COPY packages/session-persistence-do/src /tmp/provider-src
COPY packages/s2-core/src /tmp/core-src
RUN mkdir -p /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@tokenaissance/dsh-session-persistence-do \
 && esbuild /tmp/provider-src/index.ts --bundle --platform=node --format=esm --target=node24 --external:@deepseek-ai/* --alias:@tokenaissance/dsh-s2-core=/tmp/core-src/index.ts --outfile=/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@tokenaissance/dsh-session-persistence-do/index.js \
 && printf '%s\n' '{"name":"@tokenaissance/dsh-session-persistence-do","type":"module","main":"index.js"}' > /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@tokenaissance/dsh-session-persistence-do/package.json
ENV HOME=/root DSH_S2_ENDPOINT=https://api.dsh.example
RUN dsh web --dump-config >/dev/null \
 && mkdir -p /root/.dsh/profiles/web/node_modules/@tokenaissance \
 && ln -s /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@tokenaissance/dsh-session-persistence-do /root/.dsh/profiles/web/node_modules/@tokenaissance/dsh-session-persistence-do
EXPOSE 8080
COPY worker/containers/dsh/entrypoint.sh /usr/local/bin/dsh-entrypoint.sh
COPY worker/containers/dsh/dsh-restore.sh /usr/local/bin/dsh-restore.sh
COPY worker/containers/dsh/dsh-snapshot.sh /usr/local/bin/dsh-snapshot.sh
COPY worker/containers/dsh/session-patch.yml /usr/local/lib/node_modules/@deepseek-ai/dsh/session-patch.yml
RUN chmod +x /usr/local/bin/dsh-entrypoint.sh /usr/local/bin/dsh-restore.sh /usr/local/bin/dsh-snapshot.sh
WORKDIR /workspace
ENTRYPOINT ["sh", "/usr/local/bin/dsh-entrypoint.sh"]
