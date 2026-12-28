const platforms = ["ios", "android", "windows", "macos", "linux"] as const;
export type Platform = (typeof platforms)[number];

type PlatformHost = {
  __PS_PLATFORM__?: string;
  __PS_MOBILE_OS__?: string;
  navigator: {
    userAgentData?: { platform?: string };
    platform?: string;
    userAgent?: string;
    maxTouchPoints?: number;
  };
};

export function detectPlatform(host: PlatformHost = window): Platform {
  for (const value of [host.__PS_PLATFORM__, host.__PS_MOBILE_OS__]) {
    const native = platforms.find((platform) => platform === value?.toLowerCase());
    if (native) return native;
  }
  const nav = host.navigator;
  const hints = [nav.userAgentData?.platform, nav.platform, nav.userAgent].join(" ");
  // Mobile browsers also advertise Linux or MacIntel.
  if (/android/i.test(hints)) return "android";
  if (/iphone|ipad|ipod/i.test(hints) || (/mac/i.test(hints) && (nav.maxTouchPoints ?? 0) > 1))
    return "ios";
  if (/win32|win64|windows/i.test(hints)) return "windows";
  if (/mac/i.test(hints)) return "macos";
  if (/linux/i.test(hints)) return "linux";
  return "windows";
}
