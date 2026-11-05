import { supabase, type ClientPackageSummary, type PackageLedgerRow, type PackageState } from './supabase';

/** Packages for one client (or all clients when omitted), newest first. */
export async function loadClientPackages(clientId?: string | null): Promise<ClientPackageSummary[]> {
  const { data, error } = await supabase.rpc('client_package_summary', { p_client_id: clientId ?? null });
  if (error || !data) return [];
  // numeric columns can arrive as strings
  return (data as ClientPackageSummary[]).map(p => ({
    ...p,
    price: Number(p.price),
    paid_amount: Number(p.paid_amount),
    pending_amount: Number(p.pending_amount),
    balance: Number(p.balance),
  }));
}

export async function loadPackageLedger(packageId: string): Promise<PackageLedgerRow[]> {
  const { data, error } = await supabase.rpc('client_package_ledger', { p_package_id: packageId });
  if (error || !data) return [];
  return (data as PackageLedgerRow[]).map(r => ({
    ...r,
    amount_received: Number(r.amount_received),
    confirmed_amount: r.confirmed_amount == null ? null : Number(r.confirmed_amount),
  }));
}

/** "Package 2/10" */
export function sessionLabel(sessionNo: number | null | undefined, total: number): string {
  return `Package ${sessionNo ?? '?'}/${total}`;
}

/** Amount still to be collected: the price less confirmed and pending payments. */
export function unpaidAmount(p: Pick<ClientPackageSummary, 'price' | 'paid_amount' | 'pending_amount'>): number {
  return Math.max(0, p.price - p.paid_amount - p.pending_amount);
}

export const PACKAGE_STATE_CFG: Record<PackageState, { label: string; color: string }> = {
  active: { label: 'Active', color: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
  completed: { label: 'Completed', color: 'text-slate-600 bg-slate-100 border-slate-200' },
  expired: { label: 'Expired', color: 'text-red-700 bg-red-50 border-red-200' },
  void: { label: 'Void', color: 'text-slate-500 bg-slate-50 border-slate-200' },
};

/** Packages that can still take a session today. */
export function usablePackages(list: ClientPackageSummary[]): ClientPackageSummary[] {
  return list.filter(p => p.state === 'active' && p.remaining_sessions > 0);
}

/** Packages that still owe money. */
export function owingPackages(list: ClientPackageSummary[]): ClientPackageSummary[] {
  return list.filter(p => p.state !== 'void' && unpaidAmount(p) > 0);
}
