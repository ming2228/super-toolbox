# From rust-server/ after pnpm --filter app-client run server.
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock build.rs ./
COPY target/package/http.js ./http.js
COPY target/package/fonts.js ./fonts.js
COPY target/package/images.js ./images.js
COPY target/package/storage.js ./storage.js
ENV SUPER_TOOLBOX_HTTP_BUNDLE=/src/http.js
COPY src ./src
RUN cargo build --release --locked --bin super-toolbox-server

FROM debian:bookworm-slim
WORKDIR /opt/node-tools
COPY --from=build /src/target/release/super-toolbox-server ./
COPY target/package/web ./web
RUN mkdir data && chown 10001:10001 data && \
    printf '%s\n' '[server]' 'host = "0.0.0.0"' 'port = 47864' > config.toml
VOLUME ["/opt/node-tools/data"]
USER 10001:10001
EXPOSE 47864
ENTRYPOINT ["/opt/node-tools/super-toolbox-server"]
