'use client';
// TermSection.jsx — one collapsible ภาคเรียน/ปีการศึกษา section of a list
// already split by groupByTerm (ชุดข้อสอบที่สร้างไว้แล้ว, ข้อสอบที่บันทึกไว้แล้ว).
// `forceOpen` keeps it open while a search is showing matches inside it.

import { useState } from 'react';

export default function TermSection({ label, count, defaultOpen = false, forceOpen = false, children }) {
  const [openState, setOpen] = useState(defaultOpen);
  const open = forceOpen || openState;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        disabled={forceOpen}
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center gap-2 text-left text-sm font-bold text-indigo-700 bg-indigo-50 enabled:hover:bg-indigo-100 transition-colors rounded-lg px-3 py-2"
      >
        <span className="flex-1">{label}</span>
        <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-white text-indigo-700">{count}</span>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={'h-4 w-4 shrink-0 transition-transform ' + (open ? '' : '-rotate-90')}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && children}
    </div>
  );
}
