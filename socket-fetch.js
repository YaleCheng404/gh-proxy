const encoder = new TextEncoder();
const decoder = new TextDecoder();

const HEADER_END = encoder.encode('\r\n\r\n');
const CRLF = encoder.encode('\r\n');
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 8 * 1024;
const REQUEST_HEADERS_TO_DROP = new Set([
  'accept-encoding',
  'connection',
  'expect',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

let customConnector = null;
let cachedConnect = null;

function setSocketConnector(connector) {
  customConnector = connector;
}

async function loadConnect(connectFn) {
  if (connectFn) return connectFn;
  if (customConnector) return customConnector;
  if (!cachedConnect) {
    const mod = await import('cloudflare:sockets');
    cachedConnect = mod.connect;
  }
  return cachedConnect;
}

class BufferedReader {
  constructor(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.buffer = new Uint8Array(0);
    this.offset = 0;
    this.eof = false;
    this.closed = false;
  }

  get bufferedLength() {
    return this.buffer.byteLength - this.offset;
  }

  append(chunk) {
    if (!chunk || chunk.byteLength === 0) return;
    const remaining = this.bufferedLength;
    if (remaining === 0) {
      this.buffer = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      this.offset = 0;
      return;
    }
    const merged = new Uint8Array(remaining + chunk.byteLength);
    merged.set(this.buffer.subarray(this.offset), 0);
    merged.set(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk), remaining);
    this.buffer = merged;
    this.offset = 0;
  }

  async fill() {
    if (this.eof) return false;
    const { value, done } = await this.reader.read();
    if (done) {
      this.eof = true;
      return false;
    }
    if (value && value.byteLength > 0) {
      this.append(value);
      return true;
    }
    return this.fill();
  }

  consume(length) {
    const slice = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    if (this.offset === this.buffer.byteLength) {
      this.buffer = new Uint8Array(0);
      this.offset = 0;
    }
    return slice;
  }

  async readUntil(needle, maxBytes) {
    let searchFrom = 0;
    while (true) {
      const idx = indexOfBytes(this.buffer, needle, this.offset + searchFrom);
      if (idx !== -1) {
        const resultLength = idx - this.offset;
        if (resultLength > maxBytes) {
          throw new Error('HTTP header or line exceeds maximum size');
        }
        const data = this.consume(resultLength);
        this.consume(needle.byteLength);
        return data;
      }
      if (this.bufferedLength > maxBytes) {
        throw new Error('HTTP header or line exceeds maximum size');
      }
      searchFrom = Math.max(0, this.bufferedLength - (needle.byteLength - 1));
      const gotData = await this.fill();
      if (!gotData) {
        throw new Error('Unexpected EOF while reading HTTP response');
      }
    }
  }

  async readExact(length) {
    while (this.bufferedLength < length) {
      const gotData = await this.fill();
      if (!gotData) {
        throw new Error('Unexpected EOF while reading HTTP response body');
      }
    }
    return this.consume(length);
  }

  async readUpTo(maxBytes) {
    if (this.bufferedLength === 0) {
      const gotData = await this.fill();
      if (!gotData) return null;
    }
    const size = Math.min(maxBytes, this.bufferedLength);
    return this.consume(size);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.reader.cancel();
    } catch {
      // Ignore cancel errors while tearing down socket
    }
    try {
      this.reader.releaseLock();
    } catch {
      // Ignore release errors
    }
    try {
      await Promise.resolve(this.socket.close());
    } catch {
      // Ignore close errors
    }
  }
}

