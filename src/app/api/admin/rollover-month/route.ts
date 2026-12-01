import { NextRequest, NextResponse } from 'next/server';
import { getDb, saveDb, addLog } from '@/lib/db';
import { SaldoAwalEntry } from '@/types';
import { MONTH_NAMES_ID, normalizePeriodCode, isIncomeInPeriod } from '@/lib/format';
import { isAdminAuthenticated, unauthorizedAdminResponse } from '@/lib/adminAuth';
import {
  fetchIncomesFromSheet,
  fetchExpensesFromSheet,
  fetchSaldoAwalFromSheet,
  upsertSaldoAwalRolloverToSheet,
  executeSheetWritesWithRetry,
} from '@/lib/googleSheet';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const maxDuration = 30;

function getPeriodLabel(code: string): string {
  if (!code) return '';
  if (/^\d{4}-\d{2}$/.test(code)) {
    const [y, m] = code.split('-');
    return `${MONTH_NAMES_ID[m] || m} ${y}`;
  }
  return code;
}

function getNextPeriodCode(periodCode: string): string {
  if (!periodCode || !/^\d{4}-\d{2}$/.test(periodCode)) {
    return '2026-12';
  }
  const [yStr, mStr] = periodCode.split('-');
  let y = parseInt(yStr, 10);
  let m = parseInt(mStr, 10);
  m += 1;
  if (m > 12) {
    m = 1;
    y += 1;
  }
  return `${y}-${String(m).padStart(2, '0')}`;
}

function isExpenseInPeriod(exp: any, targetPeriod: string): boolean {
  const normTarget = normalizePeriodCode(targetPeriod);
  return Boolean(exp.tanggal && exp.tanggal.startsWith(normTarget));
}

function getEffectiveIncomePeriod(inc: any): string {
  const bList = Array.isArray(inc.bulan) ? inc.bulan : inc.bulan ? [String(inc.bulan)] : [];
  for (const b of bList) {
    const norm = normalizePeriodCode(b);
    if (/^\d{4}-\d{2}$/.test(norm)) return norm;
  }
  if (inc.tanggal) {
    const normTgl = normalizePeriodCode(String(inc.tanggal).slice(0, 7));
    if (/^\d{4}-\d{2}$/.test(normTgl)) return normTgl;
  }
  return '';
}

function computeOpeningBalanceForPeriod(
  targetPeriod: string,
  baseSaldoAwal: number,
  incomes: any[],
  expenses: any[]
): number {
  const normTarget = normalizePeriodCode(targetPeriod);
  if (!/^\d{4}-\d{2}$/.test(normTarget)) return baseSaldoAwal;

  const priorIncomes = incomes
    .filter((i) => {
      if (i.status !== 'Sah') return false;
      const p = getEffectiveIncomePeriod(i);
      return Boolean(p && p < normTarget);
    })
    .reduce((sum, i) => sum + (Number(i.nominal) || 0), 0);

  const priorExpenses = expenses
    .filter((e) => {
      if (e.status !== 'Sah') return false;
      const p = e.tanggal ? normalizePeriodCode(String(e.tanggal).slice(0, 7)) : '';
      return Boolean(p && p < normTarget);
    })
    .reduce((sum, e) => sum + (Number(e.nominal) || 0), 0);

  return baseSaldoAwal + priorIncomes - priorExpenses;
}

