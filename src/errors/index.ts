import boiler from 'dev-boiler';
import type { Request, Response, NextFunction } from 'express';

let _logger: ReturnType<typeof boiler.getLogger> | null = null;
function expressErrorLogger () { return _logger || (_logger = boiler.getLogger('expressError')); }

export interface AppError extends Error {
  statusCode?: number;
  errorObject?: unknown;
  skipWebHookCall?: boolean;
  webhookParams?: Record<string, unknown>;
  /** finalize must answer with this error as is: no webhook, no error redirect */
  noErrorRedirect?: boolean;
}

interface PartnerRequest extends Request {
  isPartner?: boolean;
}

interface LogResponse extends Response {
  log404?: boolean;
}

const REGEXP_URL = /^(https?:\/\/)?([\w-]+\.)+[\w-]+(\/[\w-]*)*$/;

function errorKeysOf (o: unknown): string[] | undefined {
  return o != null && typeof o === 'object' ? Object.keys(o) : undefined;
}

/**
 * Middleware for express to manage errors
 */
function expressErrorHandler (err: AppError, req: Request, res: LogResponse, next: NextFunction): void {
  const statusCode = err.statusCode || 501;
  // A 4xx is the client's mistake (expired link, bad parameter, probe): warn, no stack, so it
  // neither buries real failures nor trips error-level log conditions (B-2026-10-14-17).
  if (statusCode < 500) {
    // The keys of errorObject only: its values can name a user.
    expressErrorLogger().warn(err.message, { statusCode, errorKeys: errorKeysOf(err.errorObject) });
  } else {
    expressErrorLogger().error(err.message, { statusCode, errorKeys: errorKeysOf(err.errorObject), stack: err.stack });
  }
  if (res.headersSent) {
    next(err);
    return;
  }
  res.status(statusCode);
  if (statusCode === 404) {
    res.log404 = true; // tells the logger to keep this 404 in the logs.
  }
  const errorContent: { error: string; errorObject?: unknown } = { error: err.message };
  // SECURITY: `errorObject` is client-facing detail only for deliberate 4xx answers. On a
  // 5xx it is whatever internal object the throwing code attached (upstream responses,
  // webhook settings with their headers, …), so it stays in the log above and is not sent.
  if (err.errorObject && statusCode < 500) errorContent.errorObject = err.errorObject;
  res.json(errorContent);
}

// ---------------- Errors ------------------ //

function unkownRessource (msg: string, obj?: unknown): never {
  const e: AppError = new Error('Ressource not found: ' + msg);
  e.statusCode = 404;
  if (obj) e.errorObject = obj;
  throw e;
}

function unauthorized (msg: string, obj?: unknown): never {
  const e: AppError = new Error('Unauthorized: ' + msg);
  e.statusCode = 401;
  if (obj) e.errorObject = obj;
  throw e;
}

function badRequest (msg: string, obj?: unknown): never {
  const e: AppError = new Error('Bad request: ' + msg);
  e.statusCode = 400;
  if (obj) e.errorObject = obj;
  throw e;
}

function internalError (msg: string, obj?: unknown): never {
  const e: AppError = new Error('Internal Error: ' + msg);
  e.statusCode = 501;
  if (obj) e.errorObject = obj;
  throw e;
}

function serviceError (msg: string, obj?: unknown): never {
  const e: AppError = new Error('Service Error: ' + msg);
  e.statusCode = 501;
  if (obj) e.errorObject = obj;
  throw e;
}

// ----------------- Asserts ---------------- //

/**
 * Throw an error if call is not from Partner backend
 */
function assertFromPartner (req: PartnerRequest): void {
  if (req.isPartner) return;
  const e: AppError = new Error('Unathorized');
  e.statusCode = 401;
  throw e;
}

/**
 * Throws an error a string is not a url
 */
function assertValidURL (url: string, extraMessage = ''): void {
  if (REGEXP_URL.test(url)) return;
  const e: AppError = new Error(`Invalid url "${url}" ${extraMessage}`);
  e.statusCode = 400;
  throw e;
}

/**
 * Throws an error if the partnerId is not in correct format
 */
function assertValidPartnerUserId (partnerUserId: string): void {
  if (partnerUserId != null && validateUserPartnerId(partnerUserId)) return;
  const e: AppError = new Error('Invalid userPartnerId');
  e.statusCode = 400;
  throw e;
}

/**
 * Throws an error if the email is not in correct format
 */
function assertValidEmail (email: string): void {
  if (email != null && validateEmail(email)) return;
  const e: AppError = new Error(`Invalid email "${email}"`);
  e.statusCode = 400;
  throw e;
}

// ----------------  Validators --------------//

/**
 * Helper to validate a userPartnerId
 */
function validateUserPartnerId (userPartnerId: string): boolean {
  return (userPartnerId != null && userPartnerId.length > 3);
}

/**
 * Helper to validate an email
 */
const validateEmail = (email: string): RegExpMatchArray | null => {
  return String(email)
    .toLowerCase()
    .match(
      /^(([^<>()[\]\\.,;:\s@"]+(\.[^<>()[\]\\.,;:\s@"]+)*)|.(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/
    );
};

export {
  expressErrorHandler,
  assertValidEmail,
  assertValidPartnerUserId,
  assertFromPartner,
  assertValidURL,
  unkownRessource,
  unauthorized,
  badRequest,
  internalError,
  serviceError
};
