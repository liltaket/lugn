import { createSocket, type Socket } from 'node:dgram';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A Cleverio LB100 native firmware on the loopback interface: control on a
 * UDP port with the 52-byte status reply, realtime frames on another, and
 * `GET /info` / `POST /calib` over HTTP. The parsing and the reply follow the
 * firmware's core/proto.c byte for byte, written separately from Lugn's
 * encoders so a test compares the two.
 */
export class FakeLb100 {
  alive = true;
  bootId = 0x1234_5678;
  uptimeS = 100;
  firmware: [number, number, number] = [0, 1, 19];
  resetReason = 0;
  rssi = -48;
  confirmed = true;
  on = false;
  base = 1;
  /** Kept while off, as on the lamp. */
  permille = 500;
  kelvin = 4000;
  rgb: [number, number, number] = [65535, 65535, 65535];
  commandGeneration = 0;
  streamLive = false;
  /** Station MAC (0.1.25+): appended to the status frame; null sends 52 bytes. */
  mac: string | null = null;
  /** Fields merged into (or, as undefined, removed from) the `/info` body. */
  infoOverrides: Record<string, unknown> = {};
  readonly control: Buffer[] = [];
  readonly frames: Buffer[] = [];
  readonly calibPosts: string[] = [];
  infoReads = 0;
  controlPort = 0;
  streamPort = 0;
  httpPort = 0;
  private readonly controlSocket: Socket = createSocket('udp4');
  private readonly streamSocket: Socket = createSocket('udp4');
  private readonly http: Server;

  constructor(readonly host = '127.0.0.1') {
    this.controlSocket.on('message', (message, remote) => {
      this.control.push(message);
      if (!this.alive) return;
      const reply = this.handle(message);
      if (reply)
        this.controlSocket.send(reply, remote.port, remote.address, () => {});
    });
    this.streamSocket.on('message', (message) => {
      this.frames.push(message);
      if (this.alive) this.streamLive = true;
    });
    this.http = createServer((request, response) => {
      if (!this.alive) {
        request.socket.destroy();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://lamp');
      if (request.method === 'GET' && url.pathname === '/info') {
        this.infoReads++;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(this.info()));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/calib') {
        this.calibPosts.push(url.search.slice(1));
        response.writeHead(200);
        response.end('ok');
        return;
      }
      response.writeHead(404);
      response.end();
    });
  }