function indexOfBytes(haystack, needle, fromIndex = 0) {
  const limit = haystack.byteLength - needle.byteLength;
  outer: for (let i = fromIndex; i <= limit; i++) {
    for (let j = 0; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function hasCrlf(value) {
  return value.includes('\r') || value.includes('\n');
}

function toUint8Array(body) {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof body === 'string') return encoder.encode(body);
  return null;
}

function isNonNegativeInt(value) {
  return typeof value === 'string' && /^\d+$/.test(value);
}

function iterHeaderEntries(headers) {
  if (!headers) return [];
  if (headers instanceof Headers) return headers.entries();
  if (Symbol.iterator in headers) return headers;
  return Object.entries(headers);
}

function findHeader(headers, targetLowerName) {
  for (const [name, value] of iterHeaderEntries(headers)) {
    if (String(name).toLowerCase() === targetLowerName) return String(value);
  }
  return null;
}

function buildRequestHead(target, method, headers, bodyInfo) {
  const requestTarget = `${target.pathname || '/'}${target.search}`;
  if (!/^[A-Za-z]+$/.test(method)) {
    throw new Error(`Invalid HTTP method: ${method}`);
  }
  if (hasCrlf(requestTarget) || hasCrlf(target.host)) {
    throw new Error('Invalid characters in request target or host');
  }

  const lines = [`${method} ${requestTarget} HTTP/1.1`];
  lines.push(`Host: ${target.host}`);
  lines.push('Connection: close');
  lines.push('Accept-Encoding: identity');

  let hasContentLength = false;
  for (const [rawName, rawValue] of iterHeaderEntries(headers)) {
    const name = String(rawName);
    const value = String(rawValue);
    const lower = name.toLowerCase();
    if (REQUEST_HEADERS_TO_DROP.has(lower)) continue;
    if (hasCrlf(name) || hasCrlf(value)) continue;
    if (lower === 'content-length') {
      if (bodyInfo.mode === 'buffered' || bodyInfo.mode === 'chunked') continue;
      if (!isNonNegativeInt(value)) continue;
      hasContentLength = true;
    }
    lines.push(`${name}: ${value}`);
  }

  if (bodyInfo.mode === 'buffered') {
    lines.push(`Content-Length: ${bodyInfo.bytes.byteLength}`);
  } else if (bodyInfo.mode === 'chunked') {
    lines.push('Transfer-Encoding: chunked');
  } else if (bodyInfo.mode === 'empty' && !hasContentLength && ['POST', 'PUT', 'PATCH'].includes(method)) {
    lines.push('Content-Length: 0');
  }

  return encoder.encode(`${lines.join('\r\n')}\r\n\r\n`);
}

function classifyBody(method, body, headers) {
  if (body == null || method === 'GET' || method === 'HEAD') {
    return { mode: 'empty' };
  }
  const bytes = toUint8Array(body);
  if (bytes) {
    return { mode: 'buffered', bytes };
  }
  if (typeof body.getReader === 'function') {
    const contentLength = findHeader(headers, 'content-length');
    if (isNonNegativeInt(contentLength)) {
      return { mode: 'stream-fixed', stream: body };
    }
    return { mode: 'chunked', stream: body };
  }
  throw new Error('Unsupported request body type for socket fetch');
}

async function writeRequest(socket, target, method, headers, body) {
  const bodyInfo = classifyBody(method, body, headers);
  const headBytes = buildRequestHead(target, method, headers, bodyInfo);
  const writer = socket.writable.getWriter();
  try {
    await writer.write(headBytes);
    if (bodyInfo.mode === 'buffered' && bodyInfo.bytes.byteLength > 0) {
      await writer.write(bodyInfo.bytes);
    } else if (bodyInfo.mode === 'stream-fixed' || bodyInfo.mode === 'chunked') {
      const bodyReader = bodyInfo.stream.getReader();
      try {
        while (true) {
          const { value, done } = await bodyReader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          if (chunk.byteLength === 0) continue;
          if (bodyInfo.mode === 'chunked') {
            await writer.write(encoder.encode(`${chunk.byteLength.toString(16)}\r\n`));
            await writer.write(chunk);
            await writer.write(CRLF);
          } else {
            await writer.write(chunk);
          }
        }
        if (bodyInfo.mode === 'chunked') {
          await writer.write(encoder.encode('0\r\n\r\n'));
        }
      } finally {
        bodyReader.releaseLock();
      }
    }
  } finally {
    // Do NOT call writer.close() when allowHalfOpen is false; it can tear down reading prematurely.
    writer.releaseLock();
  }
}

async function parseResponseHeaders(reader) {
  while (true) {
    const rawBlock = await reader.readUntil(HEADER_END, MAX_HEADER_BYTES);
    const headerText = decoder.decode(rawBlock);
    const lines = headerText.split('\r\n');
    const statusLine = lines[0] ?? '';
    const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine);
    if (!match) {
      throw new Error(`Malformed HTTP status line: ${statusLine}`);
    }
    const status = Number(match[1]);
    const statusText = match[2] ?? '';

    if (status >= 100 && status <= 199 && status !== 101) {
      continue;
    }
    if (status < 200 || status > 599) {
      throw new Error(`Invalid HTTP status code: ${status}`);
    }

    const headers = new Headers();
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const colon = line.indexOf(':');
      if (colon <= 0) {
        throw new Error(`Malformed HTTP header line: ${line}`);
      }
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      headers.append(name, value);
    }

    return { status, statusText, headers };
  }
}

