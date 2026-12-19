# From rust-server/ after pnpm --filter app-client run server.
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock build.rs ./
COPY target/package/http.js ./http.js
COPY target/package/fonts.js ./fonts.js
COPY target/package/images.js ./images.js
COPY target/package/storage.js ./storage.js
ENV NODE_TOOLS_HTTP_BUNDLE=/src/http.js
COPY src ./src
RUN cargo build --release --locked --bin node-tools-server

FROM debian:bookworm-slim
WORKDIR /opt/node-tools
COPY --from=build /src/target/release/node-tools-server ./
COPY target/package/web ./web
RUN mkdir data && chown 10001:10001 data && \
    printf '%s\n' '[server]' 'host = "0.0.0.0"' 'port = 47864' > config.toml
VOLUME ["/opt/node-tools/data"]
USER 10001:10001
EXPOSE 47864
ENTRYPOINT ["/opt/node-tools/node-tools-server"]
