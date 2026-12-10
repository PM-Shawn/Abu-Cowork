FROM rust:1.97.1-bookworm AS build
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --locked --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bind9-dnsutils ca-certificates && rm -rf /var/lib/apt/lists/* && install -d -o 10001 -g 10001 /var/lib/abu
COPY --from=build /build/target/release/abu-gate /usr/local/bin/
USER 10001:10001
ENTRYPOINT ["abu-gate"]
