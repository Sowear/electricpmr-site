import * as React from "react";

const MOBILE_BREAKPOINT = 768;

export function useIsMobile(breakpoint = MOBILE_BREAKPOINT) {
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(undefined);

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${breakpoint - 1}px)`);
    const onChange = () => {
      setIsMobile(window.innerWidth < breakpoint);
    };
    mql.addEventListener("change", onChange);
    setIsMobile(window.innerWidth < breakpoint);
    return () => mql.removeEventListener("change", onChange);
  }, [breakpoint]);

  return !!isMobile;
}

export function useKeyboardInset(enabled = true) {
  const [inset, setInset] = React.useState(0);

  React.useEffect(() => {
    if (!enabled || typeof window === "undefined" || !window.visualViewport) return;
    const viewport = window.visualViewport;
    const updateInset = () => {
      const nextInset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      setInset(Math.min(nextInset, 420));
    };
    viewport.addEventListener("resize", updateInset);
    viewport.addEventListener("scroll", updateInset);
    updateInset();
    return () => {
      viewport.removeEventListener("resize", updateInset);
      viewport.removeEventListener("scroll", updateInset);
    };
  }, [enabled]);

  return inset;
}
