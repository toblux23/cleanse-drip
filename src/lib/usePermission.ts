import { useEffect, useState } from 'react';
import { supabase } from './supabase';

// One get_my_permissions() call is shared by every component that asks, and is
// dropped whenever the signed-in user changes so a different account never sees
// the previous account's permissions.
let cache: Promise<Set<string>> | null = null;

function loadMyPermissions(): Promise<Set<string>> {
  if (!cache) {
    cache = Promise.resolve(supabase.rpc('get_my_permissions'))
      .then(({ data }) => new Set<string>((data as string[] | null) ?? []))
      .catch(() => new Set<string>());
  }
  return cache;
}

supabase.auth.onAuthStateChange(() => { cache = null; });

/** True when the signed-in user holds the permission. False while loading or on error. */
export function useHasPermission(key: string): boolean {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    loadMyPermissions().then(set => { if (!cancelled) setAllowed(set.has(key)); });
    return () => { cancelled = true; };
  }, [key]);
  return allowed;
}
