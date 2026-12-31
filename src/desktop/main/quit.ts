/** What `withdrawBeforeQuit` uses of Electron's `app`. */
interface QuittingApp {
  on(event: 'before-quit', listener: (event: { preventDefault(): void }) => void): unknown;
  quit(): void;
}

/**
 * Holds the app open while `withdraw` runs when it quits with the bot `isRunning`, then quits it,
 * even if `withdraw` fails. Every quit asked for meanwhile is held too, as the CLI ignores a second
 * Ctrl+C: letting one through would leave live the bids not yet withdrawn. `withdraw` runs once.
 *
 * IMPLEMENTATION NOTE: `before-quit` fires on every `app.quit()` and user quit, and
 * `event.preventDefault()` cancels only the quit it was called on
 * (https://www.electronjs.org/docs/latest/api/app#event-before-quit).
 */
export const withdrawBeforeQuit = (
  app: QuittingApp,
  isRunning: () => boolean,
  withdraw: () => Promise<void>,
) => {
  let withdrawal: 'none' | 'underWay' | 'finished' = 'none';
  app.on('before-quit', (event) => {
    if (withdrawal === 'finished' || (withdrawal === 'none' && !isRunning())) return;
    event.preventDefault();
    if (withdrawal === 'underWay') return;
    withdrawal = 'underWay';
    const quit = () => {
      withdrawal = 'finished';
      app.quit();
    };
    withdraw().then(quit, quit);
  });
};
