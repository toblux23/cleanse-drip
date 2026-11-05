import { useState, useEffect } from 'react';
import {
  X, Loader2, AlertCircle, CheckCircle, CreditCard, Building2, Banknote,
  Receipt, Upload, FileText, ArrowRight, ShieldCheck, Gift, Layers,
} from 'lucide-react';
import {
  supabase, type NurseCollection, type CollectionPaymentMethod,
  type RemittanceMethod, type CollectionStatus, COLLECTION_STATUS_CFG,
  type CollectionPurpose, type ClientPackageSummary,
} from '../lib/supabase';
import ReceivedDateField, { validateReceivedDate } from './ReceivedDateField';
import { manilaToday, fmtReceivedDate } from '../lib/paymentDates';
import { loadClientPackages, usablePackages, owingPackages, unpaidAmount } from '../lib/packages';
import { useHasPermission } from '../lib/usePermission';

// ─── Record Payment Modal ────────────────────────────────────────────────────

interface AppointmentInfo {
  id: string | null;
  client_id: string | null;
  client_name: string;
  service: string | null;
  branch_id: string | null;
  scheduled_date: string;
  scheduled_time: string;
  amount_due: number;
}

type PayType = 'service' | 'package_purchase' | 'package_balance';

const PAY_TYPE_OPTIONS: { key: PayType; label: string; hint: string }[] = [
  { key: 'service', label: 'Service payment', hint: 'Pay for this visit, or use a package session' },
  { key: 'package_purchase', label: 'Buy a package', hint: 'Prepaid sessions, paid in full or in part' },
  { key: 'package_balance', label: 'Package balance', hint: 'Payment toward an unpaid package' },
];

