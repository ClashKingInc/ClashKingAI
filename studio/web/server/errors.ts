import { Data } from "effect";

export class ValidationError extends Data.TaggedError("ValidationError")<{
  readonly message: string;
}> {}

export class ContainerUpstreamError extends Data.TaggedError("ContainerUpstreamError")<{
  readonly message: string;
  readonly status: number;
  readonly shard: string;
}> {}

export class ServiceUnavailableError extends Data.TaggedError("ServiceUnavailableError")<{
  readonly message: string;
}> {}

export class NotFoundError extends Data.TaggedError("NotFoundError")<{
  readonly path: string;
}> {}

export type LabApiError =
  | ValidationError
  | ContainerUpstreamError
  | ServiceUnavailableError
  | NotFoundError;

export function errorToResponse(error: LabApiError): Response {
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  };
  switch (error._tag) {
    case "ValidationError":
      return Response.json({ error: error.message }, { status: 400, headers });
    case "ContainerUpstreamError":
      return Response.json(
        { error: error.message, shard: error.shard },
        { status: error.status, headers },
      );
    case "ServiceUnavailableError":
      return Response.json({ error: error.message }, { status: 503, headers });
    case "NotFoundError":
      return Response.json({ error: `Not found: ${error.path}` }, { status: 404, headers });
  }
}
