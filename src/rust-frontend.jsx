import { useEffect, useState } from 'react';
import { getRustFrontend, loadRustFrontend } from './rust-frontend.mjs';

export function useRustFrontend() {
  const [frontend, setFrontend] = useState(getRustFrontend);
  useEffect(() => {
    if (frontend) return;
    let mounted = true;
    loadRustFrontend().then(module => {
      if (mounted) setFrontend(module);
    }, () => {});
    return () => { mounted = false; };
  }, [frontend]);
  return frontend;
}
