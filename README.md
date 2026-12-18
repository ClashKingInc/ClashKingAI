# ClashKing Base Studio

Archived inference and editor code.

## Setup

Install Git LFS before cloning (`git lfs install`). After cloning, pull the five whole ONNX models:

```sh
git lfs pull
```

## Inference Server

Requires a recent Rust toolchain, plus `ffmpeg` and `ffprobe` on `PATH` for video.

From the repository root:

```sh
MODELS_DIR="$PWD/models" cargo run --locked --release --manifest-path container/Cargo.toml
```

Endpoints:

- `GET http://127.0.0.1:8080/health`
- `POST http://127.0.0.1:8080/parse` with a JSON body containing `image_base64`

## Web Editor

Requires Node 24. In a separate terminal:

```sh
cd studio/web
npm ci
npm run dev
```

Open `http://127.0.0.1:5180`.

- The editor serves the included artwork locally. Run `npm run assets` in `studio/web` to rebuild the sprite index and check the files.
- Hosted accounts and collaboration are unavailable.

## Optional Runpod GPU Queue Worker

Build the image:

```sh
docker build --platform linux/amd64 -t base-parser .
```

Use the parser JSON as the job input.
