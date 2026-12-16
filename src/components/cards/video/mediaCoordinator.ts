/**
 * One video at a time across the page (catalogue previews and card players). Claiming pauses whoever played before.
 * Module-level on purpose: every player and preview on the page shares it.
 */
let active: HTMLMediaElement | null = null;

export function claimPlayback(el: HTMLMediaElement) {
  if (active && active !== el && !active.paused) active.pause();
  active = el;
}

export function releasePlayback(el: HTMLMediaElement) {
  if (active === el) active = null;
}

/** For tests. */
export const activeMedia = () => active;