export async function GET(req: NextRequest) {
  if (!isAdminAuthenticated(req)) return unauthorizedAdminResponse();
  try {
    const db = getDb();
    const saldoRes = await fetchSaldoAwalFromSheet().catch(() => null);
    const history = saldoRes?.success && saldoRes.entries ? saldoRes.entries : db.saldoAwalHistory || [];
    const baseSaldo = saldoRes?.success && saldoRes.saldoAwal ? saldoRes.saldoAwal : db.settings.saldoAwal;

    return NextResponse.json({
      success: true,
      saldoAwal: baseSaldo,
      periodeAktif: db.settings.periodeAktif || '2026-11',
      history,
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isAdminAuthenticated(req)) return unauthorizedAdminResponse();
  try {
    const body = await req.json();
    const { targetPeriode, saldoAwalBaru, keterangan, tutupPeriodeLama, saldoAwalLama } = body;

    const db = getDb();

    // Ambil data live terbaru langsung dari Google Sheets agar perhitungan mutasi 100% akurat
    const [incRes, expRes, saldoRes] = await Promise.all([
      fetchIncomesFromSheet().catch(() => ({ success: false, incomes: [] as any[] })),
      fetchExpensesFromSheet().catch(() => ({ success: false, expenses: [] as any[] })),
      fetchSaldoAwalFromSheet().catch(() => ({ success: false, saldoAwal: db.settings.saldoAwal, entries: [] as SaldoAwalEntry[] })),
    ]);

    const liveIncomes = incRes.success && incRes.incomes.length > 0 ? incRes.incomes : db.incomes || [];
    const liveExpenses = expRes.success && expRes.expenses.length > 0 ? expRes.expenses : db.expenses || [];
    const liveHistory = saldoRes.success && saldoRes.entries ? saldoRes.entries : db.saldoAwalHistory || [];
    const baseSaldoAwal = saldoRes.success && saldoRes.saldoAwal ? saldoRes.saldoAwal : Number(db.settings.saldoAwal) || 11745000;

    const currentPeriode = normalizePeriodCode(tutupPeriodeLama || db.settings.periodeAktif || '2026-11');
    const nextPeriodeStr = normalizePeriodCode(targetPeriode || getNextPeriodCode(currentPeriode));
    const yearOfCurrentPeriod = Number(currentPeriode.slice(0, 4)) || 2026;

    // Tentukan Saldo Awal periode yang ditutup (pakai riwayat periode tsb bila ada, atau kalkulasi carry-forward kumulatif)
    let currentSaldoAwal = Number(saldoAwalLama);
    if (!Number.isFinite(currentSaldoAwal) || saldoAwalLama === undefined || saldoAwalLama === null || saldoAwalLama === '') {
      const hist = liveHistory.find((h) => h.periode === currentPeriode);
      currentSaldoAwal = hist
        ? hist.jumlah
        : computeOpeningBalanceForPeriod(currentPeriode, baseSaldoAwal, liveIncomes, liveExpenses);
    }

    // Hitung pemasukan sah khusus untuk periode yang ditutup
    const totalMasukPeriode = liveIncomes
      .filter((i) => i.status === 'Sah' && isIncomeInPeriod(i, currentPeriode, yearOfCurrentPeriod))
      .reduce((sum, i) => sum + (Number(i.nominal) || 0), 0);

    // Hitung pengeluaran sah khusus untuk periode yang ditutup
    const totalKeluarPeriode = liveExpenses
      .filter((e) => e.status === 'Sah' && isExpenseInPeriod(e, currentPeriode))
      .reduce((sum, e) => sum + (Number(e.nominal) || 0), 0);

    // Saldo akhir periode terpilih yang dimutasikan jadi saldo awal bulan baru
    let saldoAkhir = Number(saldoAwalBaru);
    if (!Number.isFinite(saldoAkhir) || saldoAwalBaru === undefined || saldoAwalBaru === null || saldoAwalBaru === '') {
      saldoAkhir = currentSaldoAwal + totalMasukPeriode - totalKeluarPeriode;
    }

    const entryId = `SA-ROLLOVER-${nextPeriodeStr}`;
    const desc =
      keterangan?.trim() ||
      `Saldo Awal Bulan ${getPeriodLabel(nextPeriodeStr)} (Pindahan Kas ${getPeriodLabel(currentPeriode)})`;
    const targetDateIso = /^\d{4}-\d{2}$/.test(nextPeriodeStr)
      ? `${nextPeriodeStr}-01`
      : new Date().toISOString().slice(0, 10);

    const newSaldoEntry: SaldoAwalEntry = {
      id: entryId,
      tanggal: targetDateIso,
      periode: nextPeriodeStr,
      keterangan: desc,
      jumlah: saldoAkhir,
      transaksiId: entryId,
      createdAt: new Date().toISOString(),
    };

    // Simpan permanen ke Google Sheet SaldoAwal (upsert berdasarkan SA-ROLLOVER-YYYY-MM agar tidak pernah duplikat)
    const writeRes = await executeSheetWritesWithRetry([
      {
        label: 'SaldoAwal',
        critical: true,
        run: () =>
          upsertSaldoAwalRolloverToSheet({
            tanggal: `${targetDateIso}T00:00:00`,
            keterangan: desc,
            jumlah: saldoAkhir,
            transaksiId: entryId,
          }),
      },
    ]);

    if (!writeRes.success) {
      return NextResponse.json(
        {
          success: false,
          error: writeRes.error || 'Gagal menyimpan mutasi Saldo Awal bulan baru ke Google Sheet SaldoAwal.',
        },
        { status: 502 }
      );
    }

    // Update riwayat lokal (JANGAN menimpa baseSaldoAwal di settings.saldoAwal agar saldo kas kumulatif tidak dobel hitung)
    const nextHistory = [newSaldoEntry, ...liveHistory.filter((h) => h.id !== entryId && h.periode !== nextPeriodeStr)];
    db.saldoAwalHistory = nextHistory;
    db.settings.saldoAwal = baseSaldoAwal;
    db.settings.periodeAktif = nextPeriodeStr;

    saveDb(db);

    addLog(
      'Tutup Buku & Pindah Bulan Kas',
      `Periode ${getPeriodLabel(currentPeriode)} ditutup. Saldo awal ${getPeriodLabel(nextPeriodeStr)} ditetapkan sebesar Rp ${saldoAkhir.toLocaleString('id-ID')}`,
      'Admin'
    );

    return NextResponse.json({
      success: true,
      message: `Berhasil pindah ke periode ${getPeriodLabel(nextPeriodeStr)}! Saldo awal baru Rp ${saldoAkhir.toLocaleString('id-ID')} sudah tersimpan ke Google Sheet SaldoAwal.`,
      saldoAwalBaru: saldoAkhir,
      periodeBaru: nextPeriodeStr,
      entry: newSaldoEntry,
      rincianPerhitungan: {
        periodeDitutup: currentPeriode,
        saldoAwalPeriodeLama: currentSaldoAwal,
        totalMasukPeriode,
        totalKeluarPeriode,
        saldoAkhirMutasi: saldoAkhir,
      },
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
