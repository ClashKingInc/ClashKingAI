import type { Plugin } from "vite";
import { Effect } from "effect";
import { errorToResponse } from "./errors";
import * as studio from "./studio";

async function route(request: Request): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);
  const [, , action, id, mode] = pathname.split("/");
  if (request.method === "GET") {
    switch (pathname) {
      case "/api/demo": return Response.json(studio.getDemoScan());
      case "/api/catalog/inventory": return Response.json(studio.getInventory(searchParams.get("th")));
      case "/api/catalog/sceneries": return Response.json(studio.getSceneries());
      case "/api/spells": return Response.json(studio.getSpells(searchParams.get("mode")));
      case "/api/armies/presets": return Response.json(studio.getPresets());
    }
    if (action === "source" && id) {
      const source = await studio.loadSourceMedia(id);
      if (source) return new Response(source.body as BodyInit, { headers: { "Content-Type": source.contentType } });
    }
    if (action === "suggest" && id && mode)
      return Effect.runPromise(studio.handleSuggest(request, id, mode).pipe(Effect.catch(e => Effect.succeed(errorToResponse(e)))));
  }
  if (request.method === "POST") {
    const operation = pathname === "/api/import" ? studio.handleImport(request)
      : pathname === "/api/layout" ? studio.handleLayout(request)
      : pathname.startsWith("/api/player/import/") ? studio.handlePlayerImport(request) : null;
    if (operation) return Effect.runPromise(operation.pipe(Effect.catch(e => Effect.succeed(errorToResponse(e)))));
  }
  return Response.json({ error: "Unavailable in the local editor." }, { status: 404 });
}

export const localApi: Plugin = {
  name: "local-studio",
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      if (!req.url?.startsWith("/api/")) return next();
      // This editor has no login. Keep other sites from submitting jobs to the local parser.
      const origin = "http://127.0.0.1:5180";
      if (req.headers.host !== "127.0.0.1:5180" || (req.headers.origin && req.headers.origin !== origin)) {
        res.writeHead(403).end();
        return;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 95 * 1024 * 1024) return void res.writeHead(413).end();
          chunks.push(chunk);
        }
        const response = await route(new Request(origin + req.url, {
          method: req.method, headers: req.headers as Record<string, string>,
          body: chunks.length ? Buffer.concat(chunks) : undefined,
        }));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch {
        res.writeHead(500).end(JSON.stringify({ error: "Local request failed." }));
      }
    });
  },
};
