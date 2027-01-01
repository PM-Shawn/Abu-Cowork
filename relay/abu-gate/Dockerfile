FROM rust:1.97.1-bookworm@sha256:0e2bcaef56d041a486784e54104a81aebe0da44bd03019bd70bc0401e42e4a97 AS build
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --locked --release

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update && apt-get install -y --no-install-recommends bind9-dnsutils ca-certificates && rm -rf /var/lib/apt/lists/* && install -d -o 10001 -g 10001 /var/lib/abu
COPY --from=build /build/target/release/abu-gate /usr/local/bin/
USER 10001:10001
ENTRYPOINT ["abu-gate"]
