import { NextFunction, Request, Response } from "express";

export function getRequestIdMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const header = req.headers["idempotency-key"];
  if (typeof header === "string" && header.trim()) {
    req.requestId = header.trim();
    return next();
  }

  const body = req.body?.requestId;
  if (typeof body === "string" && body.trim()) {
    req.requestId = body.trim();
  }
  next();
}
