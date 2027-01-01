import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';

// The app-wide Express error handler.
//
// Errors raised by Express's own middleware carry the status they mean:
// body-parser's JSON parser raises a 400 (`expose: true`) for a body that is
// not valid JSON, and a 413 for one over the size limit. This handler used to
// answer every error with a 500, so a client that sent a malformed body got
// "Internal server error" and an ERROR-level log line for its own mistake
// (measured on VM140: PUT /api/chrony/config with a JSON string body). A 4xx
// that the raising middleware marked `expose` now goes back as that status
// with its own message; anything else stays a 500 with the detail kept out
// of the response.

interface HttpishError { status?: unknown; statusCode?: unknown; expose?: unknown; message?: unknown }

export function errorResponse(err: unknown): { status: number; body: { success: false; error: string } } {
  const e = (err ?? {}) as HttpishError;
  const raw = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : 500;
  if (raw >= 400 && raw < 500 && e.expose === true) {
    return { status: raw, body: { success: false, error: typeof e.message === 'string' && e.message ? e.message : 'Bad request' } };
  }
  return { status: 500, body: { success: false, error: 'Internal server error' } };
}

export function apiErrorHandler(logger: Logger) {
  return (err: Error, _req: Request, res: Response, _next: NextFunction): void => {
    const { status, body } = errorResponse(err);
    if (status >= 500) logger.error({ err }, 'Unhandled error');
    else logger.warn({ status, msg: body.error }, 'Rejected request');
    // A streaming endpoint has already sent its headers (CLAUDE.md pattern
    // #5: every module's /install chunks apt-get output), and calling
    // res.status() after that throws ERR_HTTP_HEADERS_SENT from inside this
    // very handler. Express would then fall back to its default handler and
    // destroy the socket, so the client's symptom would be a dropped
    // connection and the real error would be buried under a second one.
    // Ending the response is all that is left to do, and the error is
    // already logged above.
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(status).json(body);
  };
}
