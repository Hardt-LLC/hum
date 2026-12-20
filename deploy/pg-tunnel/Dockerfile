FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go .
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags='-s -w' -o /out/pg-tunnel . \
 && mkdir -m 700 /out/pg

FROM scratch
COPY --from=build /out/pg-tunnel /pg-tunnel
COPY --from=build --chown=65534:65534 /out/pg /pg
USER 65534:65534
ENTRYPOINT ["/pg-tunnel"]
