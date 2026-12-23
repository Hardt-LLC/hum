FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS build
WORKDIR /src
ENV GOTOOLCHAIN=local CGO_ENABLED=1
ADD --checksum=sha256:1d9c4569215c99f8e8e1c4a8aa405a89105de45bb1ce010a6bfba9dfa74049e8 https://www.sqlite.org/2026/sqlite-autoconf-3550000.tar.gz /tmp/sqlite.tar.gz
RUN tar -xzf /tmp/sqlite.tar.gz --strip-components=1 sqlite-autoconf-3550000/sqlite3.c sqlite-autoconf-3550000/sqlite3.h
COPY *.go go.mod driver.c driver.h ./
COPY cmd/main.go ./cmd/
RUN --network=none go test -tags bundled -mod=readonly . && go build -tags bundled -mod=readonly -trimpath -ldflags='-s -w -linkmode external -extldflags "-static"' -o /out/hum-sqlite ./cmd

FROM scratch
COPY --from=build --chmod=0555 /out/hum-sqlite /hum-sqlite
USER 65534:65534
ENTRYPOINT ["/hum-sqlite"]
