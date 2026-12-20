FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /opt/hum
COPY --chmod=0555 app ./app
COPY --chmod=0444 app.css ./app.css
# COPY also applies its mode to newly created destination directories.
COPY --chmod=0555 host/ ./host/
COPY --chmod=0555 web/ ./web/
RUN mkdir -p /var/lib/hum && chown 1000:1000 /var/lib/hum && chmod 0700 /var/lib/hum
ENV NODE_ENV=production
USER 1000:1000
EXPOSE 4317
HEALTHCHECK --interval=30s --start-period=10s --start-interval=1s --timeout=4s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:4317/readyz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "host/server.mjs", "--production", "--css", "app.css", "--", "/opt/hum/app"]
