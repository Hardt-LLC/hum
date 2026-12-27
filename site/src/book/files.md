# Uploads, downloads and static files

Send a file to a Rattle route without converting its bytes to text. The handler decides whether to keep the file; the host stores it and returns an opaque ID. A separate, optional static directory publishes files chosen by the operator.

## Send a file {#send}

This walkthrough uses the hosted gateway. On the [native listener](native.html#objects), the entire request body, including multipart boundaries and headers, must fit within 65,536 bytes.

From a full checkout, create two separate directories and run the gateway. The host reads these directories; the worker does not need a filesystem mount. Do not point either directory at your project, home, keys or database.

```
mkdir -p .hum/public .hum/uploads
printf 'Hello from Hum\n' > .hum/public/hello.txt
HUM_STATIC_DIR="$PWD/.hum/public" HUM_UPLOAD_DIR="$PWD/.hum/uploads" ./hum dev examples/gateway
```

Open `http://127.0.0.1:4317/` to send a file with the HTML multipart form. In Rattle, `ui.multipart("/files")` creates the form; use one required file input named `file`. Alternatively, in a second terminal, use a local file of your choice. Raw uploads have an empty display name. A browser form or `curl -F` supplies a display name and can supply a media type.

```
base=http://127.0.0.1:4317
curl --data-binary @picture.png -H 'Content-Type: application/octet-stream' "$base/files"
curl -F 'file=@picture.png;type=image/png' "$base/files"
```

Each successful request returns **201 Created** with `id`, `name`, `content_type` and `size` (bytes). Copy the ID from one receipt, then request `/files/` followed by that ID:

```
read -r id
curl -I "$base/files/$id"
curl --fail "$base/files/$id" -o downloaded.png
cmp picture.png downloaded.png
```

`HEAD` returns the same content length without a body. Downloads are attachments of type `application/octet-stream`, regardless of the file name or declared type. Hum does not infer content safety from either. If the host requires an access key, add `-H "Authorization: Bearer $HUM_KEY"` to each curl request.

## Let the route decide {#handlers}

Register a write handler for the upload and a read handler for the download. A caller cannot send ordinary JSON in place of file metadata. A route that returns an error or any other response instead of `save_upload()` does not create a file.

```rt app/src/main.rt
#![dialect(Rust)]

use hum::{Request, Response, Router};

fn save(_: &mut (), req: &Request) -> Response {
    let Some(file) = req.upload() else { return Response::error(415, "Expected a file"); };
    if file.size() == 0 { return Response::error(400, "Choose a nonempty file"); }
    Response::save_upload()
}

fn download(_: &(), req: &Request) -> Response {
    Response::download(req.params().single("id").unwrap())
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(());
    app.post("/files", save);
    app.read("/files/:id", download);
    app.run()
}
```

`req.upload()` borrows the metadata for this request. Read `id()`, `name()`, `content_type()` or `size()`; file bytes never enter the worker protocol. Only a successful host save makes the ID downloadable. Unknown IDs return **404**. An ID is a lookup key, not permission: if files belong to different users, check `req.user()` and your application's ownership records before returning `Response::download`. The gateway example shares files with callers allowed to use its routes.

When a stored or SQL handler returns `save_upload()`, the host saves the bytes before committing the proposed state change, even if the client disconnects. A failed save rolls that change back. A later database failure can leave an unreferenced file. For in-memory `run()` handlers there is no automatic rollback.

## Serve a private illustration {#png}

Use `Response::save_png()` for a JSON receipt or `Response::save_png_redirect("/posts/4")` for a local form redirect. Save `req.upload().id()` in the same SQL request. Return `Response::inline_png(id)` from a read handler **after** checking who may see the post. Only PNG objects saved through the validating path are eligible for inline display. `ui.image(path, description)` renders an image with alternative text. See the [Fieldnotes example](fieldnotes.html#community).

In addition to the file limit, images must be static, non-interlaced 8-bit grayscale or RGB, optionally with alpha. The host allows up to 2,048 pixels per side, 1,048,576 pixels total and 1,024 chunks per PNG. The host validates checksums, compressed data and scanlines, strips metadata and refuses invalid images with `422` before committing SQL. The receipt size describes the submitted file, not the stored image.

## Know the limits {#limits}

One upload carries at most **1 MiB** of file bytes, including when sent in chunks. Multipart input must contain exactly one file part named `file` with a quoted, nonempty filename (at most 255 UTF-8 bytes and no path separators or control characters). The boundary is limited to 70 characters and part headers to 4 KiB. Additional fields, nested forms, transfer encodings within parts and malformed envelopes are rejected. Use raw `application/octet-stream` when a name is unnecessary. A zero-byte file is valid unless the route rejects it.

The upload directory must already exist, be writable by the host and be dedicated to a single running host. IDs and bytes survive a restart with the same directory. No client filename is used on disk and no existing object is overwritten. A full store (1,024 objects or 64 MiB of file data) rejects new saves with **507**; an oversized request receives **413**. Use a storage quota if you also need a limit on filesystem overhead. Stop the host before archiving or pruning the directory. A crash during a save can leave a staging file or an unacknowledged object; application state and file storage do not form one transaction.

## Store uploads in a private S3 bucket {#s3}

To share files across hosts or keep them off the application disk, install the `s3` adapter with `./hum add s3`. Create a dedicated **private** bucket on a service that supports path-style S3 requests, Signature Version 4 and conditional `PutObject` with `If-None-Match: *`. Do not enable anonymous reads. Grant the host `s3:PutObject` and `s3:GetObject` on `arn:aws:s3:::YOUR-BUCKET/hum/*`. Hum does not create or list buckets, delete objects, or need administrative credentials.

Create a private regular JSON file outside your project, public assets and image build context. Only its absolute path goes in `HUM_S3`. The following values illustrate its shape; supply credentials using your secret manager, not a command line or a checked-in file.

```json
{
  "endpoint": "https://s3.us-east-1.amazonaws.com",
  "region": "us-east-1",
  "bucket": "my-private-hum-uploads",
  "accessKeyId": "YOUR_ACCESS_KEY_ID",
  "secretAccessKey": "YOUR_SECRET_ACCESS_KEY"
}
```

For temporary credentials include a `sessionToken` string. Set the file mode to `0400` or `0600`; symlinks, hard links, macOS ACLs and group/world-readable files are rejected. Keep parent directories under operator control. For a release, run `./hum add s3` **before** building the image, mount the file read-only where the host user (UID 1000 in the supplied image) can read it, and set `HUM_S3` to the path **inside** the container. For example, locally:

```
unset HUM_UPLOAD_DIR
HUM_S3=/absolute/private/uploads.json ./hum dev examples/gateway
```

Use the same routes, forms, IDs and receipts as local storage. All hosts sharing files need the same bucket; switching stores does not migrate existing IDs. The endpoint must be a canonical HTTPS origin, without credentials, a path, query or fragment. TLS certificates are verified. Plain HTTP is accepted only on literal loopback IP addresses for local testing. Hum uses no environment credentials or AWS profiles and never follows a redirect or returns a signed URL. Restart the host after rotating credentials.

The 1 MiB per-file limit and inline PNG checks apply to both adapters. Hum enforces local aggregate quotas only for the directory adapter; set object-store quotas, retention and lifecycle policies at the provider. Only Hum should write the `hum/` prefix. Binary downloads and verified inline PNGs pass through the authorized host route, with host-selected headers. The host gives each object-store request five seconds and does not retry a write. A duplicate ID fails with **409**; a failed write or timeout returns **503** and prevents the proposed SQL or stored-state change from committing. A lost acknowledgment or later database failure can leave an unreferenced object. Reconcile storage against application records before deleting anything.

## Publish a static directory {#static}

`curl "$base/static/hello.txt"` reads the example above. With `HUM_STATIC_DIR` enabled, `/static/` accepts only `GET` and `HEAD`. Host authentication still applies. These files do not go through Rattle route guards: publish only files suitable for **every** caller admitted by the host. Keep both directories and their parents under operator control, never writable by untrusted local users.

Hum takes a bounded snapshot at startup. Paths match literal names from that snapshot; there is no directory listing, index fallback, path decoding or filesystem lookup from a URL. A component may contain ASCII letters, digits, dots, underscores and hyphens; it must not start with a dot. Symlinks, hard-linked files and special files are skipped. Known asset types get a server-selected media type; other files download as binary attachments. The snapshot accepts up to 4,096 entries, 16 nested directories, 8 MiB per file and 32 MiB altogether. Restart to pick up asset changes. The public tree and the upload store must not overlap or be configured as symlinks.
