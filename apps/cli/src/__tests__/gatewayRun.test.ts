import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const close = vi.fn(async () => {});
const startGateway = vi.fn(async () => ({ close }));
const removePid = vi.fn(async () => {});
const writePid = vi.fn(async () => {});

vi.mock('@ontofelia/gateway', () => ({ startGateway }));
vi.mock('@ontofelia/config', () => ({ loadConfig: vi.fn(async () => ({ gateway: {} })) }));
vi.mock('../utils/process.js', () => ({
  readPid: vi.fn(async () => null), writePid, removePid, stopGateway: vi.fn(async () => false),
}));

const { registerGatewayCommand } = await import('../commands/gateway.js');

describe('gateway run', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it('closes the app and exits on SIGTERM and SIGINT without touching the pid file', async () => {
    const handlers = new Map<string, () => unknown>();
    vi.spyOn(process, 'on').mockImplementation(((sig: string, h: () => unknown) => {
      if (sig === 'SIGINT' || sig === 'SIGTERM') handlers.set(sig, h);
      return process;
    }) as never);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const program = new Command();
    registerGatewayCommand(program);
    await program.parseAsync(['gateway', 'run'], { from: 'user' });

    expect([...handlers.keys()].sort()).toEqual(['SIGINT', 'SIGTERM']);
    expect(startGateway).toHaveBeenCalledTimes(1);
    await handlers.get('SIGTERM')!();
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(removePid).not.toHaveBeenCalled();
    expect(writePid).not.toHaveBeenCalled();
  });
});
