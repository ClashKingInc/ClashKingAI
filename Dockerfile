# syntax=docker/dockerfile:1.7

FROM mwader/static-ffmpeg:7.1 AS ffmpeg

# Runpod uses the same parser and model weights, linked to the CUDA build of ONNX Runtime.
FROM rust:1.91-bookworm AS cuda-builder
WORKDIR /src
COPY container/Cargo.toml container/Cargo.lock /src/
COPY container/src/ /src/src/
RUN cargo build --locked --release --features cuda
# ort rc.11 targets ONNX Runtime 1.23.2.
# Extract native CUDA libraries from the vendor wheel.
ADD --checksum=sha256:4f2d1f720685d729b5258ec1b36dee1de381b8898189908c98cbeecdb2f2b5c2 https://files.pythonhosted.org/packages/6c/d9/b7140a4f1615195938c7e358c0804bb84271f0d6886b5cbf105c6cb58aae/onnxruntime_gpu-1.23.2-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl /tmp/onnxruntime.whl
RUN apt-get update && apt-get install -y --no-install-recommends unzip \
    && unzip -j /tmp/onnxruntime.whl 'onnxruntime/capi/libonnxruntime*.so*' -d /ort

FROM nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04 AS runpod
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libgomp1 python3-venv tini \
    && rm -rf /var/lib/apt/lists/*
COPY --from=cuda-builder /ort/libonnxruntime*.so* /usr/local/lib/
RUN ldconfig
COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
WORKDIR /app
COPY --from=cuda-builder /src/target/release/clashking-parser /app/clashking-parser
COPY models/ /app/onnx_models/
RUN python3 -m venv /opt/runpod && /opt/runpod/bin/pip install --no-cache-dir runpod==1.10.1
COPY runpod/rp_handler.py /app/rp_handler.py
ENV PORT=8080 \
    MODELS_DIR=/app/onnx_models \
    PARSER_VIDEO_FUSION=temporal_median \
    ORT_DYLIB_PATH=/usr/local/lib/libonnxruntime.so.1.23.2 \
    ORT_INTRA_THREADS=4 \
    RUST_LOG=clashking_parser=info
ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["/opt/runpod/bin/python", "-u", "/app/rp_handler.py"]
