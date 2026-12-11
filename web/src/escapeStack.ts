import { useEffect, useRef } from 'react';

/** Tie-break order for surfaces opened in the same commit: a menu outranks a dialog, which outranks a thread, and so on. */
export type EscapeTier = 'menu' | 'dialog' | 'thread' | 'detail' | 'artifact';
const tierRank: Record<EscapeTier, number> = { menu: 4, dialog: 3, thread: 2, detail: 1, artifact: 0 };

type Layer = { epoch: number; order: number; tier: EscapeTier; protectDraft: boolean; escape: () => void };
const layers = new Set<Layer>();
let order = 0;
let epoch = 0;
let epochScheduled = false;

/** Layers registered in one commit share an epoch, so only they fall back to the tier tie-break. */
function nextEpoch() {
  if (epochScheduled) return;
  epochScheduled = true;
  queueMicrotask(() => { epoch += 1; epochScheduled = false; });
}

function topmost(): Layer | undefined {
  let top: Layer | undefined;
  for (const layer of layers) {
    if (!top || layer.epoch > top.epoch || (layer.epoch === top.epoch && (tierRank[layer.tier] > tierRank[top.tier] || (layer.tier === top.tier && layer.order > top.order)))) top = layer;
  }
  return top;
}

/** True while a message composer (main or thread) holds focus and has unsent text, which Escape must not discard. */
function draftFocused() {
  const active = document.activeElement;
  return active instanceof HTMLTextAreaElement && active.value.trim() !== '' && (active.id === 'composer' || active.closest('.thread-composer') !== null);
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  if (event.isComposing || event.keyCode === 229) return;
  if (event.defaultPrevented) return;
  const top = topmost();
  if (!top || (top.protectDraft && draftFocused())) return;
  event.preventDefault();
  top.escape();
}

/**
 * Registers an open surface on the global Escape stack. One document listener closes only the most recently opened
 * surface per press; native <dialog> cancel never fires because the press is handled here.
 * `protectDraft: false` is for surfaces driven from the composer itself (the @ and / pickers).
 */
export function useEscapeLayer(open: boolean, onEscape: () => void, tier: EscapeTier, protectDraft = true) {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    if (!open) return;
    const layer: Layer = { epoch, order: order += 1, tier, protectDraft, escape: () => escape.current() };
    nextEpoch();
    if (layers.size === 0) document.addEventListener('keydown', onKeyDown);
    layers.add(layer);
    return () => {
      layers.delete(layer);
      if (layers.size === 0) document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, tier, protectDraft]);
}
