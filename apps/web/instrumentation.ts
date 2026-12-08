/** Refuses to start with an invalid configuration (missing SESSION_SECRET, bad instance URLs). */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { getConfig } = await import('./lib/config');
  try {
    getConfig();
  } catch (err) {
    console.error(`whodidwhat: invalid configuration: ${(err as Error).message}`);
    process.exit(78);
  }
}
