FROM golang:1.25.7-bookworm@sha256:564e366a28ad1d70f460a2b97d1d299a562f08707eb0ecb24b659e5bd6c108e1 AS go-build
ENV GOTOOLCHAIN=local CGO_ENABLED=0
WORKDIR /src
COPY bench/service/gin/go.mod bench/service/gin/go.sum ./
RUN go mod download
COPY bench/service/gin/main.go ./
RUN go build -mod=readonly -trimpath -o /bin/gin .
COPY bench/service/gin/connector/main.go bench/service/gin/connector/main_test.go ./connector/
RUN go test -mod=readonly ./connector && go build -mod=readonly -trimpath -o /bin/pg-connector ./connector

FROM rust:1.93.1-bookworm@sha256:7c4ae649a84014c467d79319bbf17ce2632ae8b8be123ac2fb2ea5be46823f31 AS rust-build
WORKDIR /src
COPY bench/service/axum/ ./
RUN cargo build -j 2 --release --locked

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /bench
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY host/ host/
COPY web/wire.mjs web/hum.js web/
COPY bench/service/client*.mjs bench/service/rows.mjs ./
RUN node --test client.test.mjs
COPY --from=go-build /bin/gin ./gin
COPY --from=go-build /bin/pg-connector ./pg-connector
COPY --from=rust-build /src/target/release/axum-service ./axum
ENV GOMAXPROCS=1 TOKIO_WORKER_THREADS=1
USER 1000:1000
