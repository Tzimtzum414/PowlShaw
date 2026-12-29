"use client";

import Link from "next/link";
import { useState, type ComponentProps } from "react";
import { allowIntentPrefetch } from "@/lib/ui/background-requests";

// A long navigation menu or list must not fetch all destinations as it scrolls into view.
export default function IntentLink(props: ComponentProps<typeof Link>) {
  const [intent, setIntent] = useState(false);
  return (
    <Link
      {...props}
      prefetch={intent ? (props.prefetch ?? "auto") : false}
      onMouseEnter={(event) => {
        props.onMouseEnter?.(event);
        if (!event.defaultPrevented && props.prefetch !== false && allowIntentPrefetch())
          setIntent(true);
      }}
      onMouseLeave={(event) => {
        props.onMouseLeave?.(event);
        setIntent(false);
      }}
      onFocus={(event) => {
        props.onFocus?.(event);
        if (!event.defaultPrevented && props.prefetch !== false && allowIntentPrefetch())
          setIntent(true);
      }}
      onBlur={(event) => {
        props.onBlur?.(event);
        setIntent(false);
      }}
    />
  );
}
