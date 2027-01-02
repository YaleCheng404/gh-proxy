import { Buffer } from 'node:buffer';

const HEADER_END = Buffer.from('\r\n\r\n');
const CRLF = Buffer.from('\r\n');
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 8 * 1024;

let customConnector = null;
let cachedConnect = null;

function setSocketConnector(connector) {
  customConnector = connector;
}

function createReader(socket) {
  const reader = socket.readable.getReader();
  let buf = Buffer.alloc(0);
  let eof = false;
  let closed = false;

  async function fill() {
    if (eof) return false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) return (eof = true, false);
      if (value?.byteLength) {
        buf = buf.length ? Buffer.concat([buf, value]) : Buffer.from(value);
        return true;
      }
    }
  }

  function consume(n) {
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  }

  return {
    async readUntil(needle, maxBytes) {
      let from = 0;
      while (true) {
        const idx = buf.indexOf(needle, from);
        if (idx !== -1) {
          if (idx > maxBytes) throw new Error('HTTP header or line exceeds maximum size');
          const out = consume(idx);
          consume(needle.length);
          return out;
        }
        if (buf.length > maxBytes) throw new Error('HTTP header or line exceeds maximum size');
        from = Math.max(0, buf.length - needle.length + 1);
        if (!await fill()) throw new Error('Unexpected EOF while reading HTTP response');
      }
    },
    async readExact(n) {
      while (buf.length < n) {
        if (!await fill()) throw new Error('Unexpected EOF while reading HTTP response body');
      }
      return consume(n);
    },
    async readUpTo(n) {
      if (!buf.length && !await fill()) return null;
      return consume(Math.min(n, buf.length));
    },
    async close() {
      if (closed) return;
      closed = true;
      await reader.cancel().catch(() => {});
      try { reader.releaseLock(); } catch {}
      await Promise.resolve(socket.close()).catch(() => {});
    },
  };
}

function streamFrom(generator, close) {
  const iter = generator();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await iter.next();
        if (done) {
          await close();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        await close();
        controller.error(error);
      }
    },
    async cancel() {
      await close();
      await iter.return?.().catch(() => {});
    },
  });
}

async function writeRequest(socket, target, method, headers, body, contentLength) {
  const lines = [
    `${method} ${target.pathname}${target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    'Connection: close',
    'Accept-Encoding: identity',
  ];
  if (headers) {
    for (const [name, value] of headers) {
      if (name === 'accept-encoding' || name === 'content-length') continue;
      lines.push(`${name}: ${value}`);
    }
  }

  const isBuffered = body instanceof Uint8Array;
  const isStream = body !== null && !isBuffered;
  const chunked = isStream && contentLength === null;
  if (isBuffered) lines.push(`Content-Length: ${body.byteLength}`);
  else if (contentLength !== null) lines.push(`Content-Length: ${contentLength}`);
  else if (chunked) lines.push('Transfer-Encoding: chunked');
  else if (body === null && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    lines.push('Content-Length: 0');
  }

  const writer = socket.writable.getWriter();
  try {
    await writer.write(Buffer.from(`${lines.join('\r\n')}\r\n\r\n`));
    if (isBuffered) {
      if (body.byteLength) await writer.write(body);
    } else if (isStream) {
      for await (const chunk of body) {
        if (!chunk.byteLength) continue;
        if (chunked) {
          await writer.write(Buffer.from(`${chunk.byteLength.toString(16)}\r\n`));
          await writer.write(chunk);
          await writer.write(CRLF);
        } else {
          await writer.write(chunk);
        }
      }
      if (chunked) await writer.write(Buffer.from('0\r\n\r\n'));
    }
  } finally {
    // Keep the write side open while allowHalfOpen is false.
    writer.releaseLock();
  }
}

async function parseResponseHeaders(reader) {
  while (true) {
    const lines = (await reader.readUntil(HEADER_END, MAX_HEADER_BYTES)).toString('utf8').split('\r\n');
    const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(lines[0] ?? '');
    if (!match) throw new Error(`Malformed HTTP status line: ${lines[0]}`);
    const status = Number(match[1]);
    if (status >= 100 && status < 200 && status !== 101) continue;
    if (status < 200 || status > 599) throw new Error(`Invalid HTTP status code: ${status}`);

    const headers = new Headers();
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':');
      if (colon <= 0) throw new Error(`Malformed HTTP header line: ${line}`);
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    return { status, statusText: match[2] ?? '', headers };
  }
}

async function socketFetch(target, { method = 'GET', headers, body = null, contentLength = null } = {}, connectFn) {
  const connect = connectFn ?? customConnector ?? (cachedConnect ??= (await import('cloudflare:sockets')).connect);
  const socket = connect(
    { hostname: target.hostname, port: 443 },
    { secureTransport: 'on', allowHalfOpen: false },
  );
  const reader = createReader(socket);

  try {
    await writeRequest(socket, target, method, headers, body, contentLength);
    const { status, statusText, headers: responseHeaders } = await parseResponseHeaders(reader);
    if (method === 'HEAD' || status === 204 || status === 205 || status === 304) {
      await reader.close();
      return new Response(null, { status, statusText, headers: responseHeaders });
    }

    const te = responseHeaders.get('transfer-encoding')?.toLowerCase() ?? '';
    if (te.split(',').some(part => part.trim() === 'chunked')) {
      responseHeaders.delete('transfer-encoding');
      responseHeaders.delete('content-length');
      return new Response(streamFrom(async function* () {
        let needCrlf = false;
        while (true) {
          if (needCrlf) {
            const crlf = await reader.readExact(2);
            if (crlf[0] !== 13 || crlf[1] !== 10) throw new Error('Malformed chunk terminator');
          }
          const sizeLine = (await reader.readUntil(CRLF, MAX_LINE_BYTES)).toString('utf8');
          const token = sizeLine.split(';', 1)[0].trim();
          if (!/^[0-9a-fA-F]+$/.test(token)) throw new Error(`Malformed chunk size: ${sizeLine}`);
          let remaining = Number.parseInt(token, 16);
          if (remaining === 0) {
            while ((await reader.readUntil(CRLF, MAX_LINE_BYTES)).length) {}
            return;
          }
          while (remaining > 0) {
            const chunk = await reader.readUpTo(remaining);
            if (!chunk) throw new Error('Unexpected EOF inside chunked HTTP response');
            remaining -= chunk.length;
            yield new Uint8Array(chunk);
          }
          needCrlf = true;
        }
      }, reader.close), { status, statusText, headers: responseHeaders });
    }

    const resLength = responseHeaders.get('content-length');
    if (/^\d+$/.test(resLength ?? '')) {
      const total = Number(resLength);
      if (total === 0) {
        await reader.close();
        return new Response(null, { status, statusText, headers: responseHeaders });
      }
      return new Response(streamFrom(async function* () {
        let remaining = total;
        while (remaining > 0) {
          const chunk = await reader.readUpTo(remaining);
          if (!chunk) throw new Error('Unexpected EOF before Content-Length reached');
          remaining -= chunk.length;
          yield new Uint8Array(chunk);
        }
      }, reader.close), { status, statusText, headers: responseHeaders });
    }

    return new Response(streamFrom(async function* () {
      while (true) {
        const chunk = await reader.readUpTo(64 * 1024);
        if (!chunk) return;
        yield new Uint8Array(chunk);
      }
    }, reader.close), { status, statusText, headers: responseHeaders });
  } catch (error) {
    await reader.close();
    throw error;
  }
}

export { socketFetch, setSocketConnector };
