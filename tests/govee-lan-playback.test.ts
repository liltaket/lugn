import { describe, expect, it, vi } from 'vitest';
import { sendGoveeLanEffect } from '../src/runtime/govee-lan-playback.js';
import type { GoveeEffect } from '../src/adapters/govee-lan-effects.js';

const effect: GoveeEffect = {
  sku: 'H612A',
  id: 'forest',
  name: 'Forest',
  category: 'Natural',
  sceneCode: 212,
  sceneType: 2,
  sceneParam: '',
  variant: 1,
};
function port(powers: number[]) {
  return {
    guard: vi.fn(async () => undefined),
    status: vi.fn(
      async () =>
        ({
          onOff: powers.length > 1 ? powers.shift()! : powers[0]!,
          brightness: 10,
          color: { r: 0, g: 0, b: 0 },
          colorTemInKelvin: 2700,
        }) as {
          onOff: 0 | 1;
          brightness: number;
          color: { r: number; g: number; b: number };
          colorTemInKelvin: number;
        },
    ),
    send: vi.fn<(ip: string, command: unknown) => Promise<void>>(
      async () => undefined,
    ),
    wait: vi.fn(async () => undefined),
  };
}
type Port = ReturnType<typeof port>;
const ip = '192.0.2.2';
const commands = (p: Port) =>
  p.send.mock.calls.map((x) => (x[1] as { msg: { cmd: string } }).msg.cmd);
/** The engine guard starts failing once the next status reply has arrived. */
function revokeAfterStatus(p: Port) {
  let current = true;
  const status = p.status;
  p.status = vi.fn(async () => {
    const value = await status();
    current = false;
    return value;
  });
  p.guard = vi.fn(async () => {
    if (!current) throw new Error('exit');
  });
}
describe('guarded native Govee activation', () => {
  it('skips redundant whole-fixture ON when already on', async () => {
    const p = port([1]);
    await sendGoveeLanEffect(ip, effect, p, true);
    expect(commands(p)).toEqual(['ptReal']);
  });
  it('requires observed ON before sending an animation after native activation', async () => {
    const p = port([0, 0, 1]);
    await sendGoveeLanEffect(ip, effect, p, true);
    expect(commands(p)).toEqual(['turn', 'ptReal']);
    expect(p.wait).toHaveBeenCalledTimes(2);
  });
  it('allows a physical ON taking 410 ms even when UDP status replies are immediate', async () => {
    const p = port([0]);
    const initial = await p.status();
    let elapsed = 0;
    p.status.mockImplementation(async () => ({
      ...initial,
      onOff: elapsed >= 410 ? 1 : 0,
    }));
    const wait = vi.fn(async (ms: number) => {
      elapsed += ms;
    });
    await sendGoveeLanEffect(ip, effect, { ...p, wait }, true);
    expect(elapsed).toBe(600);
    expect(commands(p)).toEqual(['turn', 'ptReal']);
  });
  it('does not send an effect if permission is revoked during activation settling', async () => {
    const p = port([0, 1]);
    let current = true;
    p.guard = vi.fn(async () => {
      if (!current) throw new Error('exit');
    });
    await expect(
      sendGoveeLanEffect(
        ip,
        effect,
        {
          ...p,
          wait: async () => {
            current = false;
          },
        },
        true,
      ),
    ).rejects.toThrow('exit');
    expect(commands(p)).toEqual(['turn']);
    expect(p.status).toHaveBeenCalledOnce();
  });
  it('does not retry an unconfirmed power write or send the scene', async () => {
    const p = port([0]);
    await expect(sendGoveeLanEffect(ip, effect, p, true)).rejects.toThrow(
      'unconfirmed',
    );
    expect(commands(p)).toEqual(['turn']);
  });
  it.each([
    { name: 'native activation', options: {}, activate: true },
    { name: 'a mode-only step', options: { requireOn: true }, activate: false },
  ])(
    'reuses a corroborated same-command ON preflight for $name without another read',
    async ({ options, activate }) => {
      const p = port([1]);
      const initialStatus = await p.status();
      p.status.mockClear();
      await sendGoveeLanEffect(
        ip,
        effect,
        { ...p, ...options, initialStatus },
        activate,
      );
      expect(p.status).not.toHaveBeenCalled();
      expect(p.send).toHaveBeenCalledOnce();
    },
  );
  it('does not globally activate an engine scene whose baseline is already managed', async () => {
    const p = port([0]);
    await sendGoveeLanEffect(ip, effect, p);
    expect(p.status).not.toHaveBeenCalled();
    expect(p.send).toHaveBeenCalledTimes(1);
  });
  it('rejects mode-only native OFF even while the engine guard still permits ON', async () => {
    const p = port([0]);
    await expect(
      sendGoveeLanEffect(ip, effect, { ...p, requireOn: true }, true),
    ).rejects.toThrow('requires native ON');
    expect(p.status).toHaveBeenCalledOnce();
    expect(p.send).not.toHaveBeenCalled();
    expect(p.wait).not.toHaveBeenCalled();
  });
  it('sends only the scene for a mode-only native ON snapshot', async () => {
    const p = port([1]);
    await sendGoveeLanEffect(ip, effect, {
      ...p,
      requireOn: true,
    });
    expect(p.status).toHaveBeenCalledOnce();
    expect(commands(p)).toEqual(['ptReal']);
  });
  it.each([
    { name: 'native activation', power: 0, options: {}, activate: true },
    {
      name: 'a mode-only step',
      power: 1,
      options: { requireOn: true },
      activate: false,
    },
  ])(
    'honors a grant revoked while awaiting the status reply for $name',
    async ({ power, options, activate }) => {
      const p = port([power]);
      revokeAfterStatus(p);
      await expect(
        sendGoveeLanEffect(ip, effect, { ...p, ...options }, activate),
      ).rejects.toThrow('exit');
      expect(p.send).not.toHaveBeenCalled();
    },
  );
});