  async start(): Promise<void> {
    const bind = (socket: Socket) =>
      new Promise<number>((resolve) =>
        socket.bind(0, this.host, () => resolve(socket.address().port)),
      );
    this.controlPort = await bind(this.controlSocket);
    this.streamPort = await bind(this.streamSocket);
    await new Promise<void>((resolve) =>
      this.http.listen(0, this.host, resolve),
    );
    this.httpPort = (this.http.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.controlSocket.close();
    this.streamSocket.close();
    this.http.closeAllConnections();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  /** A restart: a new boot id, RAM state back to the defaults. */
  reboot(): void {
    this.bootId = (this.bootId + 0x0101_0101) >>> 0;
    this.uptimeS = 1;
    this.resetReason = 1;
    this.on = false;
    this.base = 1;
    this.permille = 500;
    this.kelvin = 4000;
    this.rgb = [65535, 65535, 65535];
    this.commandGeneration = 0;
    this.streamLive = false;
  }

  /** The unsolicited status frame (seq 0) to a listener on 127.0.0.1. */
  announce(port: number): Promise<void> {
    return new Promise((resolve) =>
      this.controlSocket.send(this.status(0, 0), port, '127.0.0.1', () =>
        resolve(),
      ),
    );
  }

  /** Control datagrams of one command. */
  sent(command: number): Buffer[] {
    return this.control.filter((packet) => packet[2] === command);
  }

  info(): Record<string, unknown> {
    const body: Record<string, unknown> = {
      fw: this.firmware.join('.'),
      uptime_s: this.uptimeS,
      boot_id: this.bootId,
      reset: this.resetReason,
      rssi: this.rssi,
      rescue: { confirmed: this.confirmed ? 1 : 0, safe: 0 },
      lamp: { on: this.on ? 1 : 0, base: this.base, pm_set: this.permille },
      heap: { free: 98_440, min: 95_696 },
      hw: {
        temp_raw: 307,
        temp_c10: 394,
        therm: 0,
        therm_pm: 1000,
        temp_max_c10: 412,
        therm_trips: 0,
      },
    };
    for (const [key, value] of Object.entries(this.infoOverrides))
      if (value === undefined) delete body[key];
      else body[key] = value;
    return body;
  }

  /** lb_parse_ctrl + lamp_cmd + lb_build_status, as far as Lugn uses them. */
  private handle(p: Buffer): Buffer | null {
    let result = 0;
    const seq = p.length >= 4 ? p[3]! : 0;
    if (p.length < 4 || p[0] !== 0x43) result = 1;
    else if (p[1] !== 1) result = 3;
    else {
      const command = p[2]!;
      const need = { 1: 11, 2: 15, 3: 7, 4: 4, 5: 17, 6: 11, 7: 7 }[command];
      if (need === undefined) result = 2;
      else if (p.length < need) result = 1;
      else if (command === 0x01) {
        const flags = p[4]!;
        this.base = 1;
        this.on = (flags & 1) !== 0;
        if (flags & 2) {
          this.permille = p.readUInt16LE(5);
          if (this.permille === 0) this.on = false;
        }
        if (flags & 4)
          this.kelvin = Math.min(6500, Math.max(2700, p.readUInt16LE(7)));
        this.commandGeneration++;
      } else if (command === 0x02) {
        const rgb: [number, number, number] = [
          p.readUInt16LE(5),
          p.readUInt16LE(7),
          p.readUInt16LE(9),
        ];
        if (rgb.every((channel) => channel === 0)) result = 4;
        else {
          const flags = p[4]!;
          this.base = 2;
          this.rgb = rgb;
          this.on = (flags & 1) !== 0;
          if (flags & 2) {
            this.permille = p.readUInt16LE(11);
            if (this.permille === 0) this.on = false;
          }
          this.commandGeneration++;
        }
      } else if (command === 0x03) {
        this.on = false;
        if (p[4]! & 1) this.streamLive = false;
        this.commandGeneration++;
      }
      if (command !== 0x04 && seq === 0) return null;
    }
    return this.status(seq, result);
  }

  private status(seq: number, result: number): Buffer {
    const o = Buffer.alloc(this.mac === null ? 52 : 58);
    if (this.mac !== null)
      o.set(
        this.mac.split(':').map((part) => parseInt(part, 16)),
        52,
      );
    o.set([0x43, 1, 0x84, seq, result]);
    o[5] =
      (this.on ? 0x01 : 0) |
      (this.on ? 0x02 : 0) |
      (this.streamLive ? 0x04 : 0) |
      (this.confirmed ? 0x10 : 0);
    o[6] = this.base;
    o[7] = 2;
    o.writeUInt16LE(this.on ? this.permille : 0, 8);
    o.writeUInt16LE(this.on ? this.permille : 0, 10);
    o.writeUInt16LE(this.kelvin, 12);
    o.writeUInt16LE(this.kelvin, 14);
    this.rgb.forEach((value, index) => o.writeUInt16LE(value, 16 + index * 2));
    o.writeUInt16LE(13_000, 32);
    o.writeUInt32LE(this.uptimeS, 34);
    o.writeUInt32LE(this.bootId, 38);
    o.writeUInt16LE(this.commandGeneration & 0xffff, 42);
    o.writeInt8(this.rssi, 44);
    o.set(this.firmware, 45);
    o[48] = this.resetReason;
    return o;
  }
}
