import type { Lamp15Transport } from '../../src/adapters/lamp15.js';

const BROADCAST = '255.255.255.255';

/**
 * A lamp15 native firmware (0.3.1) on a fake LAN. On its own it is also the
 * transport (a LAN with one lamp); `FakeLan` puts several on one network.
 */
export class FakeLamp15 implements Lamp15Transport {
  alive = true;
  /** The lamp's current DHCP address. */
  ip = '192.0.2.108';
  frontOn = false;
  frontPermille = 500;
  frontKelvin = 4000;
  rear: [number, number, number] = [0, 0, 0];
  uptimeS = 100;
  streamLive = false;
  confirmed = false;
  /** Firmware version in the status reply. */
  version: [number, number, number] = [0, 3, 1];
  /** Wi-Fi RSSI in the status reply (0: not connected). */
  rssi = 0;
  /**
   * Operating information (1.2.0): a 36-byte status reply with these; null
   * answers the 30-byte reply of 0.3.x and 1.1.0.
   */
  operating: { resetReason: number; adc: number; heap: number } | null = null;
  /** The wireless dial's event counter (status byte 35, 0x85 seq). */
  dialSeq = 0;
  readonly control: Uint8Array[] = [];
  readonly frames: Uint8Array[] = [];
  readonly posts: string[] = [];
  private readonly listeners = new Set<
    (bytes: Uint8Array, address: string) => void
  >();
  closed = false;

  send(address: string, port: number, bytes: Uint8Array): void {
    this.receive(address, port, bytes, (reply) => {
      for (const listener of this.listeners) listener(reply, this.ip);
    });
  }

  /** Handles a datagram sent to `address`; replies through `reply`. */
  receive(
    address: string,
    port: number,
    bytes: Uint8Array,
    reply: (bytes: Uint8Array) => void,
  ): void {
    if (address !== this.ip && address !== BROADCAST) return;
    if (port === 21324) {
      this.frames.push(Uint8Array.from(bytes));
      if (this.alive) this.streamLive = true;
      return;
    }
    this.control.push(Uint8Array.from(bytes));
    if (!this.alive) return;
    const view = Buffer.from(bytes);
    const command = bytes[2];
    if (command === 0x01) {
      const flags = bytes[4]!;
      this.frontOn = (flags & 1) !== 0;
      if (flags & 2) this.frontPermille = view.readUInt16LE(5);
      if (flags & 4)
        this.frontKelvin = Math.min(6500, Math.max(2700, view.readUInt16LE(7)));
    } else if (command === 0x02) {
      this.rear = [bytes[4]!, bytes[5]!, bytes[6]!];
    } else if (command === 0x03) {
      this.rear = [0, 0, 0];
      if (bytes[4]! & 1) this.streamLive = false;
    }
    if (bytes[3] !== 0) reply(this.status(bytes[3]!));
  }

  onReply(listener: (bytes: Uint8Array, address: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async post(address: string, path: string): Promise<boolean> {
    if (address !== this.ip) return false;
    this.posts.push(path);
    return this.alive;
  }

  broadcastAddresses(): string[] {
    return [BROADCAST];
  }

  close(): void {
    this.closed = true;
  }

  /**
   * A new wireless dial event: the counter moves on and, unless `lost`, the
   * 0x85 reaches Lugn twice like the real lamp's, from `from` (the lamp).
   */
  dial(
    cmd: number,
    step: number,
    options: { from?: string; lost?: boolean } = {},
  ): void {
    this.dialSeq = (this.dialSeq + 1) & 0xff;
    if (options.lost) return;
    const packet = Uint8Array.from([
      0x4c,
      1,
      0x85,
      this.dialSeq,
      cmd,
      step & 0xff,
      0x17,
      0,
    ]);
    for (let copy = 0; copy < 2; copy++)
      for (const listener of this.listeners)
        listener(packet, options.from ?? this.ip);
  }

  /** Commands of one kind sent on the control port. */
  sent(command: number): Uint8Array[] {
    return this.control.filter((packet) => packet[2] === command);
  }

  private status(seq: number): Uint8Array {
    const reply = Buffer.alloc(this.operating ? 36 : 30);
    reply.set([0x4c, 1, 0x84, seq, 0]);
    reply[5] =
      (this.frontOn ? 1 : 0) |
      (this.streamLive ? 4 : 0) |
      (this.rear.some((channel) => channel > 0) ? 8 : 0) |
      (this.confirmed ? 32 : 0);
    reply.writeUInt16LE(this.frontOn ? this.frontPermille : 0, 6);
    reply.writeUInt16LE(this.frontKelvin, 10);
    reply.set(this.rear, 14);
    reply.writeUInt32LE(this.uptimeS, 20);
    reply.writeInt8(this.rssi, 24);
    reply.set(this.version, 25);
    if (this.operating) {
      reply[30] = this.operating.resetReason;
      reply.writeUInt16LE(this.operating.adc, 31);
      reply.writeUInt16LE(this.operating.heap, 33);
      reply[35] = this.dialSeq;
    }
    return reply;
  }
}

/** Several lamps on one fake LAN; replies arrive in `order`. */
export class FakeLan implements Lamp15Transport {
  private readonly listeners = new Set<
    (bytes: Uint8Array, address: string) => void
  >();
  closed = false;

  constructor(readonly lamps: FakeLamp15[]) {}

  send(address: string, port: number, bytes: Uint8Array): void {
    for (const lamp of this.lamps)
      lamp.receive(address, port, bytes, (reply) => {
        for (const listener of this.listeners) listener(reply, lamp.ip);
      });
  }

  onReply(listener: (bytes: Uint8Array, address: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async post(address: string, path: string): Promise<boolean> {
    return (
      (await this.lamps
        .find((lamp) => lamp.ip === address)
        ?.post(address, path)) ?? false
    );
  }

  broadcastAddresses(): string[] {
    return [BROADCAST];
  }

  close(): void {
    this.closed = true;
  }
}
