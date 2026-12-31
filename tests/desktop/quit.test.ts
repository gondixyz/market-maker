import { describe, expect, mock, test } from 'bun:test';

import { withdrawBeforeQuit } from '../../src/desktop/main/quit';

/** An app that, like Electron's, exits on a quit unless a `before-quit` listener prevents it. */
class FakeApp {
  exited = false;
  private readonly listeners: ((event: { preventDefault(): void }) => void)[] = [];

  on(_event: 'before-quit', listener: (event: { preventDefault(): void }) => void) {
    this.listeners.push(listener);
  }

  quit() {
    let prevented = false;
    const preventDefault = () => {
      prevented = true;
    };
    this.listeners.forEach((listener) => listener({ preventDefault }));
    this.exited ||= !prevented;
  }
}

const setup = ({ running = true } = {}) => {
  const app = new FakeApp();
  const bot = { running };
  const withdrawal = Promise.withResolvers<void>();
  const withdraw = mock(() => withdrawal.promise);
  withdrawBeforeQuit(app, () => bot.running, withdraw);
  return { app, bot, withdrawal, withdraw };
};

describe('withdrawBeforeQuit', () => {
  test('holds every quit until the one withdrawal finishes, then exits', async () => {
    const { app, bot, withdrawal, withdraw } = setup();

    app.quit();
    app.quit();
    expect(app.exited).toBe(false);

    bot.running = false;
    app.quit();
    expect(app.exited).toBe(false);
    expect(withdraw).toHaveBeenCalledTimes(1);

    withdrawal.resolve();
    await Bun.sleep(0);
    expect(app.exited).toBe(true);
  });

  test('exits when the withdrawal fails', async () => {
    const { app, withdrawal } = setup();

    app.quit();
    withdrawal.reject(new Error('offline'));
    await Bun.sleep(0);

    expect(app.exited).toBe(true);
  });

  test('exits at once when the bot is not running', () => {
    const { app, withdraw } = setup({ running: false });

    app.quit();

    expect(app.exited).toBe(true);
    expect(withdraw).not.toHaveBeenCalled();
  });
});
