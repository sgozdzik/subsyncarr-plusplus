import { Socket, connect as netConnect } from 'net';
import { TLSSocket, connect as tlsConnect } from 'tls';

export interface NntpConfig {
  host: string;
  port: number;
  ssl: boolean;
  username: string;
  password: string;
  /** Connections kept open at most (the provider's limit is shared with SABnzbd). */
  connections: number;
}

const COMMAND_TIMEOUT_MS = 30000;
const IDLE_CLOSE_MS = 60000;
const TERMINATOR = Buffer.from('\r\n.\r\n');

export class NntpError extends Error {
  constructor(
    message: string,
    public code?: number,
  ) {
    super(message);
  }
}

/** One NNTP connection: status lines and dot-terminated multi-line bodies, binary-safe. */
class NntpConnection {
  private buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private closedError: Error | null = null;
  lastUsed = Date.now();

  private constructor(private socket: Socket | TLSSocket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.wake();
    });
    const fail = (error: Error) => {
      this.closedError = this.closedError || error;
      this.wake();
    };
    socket.on('error', fail);
    socket.on('close', () => fail(new NntpError('connection closed')));
  }

  static async open(config: NntpConfig): Promise<NntpConnection> {
    const socket = await new Promise<Socket | TLSSocket>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      const s: Socket | TLSSocket = config.ssl
        ? tlsConnect({ host: config.host, port: config.port, servername: config.host }, () => resolve(s))
        : netConnect({ host: config.host, port: config.port }, () => resolve(s));
      s.once('error', onError);
      s.setTimeout(COMMAND_TIMEOUT_MS, () => s.destroy(new NntpError('connection timed out')));
    });
    const connection = new NntpConnection(socket);
    const greeting = await connection.readLine();
    if (!/^20[01]/.test(greeting)) {
      connection.close();
      throw new NntpError(`server said: ${greeting}`);
    }
    if (config.username) {
      const user = await connection.command(`AUTHINFO USER ${config.username}`);
      if (user.startsWith('381')) {
        const pass = await connection.command(`AUTHINFO PASS ${config.password}`);
        if (!pass.startsWith('281')) {
          connection.close();
          throw new NntpError(`login refused: ${pass.replace(/PASS .*/i, 'PASS ***')}`, parseInt(pass, 10));
        }
      } else if (!user.startsWith('281')) {
        connection.close();
        throw new NntpError(`login refused: ${user}`, parseInt(user, 10));
      }
    }
    return connection;
  }

  get alive(): boolean {
    return !this.closedError && !this.socket.destroyed;
  }

  private wake() {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  private async waitForData(): Promise<void> {
    if (this.closedError) {
      throw this.closedError;
    }
    await new Promise<void>((resolve) => (this.waiter = resolve));
    if (this.closedError && this.buffer.length === 0) {
      throw this.closedError;
    }
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const end = this.buffer.indexOf('\r\n');
      if (end >= 0) {
        const line = this.buffer.toString('latin1', 0, end);
        this.buffer = this.buffer.subarray(end + 2);
        return line;
      }
      await this.waitForData();
    }
  }

  /** Reads a dot-terminated block and undoes dot-stuffing. */
  private async readBlock(maxBytes: number): Promise<Buffer> {
    for (;;) {
      // The block may be empty: then it is just ".\r\n".
      if (this.buffer.length >= 3 && this.buffer[0] === 0x2e && this.buffer[1] === 0x0d && this.buffer[2] === 0x0a) {
        this.buffer = this.buffer.subarray(3);
        return Buffer.alloc(0);
      }
      const end = this.buffer.indexOf(TERMINATOR);
      if (end >= 0) {
        const raw = this.buffer.subarray(0, end + 2);
        this.buffer = this.buffer.subarray(end + TERMINATOR.length);
        return unstuff(raw);
      }
      if (this.buffer.length > maxBytes) {
        this.close();
        throw new NntpError('article too large');
      }
      await this.waitForData();
    }
  }

  async command(line: string): Promise<string> {
    this.lastUsed = Date.now();
    this.socket.write(`${line}\r\n`);
    return this.readLine();
  }

  async body(messageId: string, maxBytes = 8 * 1024 * 1024): Promise<Buffer> {
    const id = messageId.startsWith('<') ? messageId : `<${messageId}>`;
    const status = await this.command(`BODY ${id}`);
    if (!status.startsWith('222')) {
      throw new NntpError(`article ${id}: ${status}`, parseInt(status, 10));
    }
    const data = await this.readBlock(maxBytes);
    this.lastUsed = Date.now();
    return data;
  }

  close() {
    if (!this.socket.destroyed) {
      try {
        this.socket.write('QUIT\r\n');
      } catch {
        // ignore
      }
      this.socket.destroy();
    }
  }
}

function unstuff(raw: Buffer): Buffer {
  // Lines starting with ".." lost their first dot in transit.
  if (raw.indexOf('\n..') < 0 && !(raw[0] === 0x2e && raw[1] === 0x2e)) {
    return raw;
  }
  const out = Buffer.allocUnsafe(raw.length);
  let o = 0;
  let lineStart = true;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (lineStart && c === 0x2e && raw[i + 1] === 0x2e) {
      lineStart = false;
      continue;
    }
    out[o++] = c;
    lineStart = c === 0x0a;
  }
  return out.subarray(0, o);
}

/** A small pool: up to `connections` sockets, reused, closed after a minute without use. */
export class NntpPool {
  private idle: NntpConnection[] = [];
  private open = 0;
  private queue: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(private config: NntpConfig) {}

  get configKey(): string {
    const c = this.config;
    return `${c.host}:${c.port}:${c.ssl}:${c.username}:${c.password.length}:${c.connections}`;
  }

  private async acquire(): Promise<NntpConnection> {
    for (;;) {
      const ready = this.idle.pop();
      if (ready) {
        if (ready.alive) {
          return ready;
        }
        this.open--;
        continue;
      }
      if (this.open < Math.max(1, this.config.connections)) {
        this.open++;
        try {
          return await NntpConnection.open(this.config);
        } catch (error) {
          this.open--;
          this.next();
          throw error;
        }
      }
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
  }

  private release(connection: NntpConnection, healthy: boolean) {
    if (healthy && connection.alive) {
      this.idle.push(connection);
    } else {
      connection.close();
      this.open--;
    }
    this.next();
    this.scheduleIdleClose();
  }

  private next() {
    const resolve = this.queue.shift();
    resolve?.();
  }

  private scheduleIdleClose() {
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      const now = Date.now();
      this.idle = this.idle.filter((c) => {
        if (now - c.lastUsed >= IDLE_CLOSE_MS) {
          c.close();
          this.open--;
          return false;
        }
        return true;
      });
      if (this.idle.length) {
        this.scheduleIdleClose();
      }
    }, IDLE_CLOSE_MS);
    this.timer.unref?.();
  }

  /** Raw (still yEnc-encoded) body of one article. */
  async body(messageId: string): Promise<Buffer> {
    const connection = await this.acquire();
    try {
      const data = await connection.body(messageId);
      this.release(connection, true);
      return data;
    } catch (error) {
      // A missing article leaves the connection usable; anything else drops it.
      const code = error instanceof NntpError ? error.code : undefined;
      this.release(connection, code === 430 || code === 423);
      throw error;
    }
  }

  /** Opens one connection and logs in, to check the settings. */
  async test(): Promise<void> {
    const connection = await NntpConnection.open(this.config);
    connection.close();
  }

  close() {
    this.idle.forEach((c) => c.close());
    this.open -= this.idle.length;
    this.idle = [];
  }
}
