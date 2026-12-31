import type { AppLockConfig } from "./ports/types";

// Bound the entire chain, including any outstanding visibility event or save.
// A timed-out request may still finish natively, but cannot unlock the UI.
export async function readStartupLock(
  read: () => Promise<AppLockConfig>,
  onSlow: () => void,
): Promise<AppLockConfig> {
  const hint = setTimeout(onSlow, 1_200);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const config = await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("applock_timeout")), 30_000);
      }),
    ]);
    if (
      typeof config.enabled !== "boolean" ||
      typeof config.hasPin !== "boolean" ||
      (config.enabled && !config.hasPin)
    ) {
      throw new Error("应用锁设置不完整");
    }
    return config;
  } finally {
    clearTimeout(hint);
    clearTimeout(deadline);
  }
}