function createChunkedStream(reader) {
  let remaining = 0;
  let needChunkCrlf = false;
  let finished = false;

  return new ReadableStream({
    async pull(controller) {
      if (finished) {
        controller.close();
        return;
      }
      try {
        while (remaining === 0) {
          if (needChunkCrlf) {
            const crlf = await reader.readExact(2);
            if (crlf[0] !== 13 || crlf[1] !== 10) {
              throw new Error('Malformed chunk terminator in HTTP response');
            }
            needChunkCrlf = false;
          }
          const sizeLineBytes = await reader.readUntil(CRLF, MAX_LINE_BYTES);
          const sizeLine = decoder.decode(sizeLineBytes);
          const sizeToken = sizeLine.split(';', 1)[0].trim();
          if (!/^[0-9a-fA-F]+$/.test(sizeToken)) {
            throw new Error(`Malformed chunk size: ${sizeLine}`);
          }
          const chunkSize = Number.parseInt(sizeToken, 16);
          if (chunkSize === 0) {
            while (true) {
              const trailerLine = await reader.readUntil(CRLF, MAX_LINE_BYTES);
              if (trailerLine.byteLength === 0) break;
            }
            finished = true;
            await reader.close();
            controller.close();
            return;
          }
          remaining = chunkSize;
        }

        const chunk = await reader.readUpTo(remaining);
        if (!chunk) {
          throw new Error('Unexpected EOF inside chunked HTTP response');
        }
        remaining -= chunk.byteLength;
        if (remaining === 0) {
          needChunkCrlf = true;
        }
        controller.enqueue(chunk.slice());
      } catch (error) {
        finished = true;
        await reader.close();
        controller.error(error);
      }
    },
    async cancel() {
      finished = true;
      await reader.close();
    },
  });
}

function createFixedLengthStream(reader, totalLength) {
  let remaining = totalLength;
  let finished = false;

  return new ReadableStream({
    async pull(controller) {
      if (finished) {
        controller.close();
        return;
      }
      try {
        const chunk = await reader.readUpTo(remaining);
        if (!chunk) {
          throw new Error('Unexpected EOF before Content-Length reached');
        }
        remaining -= chunk.byteLength;
        controller.enqueue(chunk.slice());
        if (remaining === 0) {
          finished = true;
          await reader.close();
          controller.close();
        }
      } catch (error) {
        finished = true;
        await reader.close();
        controller.error(error);
      }
    },
    async cancel() {
      finished = true;
      await reader.close();
    },
  });
}

function createCloseDelimitedStream(reader) {
  let finished = false;

  return new ReadableStream({
    async pull(controller) {
      if (finished) {
        controller.close();
        return;
      }
      try {
        const chunk = await reader.readUpTo(64 * 1024);
        if (!chunk) {
          finished = true;
          await reader.close();
          controller.close();
          return;
        }
        controller.enqueue(chunk.slice());
      } catch (error) {
        finished = true;
        await reader.close();
        controller.error(error);
      }
    },
    async cancel() {
      finished = true;
      await reader.close();
    },
  });
}

async function socketFetch(target, { method = 'GET', headers, body = null } = {}, connectFn) {
  const url = target instanceof URL ? target : new URL(String(target));
  const upperMethod = method.toUpperCase();
  const connect = await loadConnect(connectFn);
  const socket = connect(
    { hostname: url.hostname, port: Number(url.port) || 443 },
    { secureTransport: 'on', allowHalfOpen: false },
  );
  const reader = new BufferedReader(socket);

  try {
    await writeRequest(socket, url, upperMethod, headers, body);
    const { status, statusText, headers: responseHeaders } = await parseResponseHeaders(reader);

    if (upperMethod === 'HEAD' || status === 204 || status === 205 || status === 304) {
      await reader.close();
      return new Response(null, { status, statusText, headers: responseHeaders });
    }

    const transferEncoding = responseHeaders.get('transfer-encoding')?.toLowerCase() ?? '';
    if (transferEncoding.split(',').map(part => part.trim()).includes('chunked')) {
      responseHeaders.delete('transfer-encoding');
      responseHeaders.delete('content-length');
      return new Response(createChunkedStream(reader), { status, statusText, headers: responseHeaders });
    }

    const contentLength = responseHeaders.get('content-length');
    if (isNonNegativeInt(contentLength)) {
      const length = Number(contentLength);
      if (length === 0) {
        await reader.close();
        return new Response(null, { status, statusText, headers: responseHeaders });
      }
      return new Response(createFixedLengthStream(reader, length), { status, statusText, headers: responseHeaders });
    }

    return new Response(createCloseDelimitedStream(reader), { status, statusText, headers: responseHeaders });
  } catch (error) {
    await reader.close();
    throw error;
  }
}

export { socketFetch, setSocketConnector };
