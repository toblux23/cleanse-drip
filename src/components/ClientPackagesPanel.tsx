import { useState, useEffect, useCallback } from 'react';
import { Layers, Loader2, AlertCircle, CheckCircle, ChevronDown, ChevronUp, Pencil, X, Calendar, Banknote } from 'lucide-react';
import { supabase, type ClientPackageSummary, type PackageLedgerRow, COLLECTION_STATUS_CFG } from '../lib/supabase';
import { loadPackageLedger, sessionLabel, unpaidAmount, PACKAGE_STATE_CFG } from '../lib/packages';
import { fmtReceivedDate, manilaToday } from '../lib/paymentDates';
import { useHasPermission } from '../lib/usePermission';

const peso = (n: number) => `₱${n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

/** Packages tab of the client workspace: balances, sessions used and admin edits. */
export default function ClientPackagesPanel({
  packages, loading, onChanged,
}: {
  packages: ClientPackageSummary[];
  loading: boolean;
  onChanged: () => void;
}) {
  const canAdminEdit = useHasPermission('payments.confirm_remittance');
  const [editing, setEditing] = useState<ClientPackageSummary | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  if (loading) {
    return <div className="flex items-center justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-teal-600" /></div>;
  }

  return (
    <div className="space-y-4">
      {flash && (
        <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3">
          <CheckCircle className="w-4 h-4 text-emerald-500" /><p className="text-sm text-emerald-700 font-medium">{flash}</p>
        </div>
      )}

      {packages.length === 0 ? (
        <div className="bg-white border border-slate-100 rounded-2xl p-12 text-center shadow-sm">
          <Layers className="w-10 h-10 text-slate-200 mx-auto mb-3" />
          <p className="text-sm font-medium text-slate-400">This client has no packages.</p>
          <p className="text-xs text-slate-400 mt-1">A package is created when a nurse records a "Buy a package" payment.</p>
        </div>
      ) : packages.map(p => (
        <PackageCard key={p.id} pkg={p} canAdminEdit={canAdminEdit} onEdit={() => setEditing(p)} />
      ))}

      {editing && (
        <EditPackageModal
          pkg={editing}
          onClose={() => setEditing(null)}
          onSaved={msg => { setEditing(null); setFlash(msg); setTimeout(() => setFlash(null), 5000); onChanged(); }}
        />
      )}
    </div>
  );
}

function PackageCard({ pkg, canAdminEdit, onEdit }: { pkg: ClientPackageSummary; canAdminEdit: boolean; onEdit: () => void }) {
  const [open, setOpen] = useState(false);
  const [ledger, setLedger] = useState<PackageLedgerRow[] | null>(null);
  const state = PACKAGE_STATE_CFG[pkg.state];
  const pct = Math.min(100, Math.round((pkg.used_sessions / pkg.total_sessions) * 100));
  const unpaid = unpaidAmount(pkg);

  useEffect(() => {
    if (!open || ledger) return;
    loadPackageLedger(pkg.id).then(setLedger);
  }, [open, ledger, pkg.id]);

  // A change elsewhere (new session, payment) should refresh an already opened ledger
  useEffect(() => { setLedger(null); }, [pkg.used_sessions, pkg.paid_amount, pkg.pending_amount]);

  return (
    <div className="bg-white border border-slate-100 rounded-2xl shadow-sm overflow-hidden">
      <div className="px-5 py-4 flex flex-col sm:flex-row sm:items-start gap-3 justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-sm font-bold text-slate-800">{pkg.name}</h3>
            <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-bold ${state.color}`}>{state.label}</span>
            {pkg.balance > 0 && pkg.state !== 'void' && (
              <span className="inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-bold text-amber-700 bg-amber-50 border-amber-200">Balance {peso(pkg.balance)}</span>
            )}
          </div>
          <p className="text-xs text-slate-400 mt-1 flex items-center gap-1.5 flex-wrap">
            <Calendar className="w-3 h-3" /> Bought {fmtReceivedDate(pkg.purchased_on)} · valid until {fmtReceivedDate(pkg.expires_on)} ({pkg.validity_days} days)
          </p>
        </div>
        {canAdminEdit && (
          <button onClick={onEdit} className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 self-start">
            <Pencil className="w-3.5 h-3.5" /> Edit package
          </button>
        )}
      </div>

      <div className="px-5 pb-4 space-y-3">
        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <span className="font-bold text-slate-700">{pkg.used_sessions} of {pkg.total_sessions} sessions used</span>
            <span className="text-slate-400">{pkg.remaining_sessions} remaining</span>
          </div>
          <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
            <div className={`h-full rounded-full ${pkg.state === 'expired' ? 'bg-red-400' : 'bg-teal-500'}`} style={{ width: `${pct}%` }} />
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: 'Price', value: peso(pkg.price) },
            { label: 'Paid (confirmed)', value: peso(pkg.paid_amount) },
            { label: 'Awaiting confirmation', value: peso(pkg.pending_amount) },
            { label: 'Not yet paid', value: peso(unpaid) },
          ].map(x => (
            <div key={x.label} className="bg-slate-50 rounded-xl px-3 py-2">
              <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{x.label}</p>
              <p className="text-sm font-bold text-slate-800 tabular-nums">{x.value}</p>
            </div>
          ))}
        </div>

        {pkg.notes && <p className="text-xs text-slate-500"><strong>Notes:</strong> {pkg.notes}</p>}

        <button onClick={() => setOpen(o => !o)} className="flex items-center gap-1 text-xs font-bold text-teal-600 hover:text-teal-700">
          {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />} {open ? 'Hide history' : 'Show sessions and payments'}
        </button>

        {open && (
          ledger === null ? (
            <div className="flex items-center gap-2 text-xs text-slate-400"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading...</div>
          ) : ledger.length === 0 ? (
            <p className="text-xs text-slate-400">Nothing recorded against this package yet.</p>
          ) : (
            <div className="border border-slate-100 rounded-xl overflow-hidden">
              {ledger.map(r => {
                const cfg = COLLECTION_STATUS_CFG[r.status];
                const released = r.status === 'rejected' || r.status === 'cancelled';
                return (
                  <div key={r.collection_id} className={`flex items-center gap-3 px-3 py-2 border-b border-slate-50 last:border-b-0 ${released ? 'opacity-50' : ''}`}>
                    <div className={`w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 ${r.purpose === 'package_session' ? 'bg-violet-50 text-violet-600' : 'bg-emerald-50 text-emerald-600'}`}>
                      {r.purpose === 'package_session' ? <Layers className="w-3.5 h-3.5" /> : <Banknote className="w-3.5 h-3.5" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-bold text-slate-700">
                        {r.purpose === 'package_session'
                          ? `${sessionLabel(r.package_session_no, pkg.total_sessions)}${r.service ? ` · ${r.service}` : ''}`
                          : r.purpose === 'package_purchase' ? `Package purchase · ${peso(r.amount_received)}` : `Balance payment · ${peso(r.amount_received)}`}
                      </p>
                      <p className="text-[11px] text-slate-400">{fmtReceivedDate(r.received_date)} · {r.collection_number} · {r.collected_by_email}</p>
                    </div>
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-bold whitespace-nowrap ${cfg?.color ?? ''} ${cfg?.bg ?? ''}`}>
                      {r.status === 'confirmed' ? 'Confirmed' : r.status === 'rejected' ? 'Rejected' : r.status === 'cancelled' ? 'Cancelled' : 'Pending'}
                    </span>
                  </div>
                );
              })}
            </div>
          )
        )}
      </div>
    </div>
  );
}

function EditPackageModal({ pkg, onClose, onSaved }: { pkg: ClientPackageSummary; onClose: () => void; onSaved: (msg: string) => void }) {
  const [expiresOn, setExpiresOn] = useState(pkg.expires_on);
  const [price, setPrice] = useState(String(pkg.price));
  const [status, setStatus] = useState<'active' | 'void'>(pkg.status);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changed = expiresOn !== pkg.expires_on || Number(price) !== pkg.price || status !== pkg.status;

  const save = useCallback(async () => {
    setError(null);
    const priceNum = parseFloat(price);
    if (isNaN(priceNum) || priceNum <= 0) { setError('Enter a valid price.'); return; }
    if (!reason.trim()) { setError('A reason is required for every package change.'); return; }
    setSaving(true);
    const { error: rpcErr } = await supabase.rpc('admin_update_client_package', {
      p_package_id: pkg.id,
      p_expires_on: expiresOn !== pkg.expires_on ? expiresOn : null,
      p_price: priceNum !== pkg.price ? priceNum : null,
      p_status: status !== pkg.status ? status : null,
      p_reason: reason.trim(),
    });
    setSaving(false);
    if (rpcErr) {
      setError(rpcErr.message.includes('Permission denied') ? 'You do not have permission to edit packages.' : rpcErr.message);
      return;
    }
    onSaved(`Package "${pkg.name}" updated.`);
  }, [expiresOn, price, status, reason, pkg, onSaved]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <h3 className="text-base font-bold text-slate-800">Edit package</h3>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-5 space-y-4">
          {error && (
            <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-3">
              <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0" /><p className="text-sm text-red-700 font-medium">{error}</p>
            </div>
          )}
          <p className="text-sm font-bold text-slate-700">{pkg.name} <span className="font-normal text-slate-400">· {pkg.client_name}</span></p>

          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Valid until</label>
            <input type="date" value={expiresOn} min={pkg.purchased_on} onChange={e => setExpiresOn(e.target.value)}
              className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400" />
            <p className="text-xs text-slate-400 mt-1">Today is {fmtReceivedDate(manilaToday())}. Extending lets the client use remaining sessions again.</p>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Package price (₱)</label>
            <input type="number" min="0" step="0.01" value={price} onChange={e => setPrice(e.target.value)}
              className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400" />
            <p className="text-xs text-slate-400 mt-1">Cannot be lower than the amount already paid.</p>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Status</label>
            <select value={status} onChange={e => setStatus(e.target.value as 'active' | 'void')}
              className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-teal-400">
              <option value="active">Active</option>
              <option value="void">Void (no new sessions or payments)</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Reason <span className="text-red-500">*</span></label>
            <input type="text" value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. Client asked for a 3-month extension"
              className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400" />
          </div>

          <button onClick={save} disabled={saving || !changed}
            className="w-full flex items-center justify-center gap-2 px-4 py-3 text-sm font-bold text-white bg-teal-600 hover:bg-teal-700 rounded-xl transition-colors disabled:opacity-50">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />} Save changes
          </button>
        </div>
      </div>
    </div>
  );
}