export function RecordPaymentModal({
  appointment,
  nurseEmail,
  nurseUserId,
  onClose,
  onSaved,
}: {
  appointment: AppointmentInfo;
  nurseEmail: string;
  nurseUserId: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [payType, setPayType] = useState<PayType>('service');
  const [amountReceived, setAmountReceived] = useState(appointment.amount_due > 0 ? String(appointment.amount_due) : '');
  const [paymentMethod, setPaymentMethod] = useState<CollectionPaymentMethod>('cash');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [checkNumber, setCheckNumber] = useState('');
  const [payerName, setPayerName] = useState(appointment.client_name);
  const [notes, setNotes] = useState('');
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receivedDate, setReceivedDate] = useState(manilaToday());
  const [receivedReason, setReceivedReason] = useState('');
  const canBackdate = useHasPermission('payments.backdate');

  // Packages
  const [packages, setPackages] = useState<ClientPackageSummary[]>([]);
  const [packagesLoading, setPackagesLoading] = useState(false);
  const [selectedPackageId, setSelectedPackageId] = useState('');
  const [pkgName, setPkgName] = useState('');
  const [pkgSessions, setPkgSessions] = useState('10');
  const [pkgPrice, setPkgPrice] = useState('');
  const [pkgValidity, setPkgValidity] = useState('365');

  const hasClient = !!appointment.client_id;
  const isSessionUse = payType === 'service' && paymentMethod === 'package';
  const isNoCash = paymentMethod === 'sponsored' || isSessionUse;
  const remainingBalance = appointment.amount_due;
  const usable = usablePackages(packages);
  const owing = owingPackages(packages);
  const selectedPackage = packages.find(p => p.id === selectedPackageId) ?? null;

  useEffect(() => {
    if (!appointment.client_id) { setPackages([]); return; }
    let cancelled = false;
    setPackagesLoading(true);
    loadClientPackages(appointment.client_id).then(list => {
      if (cancelled) return;
      setPackages(list);
      setPackagesLoading(false);
    });
    return () => { cancelled = true; };
  }, [appointment.client_id]);

  // Keep the chosen package valid for the current mode.
  useEffect(() => {
    const pool = isSessionUse ? usable : payType === 'package_balance' ? owing : [];
    if (pool.length === 0) { setSelectedPackageId(''); return; }
    if (!pool.some(p => p.id === selectedPackageId)) setSelectedPackageId(pool[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [packages, payType, paymentMethod]);

  // Prefill the balance payment with the amount still unpaid on the chosen package.
  useEffect(() => {
    if (payType === 'package_balance' && selectedPackage) setAmountReceived(String(unpaidAmount(selectedPackage)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payType, selectedPackageId]);

  function changePayType(next: PayType) {
    setPayType(next);
    setError(null);
    // Package and sponsored methods only apply to service payments
    if (next !== 'service' && (paymentMethod === 'sponsored' || paymentMethod === 'package')) setPaymentMethod('cash');
    if (next === 'service') setAmountReceived(appointment.amount_due > 0 ? String(appointment.amount_due) : '');
    if (next === 'package_purchase') setAmountReceived(pkgPrice);
  }

  async function uploadProof(file: File): Promise<string | null> {
    const ext = file.name.split('.').pop() || 'jpg';
    const fileName = `payment-proofs/${Date.now()}_${file.name.replace(/[^a-zA-Z0-9.]/g, '_')}.${ext}`;
    const { error: uploadErr } = await supabase.storage
      .from('payment-receipts')
      .upload(fileName, file, { cacheControl: '3600', upsert: false });
    if (uploadErr) return null;
    // Store the object path, not a public URL: the bucket is private and reads
    // mint a short-lived signed URL instead (see lib/storageUrls.ts).
    return fileName;
  }

  async function handleSave() {
    setError(null);
    const amt = parseFloat(amountReceived);
    const isSponsored = paymentMethod === 'sponsored';
    const purpose: CollectionPurpose = isSessionUse ? 'package_session' : payType;

    if (purpose !== 'service' && !appointment.client_id) { setError('Package payments need a client record.'); return; }

    if (purpose === 'service') {
      if (!isSponsored && (isNaN(amt) || amt <= 0)) { setError('Amount received must be greater than zero.'); return; }
      if (!isSponsored && remainingBalance > 0 && amt > remainingBalance) {
        setError(`Amount received (₱${amt.toLocaleString()}) exceeds the remaining balance (₱${remainingBalance.toLocaleString()}).`); return;
      }
    }
    if (purpose === 'package_session') {
      if (!selectedPackage) { setError('Choose the package to use for this session.'); return; }
    }
    if (purpose === 'package_balance') {
      if (!selectedPackage) { setError('Choose the package this payment is for.'); return; }
      if (isNaN(amt) || amt <= 0) { setError('Amount received must be greater than zero.'); return; }
      if (amt > unpaidAmount(selectedPackage)) {
        setError(`Amount (₱${amt.toLocaleString()}) exceeds the unpaid package balance (₱${unpaidAmount(selectedPackage).toLocaleString()}).`); return;
      }
    }
    let pkgPriceNum = 0, pkgSessionsNum = 0, pkgValidityNum = 0;
    if (purpose === 'package_purchase') {
      pkgPriceNum = parseFloat(pkgPrice);
      pkgSessionsNum = parseInt(pkgSessions, 10);
      pkgValidityNum = parseInt(pkgValidity, 10);
      if (!pkgName.trim()) { setError('Enter the package name.'); return; }
      if (!Number.isInteger(pkgSessionsNum) || pkgSessionsNum < 1 || pkgSessionsNum > 200) { setError('Total sessions must be between 1 and 200.'); return; }
      if (isNaN(pkgPriceNum) || pkgPriceNum <= 0) { setError('Enter the package price.'); return; }
      if (!Number.isInteger(pkgValidityNum) || pkgValidityNum < 1 || pkgValidityNum > 3650) { setError('Validity must be between 1 and 3650 days.'); return; }
      if (isNaN(amt) || amt <= 0) { setError('Enter the amount received now (a down payment or the full price).'); return; }
      if (amt > pkgPriceNum) { setError('The amount received cannot be more than the package price.'); return; }
    }

    if (paymentMethod === 'check' && !checkNumber.trim()) { setError('Check number is required for check payments.'); return; }
    if (paymentMethod === 'wire' && !referenceNumber.trim()) { setError('Reference number is required for wire/bank transfer.'); return; }
    if (!nurseUserId) { setError('Unable to identify your account. Please sign in again.'); return; }
    const dateErr = validateReceivedDate(receivedDate, receivedReason, canBackdate);
    if (dateErr) { setError(dateErr); return; }

    setSaving(true);

    let proofUrl: string | null = null;
    if (proofFile) {
      proofUrl = await uploadProof(proofFile);
      if (!proofUrl) { setError('Failed to upload proof of payment. Please try again.'); setSaving(false); return; }
    }

    // A purchase creates the package first; the payment is then linked to it.
    let packageId: string | null = purpose === 'package_session' || purpose === 'package_balance' ? selectedPackage!.id : null;
    if (purpose === 'package_purchase') {
      const { data: newPkg, error: pkgErr } = await supabase.rpc('create_client_package', {
        p_client_id: appointment.client_id,
        p_name: pkgName.trim(),
        p_total_sessions: pkgSessionsNum,
        p_price: pkgPriceNum,
        p_validity_days: pkgValidityNum,
        p_purchased_on: receivedDate,
        p_branch_id: appointment.branch_id,
      });
      if (pkgErr || !newPkg) {
        setError(pkgErr?.message.includes('Permission denied')
          ? 'You do not have permission to create this package.'
          : `Could not create the package: ${pkgErr?.message ?? 'unknown error'}`);
        setSaving(false); return;
      }
      packageId = newPkg as string;
    }

    // Generate collection number via RPC
    const { data: colNum } = await supabase.rpc('generate_collection_number');

    const now = new Date().toISOString();
    const noCash = isSponsored || purpose === 'package_session';
    const amountDue = purpose === 'package_purchase' ? pkgPriceNum
      : purpose === 'package_balance' ? unpaidAmount(selectedPackage!)
      : noCash ? 0 : appointment.amount_due;

    const insertPayload = {
      collection_number: colNum ?? `NC-${Date.now()}`,
      // Purchases and balance payments belong to the package, not to this visit
      appointment_id: purpose === 'package_purchase' || purpose === 'package_balance' ? null : (appointment.id || null),
      client_id: appointment.client_id,
      branch_id: appointment.branch_id,
      service: appointment.service,
      amount_due: amountDue,
      amount_received: noCash ? 0 : amt,
      payment_method: purpose === 'package_session' ? 'package' : paymentMethod,
      reference_number: paymentMethod === 'wire' ? referenceNumber.trim() : (referenceNumber.trim() || null),
      check_number: paymentMethod === 'check' ? checkNumber.trim() : null,
      payer_name: payerName.trim(),
      collected_by: nurseUserId,
      collected_by_email: nurseEmail,
      collected_at: now,
      received_date: receivedDate,
      received_date_reason: receivedDate < manilaToday() ? receivedReason.trim() : null,
      purpose,
      client_package_id: packageId,
      notes: notes.trim() || null,
      proof_url: proofUrl,
      status: 'collected_by_nurse' as CollectionStatus,
    };

    const { data: inserted, error: insertErr } = await supabase
      .from('nurse_collections')
      .insert(insertPayload)
      .select('id')
      .single();

    if (insertErr || !inserted) {
      const msg = insertErr?.message ?? '';
      if (purpose === 'package_purchase') {
        setError('The package was created but the payment could not be recorded. Record it under "Package balance" so it is not lost.');
      } else if (/no remaining sessions|expired on|void|different client|before the package/.test(msg)) {
        setError(msg);
      } else if (/unpaid package balance/.test(msg)) {
        setError('That amount is more than the unpaid package balance.');
      } else {
        setError('Failed to record payment collection.');
      }
      setSaving(false); return;
    }

    // Audit trail
    await supabase.from('nurse_collection_audit').insert({
      collection_id: inserted.id,
      action: 'recorded',
      performed_by: nurseUserId,
      performed_by_email: nurseEmail,
      role: 'nurse',
      previous_status: null,
      new_status: 'collected_by_nurse',
      new_value: insertPayload as any,
      amount: noCash ? 0 : amt,
      payment_method: insertPayload.payment_method,
      reference_number: referenceNumber.trim() || checkNumber.trim() || null,
    });

    setSaving(false);
    onSaved();
  }

  const methodTiles = ([
    { key: 'cash', label: 'Cash', icon: Banknote },
    { key: 'check', label: 'Check', icon: FileText },
    { key: 'wire', label: 'Wire / Bank Transfer', icon: Building2 },
    ...(payType === 'service'
      ? [{ key: 'sponsored', label: 'Sponsored', icon: Gift }, { key: 'package', label: 'Package', icon: Layers }]
      : []),
  ] as { key: CollectionPaymentMethod; label: string; icon: React.ElementType }[]);

  const dateLabel = isSessionUse ? 'Session Date'
    : payType === 'package_purchase' ? 'Package Purchase Date'
    : 'Date Payment Received';

  const pickerPool = isSessionUse ? usable : owing;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100 sticky top-0 bg-white z-10">
          <div className="flex items-center gap-2">
            <CreditCard className="w-5 h-5 text-teal-600" />
            <h3 className="text-base font-bold text-slate-800">Record Client Payment</h3>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-5 space-y-4">
          {error && (
            <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-3">
              <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0" />
              <p className="text-sm text-red-700 font-medium">{error}</p>
            </div>
          )}

          {/* Appointment summary */}
          <div className="bg-slate-50 rounded-xl p-3 space-y-1">
            <p className="text-sm font-bold text-slate-700">{appointment.client_name}</p>
            <p className="text-xs text-slate-400">{appointment.service} · {appointment.scheduled_date} at {appointment.scheduled_time}</p>
            {appointment.amount_due > 0 && (
              <p className="text-xs font-semibold text-slate-500">Amount Due: ₱{appointment.amount_due.toLocaleString()}</p>
            )}
          </div>

          {/* What this payment is for */}
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-2 block">Payment For</label>
            <div className="grid grid-cols-3 gap-2">
              {PAY_TYPE_OPTIONS.map(o => {
                const disabled = o.key !== 'service' && !hasClient;
                return (
                  <button key={o.key} type="button" disabled={disabled} onClick={() => changePayType(o.key)} title={o.hint}
                    className={`px-2 py-2.5 rounded-xl border-2 text-xs font-bold transition-all disabled:opacity-40 ${payType === o.key ? 'border-teal-500 bg-teal-50 text-teal-700' : 'border-slate-200 text-slate-500 hover:bg-slate-50'}`}>
                    {o.label}
                  </button>
                );
              })}
            </div>
            {!hasClient && <p className="text-xs text-slate-400 mt-1">Package options need a client record on this appointment.</p>}
          </div>

          {/* New package details */}
          {payType === 'package_purchase' && (
            <div className="border border-teal-200 bg-teal-50/40 rounded-xl p-3 space-y-3">
              <div>
                <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Package Name <span className="text-red-500">*</span></label>
                <input type="text" value={pkgName} onChange={e => setPkgName(e.target.value)} placeholder="e.g. IV Glow 10-Session Package"
                  className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-teal-400" />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Sessions <span className="text-red-500">*</span></label>
                  <input type="number" min="1" max="200" step="1" value={pkgSessions} onChange={e => setPkgSessions(e.target.value)}
                    className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-teal-400" />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Price (₱) <span className="text-red-500">*</span></label>
                  <input type="number" min="0" step="0.01" value={pkgPrice}
                    onChange={e => { setPkgPrice(e.target.value); setAmountReceived(e.target.value); }}
                    className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-teal-400" />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Valid (days) <span className="text-red-500">*</span></label>
                  <input type="number" min="1" max="3650" step="1" value={pkgValidity} onChange={e => setPkgValidity(e.target.value)}
                    className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-teal-400" />
                </div>
              </div>
              <p className="text-xs text-slate-500">
                Set the price to what the client actually agreed to pay. Sessions can be used until {validityEndText(receivedDate, pkgValidity)}.
              </p>
            </div>
          )}

          {/* Package picker: use a session, or pay a balance */}
          {(isSessionUse || payType === 'package_balance') && (
            <div>
              <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-2 block">
                {isSessionUse ? 'Package To Use' : 'Package Being Paid'} <span className="text-red-500">*</span>
              </label>
              {packagesLoading ? (
                <p className="text-xs text-slate-400 flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading packages...</p>
              ) : pickerPool.length === 0 ? (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3">
                  <p className="text-xs text-amber-700 font-medium leading-relaxed">
                    {isSessionUse
                      ? (packages.length === 0
                          ? 'This client has no package yet. Use "Buy a package" to record the purchase first.'
                          : 'This client has no package that can be used: every package is used up, expired or void. Ask an administrator to extend one, or record a normal payment.')
                      : 'This client has no package with an unpaid balance.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {pickerPool.map(p => (
                    <button key={p.id} type="button" onClick={() => setSelectedPackageId(p.id)}
                      className={`w-full text-left p-3 rounded-xl border-2 transition-all ${selectedPackageId === p.id ? 'border-teal-500 bg-teal-50' : 'border-slate-200 hover:bg-slate-50'}`}>
                      <p className="text-sm font-bold text-slate-700">{p.name}</p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        {isSessionUse
                          ? `${p.used_sessions} of ${p.total_sessions} used · ${p.remaining_sessions} remaining · valid until ${fmtReceivedDate(p.expires_on)}`
                          : `Unpaid ₱${unpaidAmount(p).toLocaleString()} of ₱${p.price.toLocaleString()}${p.pending_amount > 0 ? ` · ₱${p.pending_amount.toLocaleString()} awaiting confirmation` : ''}`}
                      </p>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Amount received */}
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">
              {payType === 'package_purchase' ? 'Amount Received Now (₱)' : 'Amount Received (₱)'} <span className="text-red-500">*</span>
            </label>
            <input type="number" step="0.01" min="0" value={isNoCash ? '' : amountReceived} onChange={e => setAmountReceived(e.target.value)}
              className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400"
              placeholder="0.00" disabled={isNoCash} />
            {isSessionUse ? (
              <p className="text-xs text-slate-400 mt-1">Package sessions are recorded at ₱0.00. The money was recorded when the package was bought, so this adds no sales.</p>
            ) : paymentMethod === 'sponsored' ? (
              <p className="text-xs text-slate-400 mt-1">Sponsored treatments are recorded at ₱0.00. The service value is tracked separately in financial reports.</p>
            ) : payType === 'package_purchase' ? (
              <p className="text-xs text-slate-400 mt-1">Enter the full price, or the down payment if the client will pay the rest later.</p>
            ) : payType === 'package_balance' && selectedPackage ? (
              <p className="text-xs text-slate-400 mt-1">Unpaid package balance: ₱{unpaidAmount(selectedPackage).toLocaleString()}</p>
            ) : remainingBalance > 0 ? (
              <p className="text-xs text-slate-400 mt-1">Remaining balance: ₱{remainingBalance.toLocaleString()}</p>
            ) : null}
          </div>

          {/* Payment method */}
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-2 block">Payment Method <span className="text-red-500">*</span></label>
            <div className="grid grid-cols-3 gap-2">
              {methodTiles.map(m => (
                <button key={m.key} onClick={() => setPaymentMethod(m.key)}
                  className={`flex flex-col items-center gap-1.5 p-3 rounded-xl border-2 transition-all ${paymentMethod === m.key ? 'border-teal-500 bg-teal-50 text-teal-700' : 'border-slate-200 text-slate-500 hover:bg-slate-50'}`}>
                  <m.icon className="w-5 h-5" />
                  <span className="text-xs font-bold">{m.label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Check number */}
          {paymentMethod === 'check' && (
            <div>
              <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Check Number <span className="text-red-500">*</span></label>
              <input type="text" value={checkNumber} onChange={e => setCheckNumber(e.target.value)}
                className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400"
                placeholder="Enter check number" />
            </div>
          )}

          {/* Reference number for wire */}
          {paymentMethod === 'wire' && (
            <div>
              <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Bank / Transfer Reference Number <span className="text-red-500">*</span></label>
              <input type="text" value={referenceNumber} onChange={e => setReferenceNumber(e.target.value)}
                className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400"
                placeholder="Enter reference number" />
            </div>
          )}

          {/* Payer name */}
          {!isSessionUse && (
            <div>
              <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Payer Name</label>
              <input type="text" value={payerName} onChange={e => setPayerName(e.target.value)}
                className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400"
                placeholder="Payer name" />
            </div>
          )}

          {/* Date the money was actually received */}
          <ReceivedDateField
            value={receivedDate}
            onChange={setReceivedDate}
            reason={receivedReason}
            onReasonChange={setReceivedReason}
            canBackdate={canBackdate}
            label={dateLabel}
          />

          {/* Received by (locked) */}
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Received By</label>
            <div className="px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm text-slate-600 font-medium flex items-center gap-2">
              <ShieldCheck className="w-3.5 h-3.5 text-teal-500" /> {nurseEmail} <span className="text-xs text-slate-400 ml-auto">(locked)</span>
            </div>
          </div>

          {/* Proof of payment */}
          {!isSessionUse && (
            <div>
              <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Proof of Payment (optional)</label>
              <input type="file" accept="image/*,application/pdf" onChange={e => setProofFile(e.target.files?.[0] ?? null)}
                className="w-full text-sm text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-lg file:border-0 file:bg-teal-50 file:text-teal-700 file:font-semibold hover:file:bg-teal-100" />
              {proofFile && <p className="text-xs text-slate-400 mt-1">Selected: {proofFile.name}</p>}
            </div>
          )}

          {/* Notes */}
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Notes</label>
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2}
              className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400 resize-none"
              placeholder={isSessionUse ? 'Optional. The "Package n/total" note is added automatically.' : 'Optional notes...'} />
          </div>

          {isSessionUse ? (
            <div className="bg-teal-50 border border-teal-200 rounded-xl p-3">
              <p className="text-xs text-teal-700 font-medium leading-relaxed">
                <strong>Package session.</strong> This uses one prepaid session and is numbered automatically (for example "Package 2/10"). No payment or sales entry is created. It goes to admin review with ₱0.00 to remit.
              </p>
            </div>
          ) : paymentMethod === 'sponsored' ? (
            <div className="bg-teal-50 border border-teal-200 rounded-xl p-3">
              <p className="text-xs text-teal-700 font-medium leading-relaxed">
                <strong>Sponsored treatment.</strong> No cash collection is required. The service value will be tracked as Sponsored Value in financial reports, separate from cash revenue. This will still appear in remittance review, clearly labeled as Sponsored, contributing ₱0.00 to nurse remittance.
              </p>
            </div>
          ) : (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3">
              <p className="text-xs text-amber-700 font-medium leading-relaxed">
                This payment will be held under your accountability as <strong>Collected by Nurse — Awaiting Remittance</strong>.
                It will not be treated as company revenue until an administrator confirms your remittance.
              </p>
            </div>
          )}

          <button onClick={handleSave} disabled={saving}
            className="w-full flex items-center justify-center gap-2 px-4 py-3 text-sm font-bold text-white bg-teal-600 hover:bg-teal-700 rounded-xl transition-colors disabled:opacity-50">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
            {saving ? 'Recording...' : isSessionUse ? 'Record Package Session' : payType === 'package_purchase' ? 'Record Package Purchase' : 'Record Payment'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** "Dec 1, 2026" for received date plus validity days; a placeholder when the inputs are incomplete. */
function validityEndText(receivedDate: string, validityDays: string): string {
  const days = parseInt(validityDays, 10);
  if (!receivedDate || !Number.isInteger(days) || days < 1) return 'the expiry date';
  const [y, m, d] = receivedDate.split('-').map(Number);
  return fmtReceivedDate(new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10));
}

// ─── Submit Remittance Modal ──────────────────────────────────────────────────

export function SubmitRemittanceModal({
  collection,
  nurseEmail,
  nurseUserId,
  onClose,
  onSaved,
}: {
  collection: NurseCollection;
  nurseEmail: string;
  nurseUserId: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [remittanceMethod, setRemittanceMethod] = useState<RemittanceMethod>('cash_turnover');
  const [remittanceAmount, setRemittanceAmount] = useState(String(collection.amount_received));
  const [remittanceReference, setRemittanceReference] = useState('');
  const [remittanceNotes, setRemittanceNotes] = useState('');
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function uploadProof(file: File): Promise<string | null> {
    const ext = file.name.split('.').pop() || 'jpg';
    const fileName = `remittance-proofs/${Date.now()}_${file.name.replace(/[^a-zA-Z0-9.]/g, '_')}.${ext}`;
    const { error: uploadErr } = await supabase.storage
      .from('payment-receipts')
      .upload(fileName, file, { cacheControl: '3600', upsert: false });
    if (uploadErr) return null;
    // Path, not public URL — see lib/storageUrls.ts.
    return fileName;
  }

  async function handleSubmit() {
    setError(null);
    const amt = parseFloat(remittanceAmount);
    const isSponsored = collection.payment_method === 'sponsored' || collection.payment_method === 'package';
    if (isNaN(amt) || (isSponsored ? amt < 0 : amt <= 0)) { setError(isSponsored ? 'Amount cannot be negative.' : 'Remittance amount must be greater than zero.'); return; }
    if (amt !== collection.amount_received) {
      setError(`Remittance amount (₱${amt.toLocaleString()}) must match the collected amount (₱${collection.amount_received.toLocaleString()}).`); return;
    }
    if (!isSponsored && (remittanceMethod === 'bank_deposit' || remittanceMethod === 'bank_transfer') && !remittanceReference.trim()) {
      setError('Bank/deposit reference is required for bank deposit or bank transfer.'); return;
    }

    setSaving(true);

    let proofUrl: string | null = null;
    if (proofFile) {
      proofUrl = await uploadProof(proofFile);
      if (!proofUrl) { setError('Failed to upload proof of remittance.'); setSaving(false); return; }
    }

    const now = new Date().toISOString();

    const { error: updateErr } = await supabase
      .from('nurse_collections')
      .update({
        status: 'pending_confirmation',
        remittance_method: remittanceMethod,
        remittance_amount: amt,
        remittance_reference: remittanceReference.trim() || null,
        remittance_proof_url: proofUrl,
        remittance_notes: remittanceNotes.trim() || null,
        remitted_at: now,
      })
      .eq('id', collection.id)
      .eq('status', 'collected_by_nurse');

    if (updateErr) { setError('Failed to submit remittance.'); setSaving(false); return; }

    // Audit trail
    await supabase.from('nurse_collection_audit').insert({
      collection_id: collection.id,
      action: 'remittance_submitted',
      performed_by: nurseUserId,
      performed_by_email: nurseEmail,
      role: 'nurse',
      previous_status: 'collected_by_nurse',
      new_status: 'pending_confirmation',
      amount: amt,
      payment_method: remittanceMethod,
      reference_number: remittanceReference.trim() || null,
    });

    setSaving(false);
    onSaved();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100 sticky top-0 bg-white z-10">
          <div className="flex items-center gap-2">
            <ArrowRight className="w-5 h-5 text-teal-600" />
            <h3 className="text-base font-bold text-slate-800">Submit Remittance</h3>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-5 space-y-4">
          {error && (
            <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-3">
              <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0" />
              <p className="text-sm text-red-700 font-medium">{error}</p>
            </div>
          )}

          {/* Collection summary */}
          <div className="bg-slate-50 rounded-xl p-3 space-y-1">
            <p className="text-sm font-bold text-slate-700">{collection.collection_number}</p>
            <p className="text-xs text-slate-400">Collected: ₱{collection.amount_received.toLocaleString()} via {PAYMENT_METHOD_LABELS[collection.payment_method] ?? collection.payment_method}</p>
            <p className="text-xs text-slate-400">Collected at: {new Date(collection.collected_at).toLocaleString()}</p>
          </div>

          {collection.payment_method === 'package' ? (
            <div className="bg-teal-50 border border-teal-200 rounded-xl p-3">
              <p className="text-xs text-teal-700 font-medium leading-relaxed">
                <strong>Package session.</strong> No cash remittance is required. Submitting routes this session to admin review, contributing ₱0.00 to nurse remittance.
              </p>
            </div>
          ) : collection.payment_method === 'sponsored' ? (
            <div className="bg-teal-50 border border-teal-200 rounded-xl p-3">
              <p className="text-xs text-teal-700 font-medium leading-relaxed">
                <strong>Sponsored treatment.</strong> No cash remittance is required. Submitting will route this to admin review for confirmation. The service value will be tracked as Sponsored Value in financial reports, contributing ₱0.00 to nurse remittance.
              </p>
            </div>
          ) : (
            <>
              {/* Remittance method */}
              <div>
                <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-2 block">Remittance Method <span className="text-red-500">*</span></label>
                <div className="grid grid-cols-2 gap-2">
                  {([
                    { key: 'cash_turnover', label: 'Cash Turnover' },
                    { key: 'bank_deposit', label: 'Bank Deposit' },
                    { key: 'bank_transfer', label: 'Bank Transfer' },
                    { key: 'check_turnover', label: 'Check Turnover' },
                  ] as { key: RemittanceMethod; label: string }[]).map(m => (
                    <button key={m.key} onClick={() => setRemittanceMethod(m.key)}
                      className={`px-3 py-2.5 rounded-xl border-2 text-sm font-bold transition-all ${remittanceMethod === m.key ? 'border-teal-500 bg-teal-50 text-teal-700' : 'border-slate-200 text-slate-500 hover:bg-slate-50'}`}>
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Remittance amount */}
              <div>
                <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Amount Being Remitted (₱) <span className="text-red-500">*</span></label>
                <input type="number" step="0.01" min="0" value={remittanceAmount} onChange={e => setRemittanceAmount(e.target.value)}
                  className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400" />
                <p className="text-xs text-slate-400 mt-1">Must match collected amount: ₱{collection.amount_received.toLocaleString()}</p>
              </div>

              {/* Reference for bank methods */}
              {(remittanceMethod === 'bank_deposit' || remittanceMethod === 'bank_transfer') && (
                <div>
                  <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Bank / Deposit Reference <span className="text-red-500">*</span></label>
                  <input type="text" value={remittanceReference} onChange={e => setRemittanceReference(e.target.value)}
                    className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400"
                    placeholder="Enter reference number" />
                </div>
              )}

              {/* Proof of deposit */}
              {(remittanceMethod === 'bank_deposit' || remittanceMethod === 'bank_transfer') && (
                <div>
                  <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Proof of Deposit / Transfer</label>
                  <input type="file" accept="image/*,application/pdf" onChange={e => setProofFile(e.target.files?.[0] ?? null)}
                    className="w-full text-sm text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-lg file:border-0 file:bg-teal-50 file:text-teal-700 file:font-semibold hover:file:bg-teal-100" />
                  {proofFile && <p className="text-xs text-slate-400 mt-1">Selected: {proofFile.name}</p>}
                </div>
              )}

              <div className="bg-blue-50 border border-blue-200 rounded-xl p-3">
                <p className="text-xs text-blue-700 font-medium leading-relaxed">
                  After submission, the status becomes <strong>Remitted — Awaiting Confirmation</strong>.
                  An authorized administrator must confirm before this becomes an official financial record.
                </p>
              </div>
            </>
          )}

          {/* Notes */}
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">Nurse Notes</label>
            <textarea value={remittanceNotes} onChange={e => setRemittanceNotes(e.target.value)} rows={2}
              className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400 resize-none"
              placeholder="Optional notes for the reviewer..." />
          </div>

          <button onClick={handleSubmit} disabled={saving}
            className="w-full flex items-center justify-center gap-2 px-4 py-3 text-sm font-bold text-white bg-teal-600 hover:bg-teal-700 rounded-xl transition-colors disabled:opacity-50">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowRight className="w-4 h-4" />}
            {saving ? 'Submitting...' : 'Submit Remittance'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Payment & Remittance Card ────────────────────────────────────────────────

const SHORT_STATUS_LABELS: Record<CollectionStatus, string> = {
  collected_by_nurse: 'Awaiting Remittance',
  for_remittance: 'Awaiting Remittance',
  pending_confirmation: 'Pending Confirmation',
  confirmed: 'Confirmed',
  rejected: 'Rejected',
  returned: 'Needs Correction',
  cancelled: 'Cancelled',
};

const PAYMENT_METHOD_LABELS: Record<CollectionPaymentMethod, string> = {
  cash: 'Cash',
  check: 'Check',
  wire: 'Wire / Bank Transfer',
  sponsored: 'Sponsored',
  package: 'Package',
};

const PURPOSE_LABELS: Record<CollectionPurpose, string> = {
  service: 'Service',
  package_purchase: 'Package purchase',
  package_balance: 'Package balance payment',
  package_session: 'Package session',
};

const REMITTANCE_METHOD_LABELS: Record<RemittanceMethod, string> = {
  cash_turnover: 'Cash Turnover',
  bank_deposit: 'Bank Deposit',
  bank_transfer: 'Bank Transfer',
  check_turnover: 'Check Turnover',
};

function MetaItem({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value) return null;
  return (
    <div className="min-w-0">
      <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{label}</p>
      <p className="text-xs font-semibold text-slate-600 break-words">{value}</p>
    </div>
  );
}

export function PaymentRemittanceCard({
  collections,
  loadingCollections,
  onRecordPayment,
  onSubmitRemittance,
}: {
  collections: NurseCollection[];
  loadingCollections: boolean;
  onRecordPayment: () => void;
  onSubmitRemittance: (c: NurseCollection) => void;
}) {
  const totalCollected = collections.reduce((s, c) => s + c.amount_received, 0);
  const totalConfirmed = collections.filter(c => c.status === 'confirmed').reduce((s, c) => s + (c.confirmed_amount ?? c.amount_received), 0);
  const totalAwaiting = collections.filter(c => c.status === 'collected_by_nurse' || c.status === 'for_remittance').reduce((s, c) => s + c.amount_received, 0);
  const totalPendingConf = collections.filter(c => c.status === 'pending_confirmation').reduce((s, c) => s + c.amount_received, 0);

  const summaryCards = [
    { label: 'Total Collected', value: totalCollected, bg: 'bg-slate-50', labelColor: 'text-slate-500', valueColor: 'text-slate-800' },
    { label: 'Confirmed', value: totalConfirmed, bg: 'bg-emerald-50', labelColor: 'text-emerald-600', valueColor: 'text-emerald-700' },
    { label: 'Awaiting Remittance', value: totalAwaiting, bg: 'bg-amber-50', labelColor: 'text-amber-600', valueColor: 'text-amber-700' },
    { label: 'Pending Confirmation', value: totalPendingConf, bg: 'bg-blue-50', labelColor: 'text-blue-600', valueColor: 'text-blue-700' },
  ];

  return (
    <div className="mt-6 pt-6 border-t border-slate-200">
      <div className="mb-4">
        <h3 className="text-sm font-bold text-slate-800">Payment & Remittance</h3>
        <p className="text-xs text-slate-400 mt-0.5">Track client collections, nurse-held funds, and remittance confirmation.</p>
      </div>

      {loadingCollections ? (
        <div className="flex items-center gap-2 text-sm text-slate-400 py-6 justify-center">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading payment records...
        </div>
      ) : collections.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-100 shadow-sm p-6 text-center">
          <p className="text-sm text-slate-400 mb-4">No client payments have been recorded for this appointment.</p>
          <button onClick={onRecordPayment} className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-bold text-white bg-teal-600 hover:bg-teal-700 rounded-xl transition-colors">
            <CreditCard className="w-4 h-4" /> Record Client Payment
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Summary cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {summaryCards.map(card => (
              <div key={card.label} className={`rounded-2xl p-4 ${card.bg}`}>
                <p className={`text-[10px] font-bold uppercase tracking-wide ${card.labelColor}`}>{card.label}</p>
                <p className={`text-2xl font-bold mt-1 tabular-nums whitespace-nowrap ${card.valueColor}`}>
                  ₱{card.value.toLocaleString()}
                </p>
              </div>
            ))}
          </div>

          {/* Collection records */}
          <div className="space-y-3">
            {collections.map(c => {
              const cfg = COLLECTION_STATUS_CFG[c.status] ?? COLLECTION_STATUS_CFG.collected_by_nurse;
              const shortLabel = SHORT_STATUS_LABELS[c.status] ?? cfg.label;
              const collectedDate = new Date(c.collected_at);
              const remittedDate = c.remitted_at ? new Date(c.remitted_at) : null;
              const refNum = c.payment_method === 'check' ? c.check_number : c.reference_number;
              return (
                <div key={c.id} className="bg-white rounded-2xl border border-slate-100 shadow-sm p-5">
                  {/* Top row: amount + status badge */}
                  <div className="flex items-start justify-between gap-3 mb-4">
                    <div className="min-w-0">
                      <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{c.collection_number}</p>
                      <p className="text-2xl font-bold text-slate-800 tabular-nums whitespace-nowrap mt-0.5">
                        ₱{c.amount_received.toLocaleString()}
                      </p>
                    </div>
                    <span
                      title={cfg.label}
                      className={`inline-flex items-center px-2.5 py-1 rounded-full border text-[11px] font-bold whitespace-nowrap flex-shrink-0 ${cfg.color} ${cfg.bg}`}
                    >
                      {shortLabel}
                    </span>
                  </div>

                  {/* Metadata grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2.5 mb-4">
                    <MetaItem label="Payment Method" value={PAYMENT_METHOD_LABELS[c.payment_method] ?? c.payment_method} />
                    {c.purpose && c.purpose !== 'service' && <MetaItem label="Package" value={PURPOSE_LABELS[c.purpose]} />}
                    <MetaItem label="Date Collected" value={collectedDate.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })} />
                    <MetaItem label="Collected By" value={c.collected_by_email} />
                    <MetaItem label="Reference Number" value={refNum} />
                    {c.remittance_method && (
                      <MetaItem label="Remittance Method" value={REMITTANCE_METHOD_LABELS[c.remittance_method] ?? c.remittance_method} />
                    )}
                    {remittedDate && (
                      <MetaItem label="Date Remitted" value={remittedDate.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })} />
                    )}
                  </div>

                  {/* Action buttons */}
                  <div className="flex flex-col sm:flex-row sm:justify-end gap-2 pt-3 border-t border-slate-100">
                    {c.status === 'collected_by_nurse' && (
                      <button
                        onClick={() => onSubmitRemittance(c)}
                        className="flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold text-white bg-teal-600 hover:bg-teal-700 rounded-xl transition-colors w-full sm:w-auto"
                      >
                        <ArrowRight className="w-4 h-4" /> Submit Remittance
                      </button>
                    )}
                    {c.status === 'confirmed' && c.receipt_number && (
                      <button
                        className="flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold text-slate-600 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl transition-colors w-full sm:w-auto"
                      >
                        <Receipt className="w-4 h-4" /> View Receipt
                      </button>
                    )}
                    {(c.status === 'confirmed' || c.status === 'pending_confirmation' || c.status === 'rejected' || c.status === 'returned') && (
                      <button
                        className="flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold text-slate-600 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl transition-colors w-full sm:w-auto"
                      >
                        <FileText className="w-4 h-4" /> View Details
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Record payment button */}
          <button
            onClick={onRecordPayment}
            className="w-full flex items-center justify-center gap-2 px-4 py-3 text-sm font-bold text-white bg-teal-600 hover:bg-teal-700 rounded-xl transition-colors"
          >
            <CreditCard className="w-4 h-4" /> Record Client Payment
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Feedback Status Badge ────────────────────────────────────────────────────

export type FeedbackStatus = 'not_sent' | 'sent' | 'opened' | 'completed';

export function FeedbackStatusBadge({ status }: { status: FeedbackStatus }) {
  const cfg: Record<FeedbackStatus, { label: string; color: string; bg: string }> = {
    not_sent: { label: 'Not Sent', color: 'text-slate-600', bg: 'bg-slate-100 border-slate-200' },
    sent: { label: 'Sent', color: 'text-blue-700', bg: 'bg-blue-50 border-blue-200' },
    opened: { label: 'Opened', color: 'text-amber-700', bg: 'bg-amber-50 border-amber-200' },
    completed: { label: 'Completed', color: 'text-emerald-700', bg: 'bg-emerald-50 border-emerald-200' },
  };
  const c = cfg[status];
  return <span className={`inline-flex items-center px-2.5 py-1 rounded-full border text-xs font-bold ${c.color} ${c.bg}`}>{c.label}</span>;
}
