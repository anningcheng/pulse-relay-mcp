import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';

/**
 * Bridge a Web Standard Fetch `Request` directly into an Express 5 app and
 * stream the result back as a Web Standard `Response` (including live SSE).
 *
 * Works both in Cloudflare Workers (with `nodejs_compat`) and in Node.js unit tests.
 */
export async function handleFetchWithExpress(app, request) {
  const urlObj = new URL(request.url);
  const method = request.method.toUpperCase();

  const headers = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  if (!headers.host && urlObj.host) {
    headers.host = urlObj.host;
  }

  // Buffer body once so Express body-parsers (`express.json` / `express.urlencoded`) work identically.
  let bodyBuf = Buffer.alloc(0);
  if (method !== 'GET' && method !== 'HEAD') {
    const ab = await request.arrayBuffer();
    bodyBuf = Buffer.from(ab);
    if (bodyBuf.length > 0 && !headers['content-length']) {
      headers['content-length'] = String(bodyBuf.length);
    }
  }

  const req = new Readable({
    read() {
      if (bodyBuf.length > 0) {
        this.push(bodyBuf);
        bodyBuf = Buffer.alloc(0);
      }
      this.push(null);
    },
  });

  req.method = method;
  req.url = urlObj.pathname + urlObj.search;
  req.originalUrl = req.url;
  req.headers = headers;
  req.rawHeaders = Object.entries(headers).flat();
  req.complete = false;
  req.on('end', () => {
    req.complete = true;
  });
  req.httpVersion = '1.1';
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  const mockSocket = new PassThrough();
  mockSocket.remoteAddress = headers['cf-connecting-ip'] || headers['x-forwarded-for'] || '127.0.0.1';
  mockSocket.encrypted = urlObj.protocol === 'https:';
  req.socket = mockSocket;
  req.connection = mockSocket;

  let statusCode = 200;
  const resHeaders = new Headers();
  let headersResolved = false;
  let streamController = null;
  const preOpenChunks = [];
  let streamClosed = false;

  let resolveResponse;
  const responsePromise = new Promise((resolve) => {
    resolveResponse = resolve;
  });

  const bodyStream = new ReadableStream({
    start(controller) {
      streamController = controller;
      while (preOpenChunks.length > 0) {
        controller.enqueue(preOpenChunks.shift());
      }
      if (streamClosed) {
        try { controller.close(); } catch {}
      }
    },
    cancel() {
      res.destroyed = true;
      res.emit('close');
    },
  });

  const emitResponseIfNeeded = () => {
    if (headersResolved) return;
    headersResolved = true;
    res.headersSent = true;
    resolveResponse(
      new Response(method === 'HEAD' || statusCode === 204 || statusCode === 304 ? null : bodyStream, {
        status: statusCode,
        headers: resHeaders,
      }),
    );
  };

  const enqueueChunk = (chunk, encoding = 'utf8') => {
    if (chunk == null || streamClosed || res.destroyed) return;
    const bytes = typeof chunk === 'string'
      ? Buffer.from(chunk, encoding)
      : (chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk)));
    if (bytes.length === 0) return;
    if (streamController) {
      try { streamController.enqueue(bytes); } catch {}
    } else {
      preOpenChunks.push(bytes);
    }
  };

  const res = new EventEmitter();
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.locals = {};
  res.req = req;

  res.setHeader = (name, value) => {
    const key = String(name).toLowerCase();
    if (Array.isArray(value)) {
      resHeaders.delete(key);
      for (const v of value) resHeaders.append(key, String(v));
    } else {
      resHeaders.set(key, String(value));
    }
    return res;
  };
  res.getHeader = (name) => resHeaders.get(String(name).toLowerCase()) ?? undefined;
  res.getHeaders = () => Object.fromEntries(resHeaders.entries());
  res.hasHeader = (name) => resHeaders.has(String(name).toLowerCase());
  res.removeHeader = (name) => { resHeaders.delete(String(name).toLowerCase()); };

  res.writeHead = (code, reasonOrHeaders, maybeHeaders) => {
    statusCode = code;
    res.statusCode = code;
    const hdrs = typeof reasonOrHeaders === 'object' ? reasonOrHeaders : maybeHeaders;
    if (hdrs && typeof hdrs === 'object') {
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) res.setHeader(k, v);
      }
    }
    return res;
  };

  res.flushHeaders = () => {
    statusCode = res.statusCode || statusCode;
    emitResponseIfNeeded();
  };

  res.write = (chunk, encoding, cb) => {
    if (typeof encoding === 'function') {
      cb = encoding;
      encoding = 'utf8';
    }
    statusCode = res.statusCode || statusCode;
    emitResponseIfNeeded();
    enqueueChunk(chunk, encoding);
    if (typeof cb === 'function') cb();
    return true;
  };

  res.end = (chunk, encoding, cb) => {
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = undefined;
    } else if (typeof encoding === 'function') {
      cb = encoding;
      encoding = 'utf8';
    }
    if (!res.writableEnded) {
      statusCode = res.statusCode || statusCode;
      emitResponseIfNeeded();
      if (chunk !== undefined) enqueueChunk(chunk, encoding);
      res.writableEnded = true;
      streamClosed = true;
      if (streamController) {
        try { streamController.close(); } catch {}
      }
      res.emit('finish');
      res.emit('close');
    }
    if (typeof cb === 'function') cb();
    return res;
  };

  // Propagate client disconnect from Fetch signal into Express `res.on('close')`
  if (request.signal) {
    const onAbort = () => {
      res.destroyed = true;
      if (!res.writableEnded) {
        res.emit('close');
      }
    };
    if (request.signal.aborted) {
      onAbort();
    } else {
      request.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  // Dispatch into Express 5 application
  app(req, res, (err) => {
    if (err && !res.writableEnded) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: { message: err?.message || 'Internal server error', type: 'server_error' } }));
    } else if (!res.writableEnded) {
      res.statusCode = 404;
      res.end('Not Found');
    }
  });

  return responsePromise;
}
