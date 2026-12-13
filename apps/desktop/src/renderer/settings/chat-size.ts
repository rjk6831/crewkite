import { useSyncExternalStore } from 'react';

export const chatSizes = ['Small', 'Medium', 'Large'] as const;
type ChatSize = (typeof chatSizes)[number];

const key = 'crewkite-chat-text-size';
function readSize(): ChatSize {
  try {
    const saved = localStorage.getItem(key);
    if (saved === 'Small' || saved === 'Large') return saved;
  } catch {}
  return 'Medium';
}

// A draft can stay mounted behind Settings. Its composer follows the same choice as the thread.
let size = readSize();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useChatSize() {
  return useSyncExternalStore(subscribe, () => size);
}

export function setChatSize(next: ChatSize) {
  size = next;
  for (const listener of listeners) listener();
  try {
    localStorage.setItem(key, next);
  } catch {
    // Keep the choice for this window when the profile cannot save it.
  }
}
