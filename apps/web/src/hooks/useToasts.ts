import { useState } from 'react';

export type Toast = { id: string; kind: 'info' | 'warn' | 'error' | 'ok'; message: string };

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const push = (t: Omit<Toast, 'id'>) => {
    const id = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
    setToasts((xs) => [...xs, { ...t, id }]);
    setTimeout(() => {
      setToasts((xs) => xs.filter((x) => x.id !== id));
    }, 3000);
  };

  return { toasts, push };
}
