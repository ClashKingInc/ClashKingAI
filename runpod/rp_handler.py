"""Deliver Runpod queue jobs to the local Rust CUDA parser."""

import json
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import runpod

PARSER_URL = "http://127.0.0.1:8080"


def handler(job):
    payload = job.get("input")
    if not isinstance(payload, dict):
        return {"status": 400, "body": {"error": "Expected an input object."}}
    data = json.dumps(payload).encode()
    request = Request(
        f"{PARSER_URL}/parse",
        data=data,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urlopen(request, timeout=85) as response:
            return {"status": response.status, "body": json.load(response)}
    except HTTPError as response:
        with response:
            try:
                body = json.load(response)
            except ValueError:
                body = {"error": "Rust parser rejected the request."}
            return {"status": response.code, "body": body}
    except (URLError, TimeoutError):
        return {"status": 503, "body": {"error": "Rust parser unavailable."}}


def main():
    # A worker starts polling only once the Rust process has initialized all its model sessions.
    with subprocess.Popen(["/app/clashking-parser"]) as parser:
        try:
            for _ in range(120):
                if parser.poll() is not None:
                    raise RuntimeError("Rust parser exited before it became ready.")
                try:
                    with urlopen(f"{PARSER_URL}/health", timeout=1):
                        break
                except (URLError, TimeoutError):
                    time.sleep(0.25)
            else:
                raise RuntimeError("Rust parser did not become ready.")
            runpod.serverless.start({"handler": handler})
        finally:
            if parser.poll() is None:
                parser.terminate()


if __name__ == "__main__":
    main()
