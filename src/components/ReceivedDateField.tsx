import { Calendar, Lock } from 'lucide-react';
import { manilaToday, fmtReceivedDate } from '../lib/paymentDates';

/**
 * "Date Payment Received" input shared by every payment form.
 * Without the payments.backdate permission the date is locked to today. With it,
 * any date up to today can be chosen, and a reason is required for past dates.
 */
export default function ReceivedDateField({
  value, onChange, reason, onReasonChange, canBackdate, label = 'Date Payment Received',
}: {
  value: string;
  onChange: (v: string) => void;
  reason: string;
  onReasonChange: (v: string) => void;
  canBackdate: boolean;
  label?: string;
}) {
  const today = manilaToday();
  const isPast = value !== '' && value < today;

  return (
    <div className="space-y-2">
      <div>
        <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 flex items-center gap-1.5">
          <Calendar className="w-3.5 h-3.5" /> {label} <span className="text-red-500">*</span>
        </label>
        <input
          type="date"
          value={value}
          max={today}
          disabled={!canBackdate}
          onChange={e => onChange(e.target.value)}
          className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-400 disabled:bg-slate-50 disabled:text-slate-500"
        />
        {canBackdate ? (
          <p className="text-xs text-slate-400 mt-1">
            When the money was actually received. Recorded in the system on {fmtReceivedDate(today)}.
          </p>
        ) : (
          <p className="text-xs text-slate-400 mt-1 flex items-center gap-1">
            <Lock className="w-3 h-3" /> Locked to today. Ask an administrator for the Backdate Payments permission to record an earlier date.
          </p>
        )}
      </div>

      {isPast && (
        <div>
          <label className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-1.5 block">
            Reason for earlier date <span className="text-red-500">*</span>
          </label>
          <input
            type="text"
            value={reason}
            onChange={e => onReasonChange(e.target.value)}
            placeholder="e.g. Received Sept 28, entered late"
            className="w-full px-4 py-2.5 border border-amber-200 bg-amber-50/40 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-amber-400"
          />
        </div>
      )}
    </div>
  );
}

/** Returns an error message when the date or reason is not acceptable, otherwise null. */
export function validateReceivedDate(value: string, reason: string, canBackdate: boolean): string | null {
  const today = manilaToday();
  if (!value) return 'Choose the date the payment was received.';
  if (value > today) return 'The received date cannot be in the future.';
  if (value < today) {
    if (!canBackdate) return 'You do not have permission to record a payment dated before today.';
    if (!reason.trim()) return 'Enter a reason for recording an earlier received date.';
  }
  return null;
}
