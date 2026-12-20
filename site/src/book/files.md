# Uploads, downloads and static files

Send a file to a Rattle route without converting its bytes to text. The handler decides whether to keep the file; the host stores it and returns an opaque ID. A separate, optional static directory publishes files chosen by the operator.

## Send a file {#send}

From a full checkout, create two separate directories and run the gateway. The host reads these directories; the worker does not need a filesystem mount. Do not point either directory at your project, home, keys or database.

```
mkdir -p .hum/public .hum/uploads
printf 'Hello from Hum\n' > .hum/public/hello.txt
HUM_STATIC_DIR="$PWD/.hum/public" HUM_UPLOAD_DIR="$PWD/.hum/uploads" ./hum dev examples/gateway
```

Open `http://127.0.0.1:4317/` to send a file with the native multipart form. In Rattle, `ui.multipart("/files")` creates the form; use one required file input named `file`. Alternatively, in a second terminal, use a local file of your choice. Raw uploads have an empty display name. A browser form or `curl -F` supplies a display name and can supply a media type.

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

## Publish a static directory {#static}

`curl "$base/static/hello.txt"` reads the example above. With `HUM_STATIC_DIR` enabled, `/static/` accepts only `GET` and `HEAD`. Host authentication still applies. These files do not go through Rattle route guards: publish only files suitable for **every** caller admitted by the host. Keep both directories and their parents under operator control, never writable by untrusted local users.

Hum takes a bounded snapshot at startup. Paths match literal names from that snapshot; there is no directory listing, index fallback, path decoding or filesystem lookup from a URL. A component may contain ASCII letters, digits, dots, underscores and hyphens; it must not start with a dot. Symlinks, hard-linked files and special files are skipped. Known asset types get a server-selected media type; other files download as binary attachments. The snapshot accepts up to 4,096 entries, 16 nested directories, 8 MiB per file and 32 MiB altogether. Restart to pick up asset changes. The public tree and the upload store must not overlap or be configured as symlinks.
