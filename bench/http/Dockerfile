FROM --platform=$BUILDPLATFORM golang:1.25.7-bookworm@sha256:564e366a28ad1d70f460a2b97d1d299a562f08707eb0ecb24b659e5bd6c108e1 AS go-build
ENV CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOTOOLCHAIN=local
WORKDIR /src
COPY gin/go.mod gin/go.sum ./
RUN go mod download
COPY gin/main.go ./
RUN go build -mod=readonly -trimpath -o /bin/gin-count .

FROM rust:1.93.1-bookworm@sha256:7c4ae649a84014c467d79319bbf17ce2632ae8b8be123ac2fb2ea5be46823f31 AS rust-build
WORKDIR /src
COPY axum/ ./
RUN cargo build -j 2 --release --locked

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS comparators
COPY --from=go-build /bin/gin-count /bench/gin
COPY --from=rust-build /src/target/release/axum-count /bench/axum

FROM go-build AS client-build
COPY client/ /client/
RUN cd /client && GOARCH=$(go env GOHOSTARCH) go test main.go main_test.go && go build -trimpath -o /bin/load main.go

FROM comparators
COPY --from=client-build /bin/load /bench/load
ENV GOMAXPROCS=1 TOKIO_WORKER_THREADS=1
ENTRYPOINT ["/usr/bin/taskset", "-c", "1", "/bench/load"]
