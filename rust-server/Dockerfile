# From rust-server/ after pnpm --filter app-client run server.
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock build.rs ./
COPY target/package/http.js ./http.js
COPY target/package/http-mock.js ./http-mock.js
COPY target/package/fonts.js ./fonts.js
COPY target/package/schema.json ./schema.json
COPY target/package/catalog.json ./catalog.json
COPY target/package/typescript.js ./typescript.js
COPY target/package/wasi.js ./wasi.js
COPY target/package/lua.js ./lua.js
COPY target/package/mysql.js ./mysql.js
COPY target/package/sqlite.js ./sqlite.js
COPY target/package/postgresql.js ./postgresql.js
COPY target/package/editor.js ./editor.js
COPY target/package/java.js ./java.js
COPY target/package/storage.js ./storage.js
COPY target/package/mcp-quickjs.js ./mcp-quickjs.js
COPY target/package/mcp-runtime.cjs ./mcp-runtime.cjs
ENV SUPER_TOOLBOX_HTTP_BUNDLE=/src/http.js
COPY src ./src
RUN cargo build --release --locked --bin super-toolbox-server

FROM debian:bookworm-slim
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
RUN apt-get update && apt-get install -y --no-install-recommends libstdc++6 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/super-toolbox
COPY --from=build /src/target/release/super-toolbox-server ./
COPY target/package/web ./web
RUN mkdir data && chown 10001:10001 data && \
    printf '%s\n' '[server]' 'host = "0.0.0.0"' 'port = 47864' > config.toml
VOLUME ["/opt/super-toolbox/data"]
ENV HOME=/opt/super-toolbox/data
USER 10001:10001
EXPOSE 47864
COPY docker-entrypoint.sh ./
ENTRYPOINT ["/bin/sh", "/opt/super-toolbox/docker-entrypoint.sh"]
