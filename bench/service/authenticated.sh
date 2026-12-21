# Sourced by bench.sh for the separate, disposable authenticated rotation only.
# Neither the PostgreSQL port nor the app-side connector is published to the host.
init_auth_material() {
  secrets=$(mktemp -d)
  (
    umask 077
    openssl req -new -x509 -newkey rsa:2048 -nodes -sha256 -days 2 -subj /CN=hum-benchmark \
      -addext 'subjectAltName=IP:127.0.0.1' -addext 'extendedKeyUsage=serverAuth' \
      -keyout "$secrets/server.key" -out "$secrets/server.crt" >/dev/null 2>&1
    openssl rand -hex 32 > "$secrets/bootstrap"
    openssl rand -hex 32 > "$secrets/password"
    touch "$secrets/receipts"
  )
}

start_auth_db() {
  pg=$(docker run -d --platform linux/amd64 --network none --cpuset-cpus 1 --memory 1g --memory-swap 1g \
    -v /var/run/postgresql --tmpfs /run/bench-private:rw,noexec,nosuid,nodev,size=1m \
    -v "$secrets/bootstrap:/run/bootstrap:ro" -v "$secrets/server.key:/run/source.key:ro" -v "$secrets/server.crt:/run/source.crt:ro" \
    -e POSTGRES_PASSWORD_FILE=/run/bootstrap -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 \
    --entrypoint sh "$postgres" -ec '
      cd /run/bench-private
      cp /run/source.key server.key; cp /run/source.crt server.crt
      chown postgres:postgres server.key server.crt; chmod 0600 server.key
      printf "%s\n" "local all postgres trust" "hostssl native bench 127.0.0.1/32 scram-sha-256" > hba
      exec docker-entrypoint.sh postgres -c listen_addresses=127.0.0.1 -c hba_file=/run/bench-private/hba \
        -c ssl=on -c ssl_cert_file=/run/bench-private/server.crt -c ssl_key_file=/run/bench-private/server.key \
        -c ssl_min_protocol_version=TLSv1.3')
}

start_auth_connector() {
  "${sql[@]}" -c 'CREATE ROLE bench LOGIN' -c 'CREATE DATABASE native OWNER bench' >&2
  # psql's password prompt reads stdin without a TTY and submits a verifier,
  # not a cleartext SQL literal. Neither argv nor the result contains a secret.
  { cat "$secrets/password"; cat "$secrets/password"; } |
    docker exec -i "$pg" psql -X -q -v ON_ERROR_STOP=1 -U postgres -c '\password bench' >&2
  : > "$secrets/receipts"
  connector=$(docker run -d "${common[@]}" --network "container:$pg" --cpuset-cpus 0 --user "$(id -u):$(id -g)" \
    -v "$secrets/server.crt:/run/bench.crt:ro" -v "$secrets/password:/run/bench.password:ro" \
    -v "$secrets/receipts:/audit/receipts:rw" "$id" /bench/pg-connector "$name")
  # Wait for the listener, not an extra PostgreSQL session. The server process
  # (particularly the eager native pool) does not retry startup failures.
  for ((n=0; n<10; n++)); do
    if docker exec "$connector" node -e 'const s=require("net").connect(6432,"127.0.0.1",()=>s.end()); s.on("error",()=>process.exit(1))'; then return; fi
    [[ $(docker inspect --format '{{.State.Running}}' "$connector") == true ]] || break
    sleep 0.1
  done
  docker logs "$connector" >&2; return 1
}
