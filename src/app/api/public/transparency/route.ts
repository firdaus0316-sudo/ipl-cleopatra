import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import {
  MONTH_NAMES_ID,
  normalizePeriodCode,
  classifyIncomeBucket,
  isIuranBulananCategory,
  isIncomeInPeriod,
  safeTimestamp,
} from '@/lib/format';
import {
  fetchIncomesFromSheet,
  fetchExpensesFromSheet,
  appendExpenseToSheet,
  fetchKasbonFromSheet,
  fetchTunggakanLamaFromSheet,
  fetchTunggakanNonWargaFromSheet,
  fetchPelunasanHistoryMapFromSheet,
  fetchSaldoAwalFromSheet,
  computeOpeningBalanceForPeriod,
  fetchResidentsFromSheet,
  fetchProofsFromSheet,
  reconcileVerifiedProofsToIncomes,
  isRecentRecordId,
  fetchDansosFromSheets,
  computeDansosSummary,
  fetchBudgetingFromSheets,
  computeBudgetingSummary,
  syncAllDbNamesWithMaster,
} from '@/lib/googleSheet';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const maxDuration = 30;

const MONTH_NAMES_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

function getPeriodLabelIndo(code: string): string {
  if (/^\d{4}-\d{2}$/.test(code)) {
    const [y, m] = code.split('-');
    return `${MONTH_NAMES_ID[m] || m} ${y}`;
  }
  return code;
}

export async function GET() {
  try {
    const db = getDb();
    let latestRolloverPeriod: string | undefined = undefined;
    let saldoAwalEntries = db.saldoAwalHistory || [];

    // Auto-sync live data dari Google Sheets secara real-time
    try {
      const [kasbonRes, tungWRes, tungNWRes, pelunasanMap, expRes, incRes, proofsRes, saldoRes, resRes] = await Promise.all([
        fetchKasbonFromSheet().catch(() => ({ success: false, kasbon: [] })),
        fetchTunggakanLamaFromSheet().catch(() => ({ success: false, tunggakan: [] })),
        fetchTunggakanNonWargaFromSheet().catch(() => ({ success: false, tunggakan: [] })),
        fetchPelunasanHistoryMapFromSheet().catch(() => new Map()),
        fetchExpensesFromSheet().catch(() => ({ success: false, expenses: [] })),
        fetchIncomesFromSheet().catch(() => ({ success: false, incomes: [], voidedIds: [] as string[] })),
        fetchProofsFromSheet().catch(() => ({ success: false, proofs: [] as any[] })),
        fetchSaldoAwalFromSheet().catch(() => ({ success: false, saldoAwal: db.settings.saldoAwal, entries: [] as any[] })),
        fetchResidentsFromSheet().catch(() => ({ success: false, residents: [] })),
      ]);

      if (resRes.success && resRes.residents && resRes.residents.length > 0) {
        db.residents = resRes.residents;
      }

      if (kasbonRes.success && kasbonRes.kasbon.length > 0) {
        const localMap = new Map((db.kasbon || []).map((k) => [k.id, k]));
        db.kasbon = kasbonRes.kasbon.map((s) => {
          const local = localMap.get(s.id);
          const sheetTerbayar = s.terbayar ?? Math.max(0, (s.nominalAwal || s.nominal) - s.nominal);
          const sheetHistory = pelunasanMap.get(s.id);
          return {
            ...s,
            terbayar: sheetTerbayar,
            riwayatPembayaran: (sheetHistory && sheetHistory.length > 0 ? sheetHistory : local?.riwayatPembayaran) || s.riwayatPembayaran || [],
          };
        });
      }

      const combinedTung = [...(tungWRes.tunggakan || []), ...(tungNWRes.tunggakan || [])];
      if (combinedTung.length > 0) {
        const localMap = new Map((db.tunggakanLama || []).map((t) => [t.id, t]));
        db.tunggakanLama = combinedTung.map((s) => {
          const local = localMap.get(s.id);
          const sheetTerbayar = s.terbayar ?? Math.max(0, (s.nominalAwal || s.jumlah) - s.jumlah);
          const sheetHistory = pelunasanMap.get(s.id);
          return {
            ...s,
            terbayar: sheetTerbayar,
            riwayatPembayaran: (sheetHistory && sheetHistory.length > 0 ? sheetHistory : local?.riwayatPembayaran) || s.riwayatPembayaran || [],
          };
        });
      }

      if (expRes.success && expRes.expenses.length > 0) {
        const deletedSet = new Set(db.deletedExpenseIds || []);
        const localMap = new Map((db.expenses || []).map((e) => [e.id, e]));
        db.expenses = expRes.expenses
          .filter((s) => !deletedSet.has(s.id))
          .map((s) => {
            const local = localMap.get(s.id);
            return {
              ...s,
              penerima: (s.penerima && s.penerima !== 'Pihak Terkait / Toko') ? s.penerima : (local?.penerima || s.penerima),
              buktiUrl: local?.buktiUrl || s.buktiUrl,
              driveUrl: local?.driveUrl || s.driveUrl,
            };
          });
      }

      // Auto-reconciliation: Pastikan setiap kasbon aktif di DataKasbon tercatat di pengeluaran (hanya jika baca Sheet berhasil)
      if (kasbonRes.success && expRes.success) {
      const activeKasbonList = db.kasbon || [];
      for (const ksb of activeKasbonList) {
        if (!ksb.nominal || ksb.nominal <= 0) continue;
        if (isRecentRecordId(ksb.id, ksb.timestamp, 120_000)) continue;
        const deterministicExpId = `EXP-KSB-${ksb.id.replace(/^KSB-/, '')}`;
        const exists = (db.expenses || []).some(
          (e) =>
            e.id === `EXP-${ksb.id}` ||
            e.id === deterministicExpId ||
            e.id === ksb.id ||
            e.id.includes(ksb.id) ||
            e.referensiId === ksb.id ||
            (e.kategori === 'Kasbon' &&
              e.penerima?.toLowerCase() === ksb.namaPeminjam?.toLowerCase() &&
              e.nominal === (ksb.nominalAwal || ksb.nominal))
        );
        if (!exists) {
          const missingExpense = {
            id: deterministicExpId,
            tanggal: ksb.tglBackdate || (ksb.timestamp ? ksb.timestamp.slice(0, 10) : new Date().toISOString().slice(0, 10)),
            kategori: 'Kasbon',
            keterangan: `Kasbon: ${ksb.namaPeminjam} - ${ksb.keterangan || 'Pinjaman Petugas'}`,
            penerima: ksb.namaPeminjam,
            nominal: ksb.nominalAwal || ksb.nominal,
            referensiId: ksb.id,
            status: 'Sah' as const,
            createdAt: new Date().toISOString(),
          };
          db.expenses.push(missingExpense);
          try {
            await appendExpenseToSheet(missingExpense, ksb.id);
          } catch {}
        }
      }
      }

      if (incRes.success && incRes.incomes.length > 0) {
        const localMap = new Map((db.incomes || []).map((i) => [i.id, i]));
        db.incomes = incRes.incomes.map((s) => {
          const local = localMap.get(s.id);
          return { ...s, buktiId: local?.buktiId || s.buktiId };
        });
      }

      if (proofsRes.success && proofsRes.proofs) {
        const deletedProofSet = new Set([...(db.deletedIncomeIds || []), ...(db.deletedProofIds || [])]);
        db.proofs = proofsRes.proofs.filter((p) => !deletedProofSet.has(p.id));
      }

      if (incRes.success && proofsRes.success) {
        await reconcileVerifiedProofsToIncomes(db, (incRes as any).voidedIds || []).catch(() => 0);
      }

      if (saldoRes.success) {
        if (saldoRes.saldoAwal) db.settings.saldoAwal = saldoRes.saldoAwal;
        if (Array.isArray((saldoRes as any).entries) && (saldoRes as any).entries.length > 0) {
          saldoAwalEntries = (saldoRes as any).entries;
          db.saldoAwalHistory = saldoAwalEntries;
        }
        if ((saldoRes as any).latestRolloverPeriod) {
          latestRolloverPeriod = (saldoRes as any).latestRolloverPeriod;
        }
      }
    } catch (e) {
      console.warn('Transparency sheet sync error:', e);
    }
    
    // Pastikan seluruh transaksi pendapatan, tunggakan, dan kasbon memakai nama resmi Master Warga
    syncAllDbNamesWithMaster(db);

    const validIncomes = (db.incomes || []).filter((i) => i && i.status === 'Sah');
    const validExpenses = (db.expenses || []).filter((e) => e && e.status === 'Sah');

    const totalIncomes = validIncomes.reduce((sum, i) => sum + (Number(i.nominal) || 0), 0);
    const totalExpenses = validExpenses.reduce((sum, e) => sum + (Number(e.nominal) || 0), 0);
    const saldoAkhir = (Number(db.settings?.saldoAwal) || 0) + totalIncomes - totalExpenses;

    // Periode aktif mengikuti bulan mutasi saldo terbaru di Google Sheet SaldoAwal (mis. Desember 2026)
    const activePeriodCode =
      latestRolloverPeriod || db.settings.periodeAktif || new Date().toISOString().slice(0, 7);
    const activePeriodYear = Number(activePeriodCode.slice(0, 4)) || 2026;
    const activePeriodLabel = getPeriodLabelIndo(activePeriodCode);
    const activePeriodSaldoAwal = computeOpeningBalanceForPeriod(
      activePeriodCode,
      Number(db.settings?.saldoAwal) || 0,
      saldoAwalEntries,
      validIncomes,
      validExpenses
    );

    const periodIncomes = validIncomes.filter((i) => isIncomeInPeriod(i, activePeriodCode, activePeriodYear));
    const periodExpenses = validExpenses.filter((e) => Boolean(e.tanggal && e.tanggal.startsWith(activePeriodCode)));
    const periodTotalIncomes = periodIncomes.reduce((sum, i) => sum + (Number(i.nominal) || 0), 0);
    const periodTotalExpenses = periodExpenses.reduce((sum, e) => sum + (Number(e.nominal) || 0), 0);
    const periodSaldoAkhir = activePeriodSaldoAwal + periodTotalIncomes - periodTotalExpenses;

    let periodPrepaidFutureTotal = 0;
    let periodPrepaidFutureCount = 0;
    const periodPrepaidPeriodsSet = new Set<string>();
    if (/^\d{4}-\d{2}$/.test(activePeriodCode)) {
      const normActive = normalizePeriodCode(activePeriodCode);
      validIncomes.forEach((inc) => {
        if (!isIuranBulananCategory(inc.kategori)) return;
        const bList = Array.isArray(inc.bulan) ? inc.bulan : inc.bulan ? [String(inc.bulan)] : [];
        const normMonths = bList
          .map((b) => normalizePeriodCode(b))
          .filter((b) => /^\d{4}-\d{2}$/.test(b));
        if (normMonths.length > 0 && normMonths.every((m) => m > normActive)) {
          periodPrepaidFutureTotal += Number(inc.nominal) || 0;
          periodPrepaidFutureCount += 1;
          normMonths.forEach((m) => periodPrepaidPeriodsSet.add(m));
        }
      });
    }
    const periodPrepaidFutureLabels = Array.from(periodPrepaidPeriodsSet)
      .sort()
      .map((p) => {
        const [py, pm] = p.split('-');
        const mIdx = parseInt(pm, 10) - 1;
        return `${MONTH_NAMES_SHORT[mIdx] || pm} ${py}`;
      });

    const periodExpenseByCategory: Record<string, number> = {};
    for (const exp of periodExpenses) {
      const cat = exp.kategori || 'Lainnya';
      periodExpenseByCategory[cat] = (periodExpenseByCategory[cat] || 0) + (Number(exp.nominal) || 0);
    }

    const periodIncomeByCategory: Record<string, number> = {};
    for (const inc of periodIncomes) {
      const cat = inc.kategori || 'Iuran Bulanan';
      periodIncomeByCategory[cat] = (periodIncomeByCategory[cat] || 0) + (Number(inc.nominal) || 0);
    }

    const periodExpenseItems = periodExpenses
      .slice()
      .sort((a, b) => safeTimestamp(b.tanggal) - safeTimestamp(a.tanggal))
      .map((e) => ({
        id: e.id,
        tanggal: e.tanggal,
        kategori: e.kategori,
        nominal: e.nominal,
        penerima: e.penerima,
        keterangan: e.keterangan,
      }));

    const periodIuranByPeriodMap: Record<string, number> = {};
    let periodTunggakanTotal = 0;
    let periodKasbonKembaliTotal = 0;
    let periodDonasiLainnyaTotal = 0;
    const periodNonIuranKategoriMap: Record<string, number> = {};

    for (const inc of periodIncomes) {
      const nom = Number(inc.nominal) || 0;
      const bucket = classifyIncomeBucket(inc.kategori);
      if (bucket === 'iuran') {
        const rawPeriod = (Array.isArray(inc.bulan) && inc.bulan[0]) || inc.tanggal?.slice(0, 7) || activePeriodCode;
        const normPeriod = normalizePeriodCode(rawPeriod) || rawPeriod;
        periodIuranByPeriodMap[normPeriod] = (periodIuranByPeriodMap[normPeriod] || 0) + nom;
      } else if (bucket === 'tunggakan') {
        periodTunggakanTotal += nom;
      } else if (bucket === 'kasbon') {
        periodKasbonKembaliTotal += nom;
      } else {
        periodDonasiLainnyaTotal += nom;
        const katName = (inc.kategori || 'Lainnya').trim();
        periodNonIuranKategoriMap[katName] = (periodNonIuranKategoriMap[katName] || 0) + nom;
      }
    }

    const periodIuranByPeriod = Object.entries(periodIuranByPeriodMap)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, nominal]) => {
        let label = period;
        if (/^\d{4}-\d{2}$/.test(period)) {
          const [y, m] = period.split('-');
          const mIdx = parseInt(m, 10) - 1;
          label = `${MONTH_NAMES_SHORT[mIdx] || m} ${y}`;
        }
        return { period, label, nominal };
      });

    // Breakdown expense by category
    const expenseByCategory: Record<string, number> = {};
    for (const exp of validExpenses) {
      const cat = exp.kategori || 'Lainnya';
      expenseByCategory[cat] = (expenseByCategory[cat] || 0) + exp.nominal;
    }

    // Breakdown income by category
    const incomeByCategory: Record<string, number> = {};
    for (const inc of validIncomes) {
      const cat = inc.kategori || 'Iuran Bulanan';
      incomeByCategory[cat] = (incomeByCategory[cat] || 0) + inc.nominal;
    }

    // Rincian iuran masuk per periode (mis. Nov 2026, Des 2026) + pemisahan Tunggakan vs Donasi/Kategori Non-Iuran
    const iuranByPeriodMap: Record<string, number> = {};
    let tunggakanTotal = 0;
    let kasbonKembaliTotal = 0;
    let donasiLainnyaTotal = 0;
    const nonIuranKategoriMap: Record<string, number> = {};

    for (const inc of validIncomes) {
      const nom = Number(inc.nominal) || 0;
      const bucket = classifyIncomeBucket(inc.kategori);
      if (bucket === 'iuran') {
        const rawPeriod = (Array.isArray(inc.bulan) && inc.bulan[0]) || inc.tanggal?.slice(0, 7) || '2026-11';
        const normPeriod = normalizePeriodCode(rawPeriod) || rawPeriod;
        iuranByPeriodMap[normPeriod] = (iuranByPeriodMap[normPeriod] || 0) + nom;
      } else if (bucket === 'tunggakan') {
        tunggakanTotal += nom;
      } else if (bucket === 'kasbon') {
        kasbonKembaliTotal += nom;
      } else {
        donasiLainnyaTotal += nom;
        const katName = (inc.kategori || 'Lainnya').trim();
        nonIuranKategoriMap[katName] = (nonIuranKategoriMap[katName] || 0) + nom;
      }
    }
    const nonIuranTotal = tunggakanTotal + kasbonKembaliTotal + donasiLainnyaTotal;

    const iuranByPeriod = Object.entries(iuranByPeriodMap)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, nominal]) => {
        let label = period;
        if (/^\d{4}-\d{2}$/.test(period)) {
          const [y, m] = period.split('-');
          const mIdx = parseInt(m, 10) - 1;
          label = `${MONTH_NAMES_SHORT[mIdx] || m} ${y}`;
        }
        return { period, label, nominal };
      });

    // Tunggakan Lama & Kasbon Petugas (Pos Piutang & Pinjaman Berjalan)
    const tunggakanLamaList = db.tunggakanLama || [];
    const tunggakanBelumLunas = tunggakanLamaList.filter((t) => t.status !== 'Lunas');
    const totalTunggakanAwal = tunggakanLamaList.reduce((sum, t) => sum + (t.nominalAwal || t.jumlah), 0);
    const totalTunggakanTerbayar = tunggakanLamaList.reduce(
      (sum, t) => sum + (t.terbayar ?? Math.max(0, (t.nominalAwal || t.jumlah) - t.jumlah)),
      0
    );
    const sisaTunggakanBelumBayar = tunggakanBelumLunas.reduce((sum, t) => sum + t.jumlah, 0);

    const kasbonList = db.kasbon || [];
    const kasbonBelumLunas = kasbonList.filter((k) => k.status !== 'Lunas');
    const totalKasbonAwal = kasbonList.reduce((sum, k) => sum + (k.nominalAwal || k.nominal), 0);
    const totalKasbonTerbayar = kasbonList.reduce(
      (sum, k) => sum + (k.terbayar ?? Math.max(0, (k.nominalAwal || k.nominal) - k.nominal)),
      0
    );
    const sisaKasbonBelumKembali = kasbonBelumLunas.reduce((sum, k) => sum + k.nominal, 0);

    // Monthly flow breakdown for Bar Chart (Year 2026 / current year):
    // Iuran Bulanan dikelompokkan berdasarkan PERIODE BULAN iuran (mis. Nov vs Des),
    // sedangkan pemasukan non-iuran (Donasi, Tunggakan, dll.) berdasarkan tanggal transaksi.
    const targetYear = 2026;
    const monthlyMap: Record<number, { masuk: number; keluar: number }> = {};
    for (let m = 0; m < 12; m++) {
      monthlyMap[m] = { masuk: 0, keluar: 0 };
    }

    validIncomes.forEach((inc) => {
      const isRegular = isIuranBulananCategory(inc.kategori);
      const rawPeriod = isRegular && Array.isArray(inc.bulan) && inc.bulan[0] ? normalizePeriodCode(inc.bulan[0]) : '';
      if (isRegular && /^\d{4}-\d{2}$/.test(rawPeriod)) {
        const y = parseInt(rawPeriod.slice(0, 4), 10);
        const m = parseInt(rawPeriod.slice(5, 7), 10) - 1;
        if (y === targetYear && m >= 0 && m < 12) {
          monthlyMap[m].masuk += inc.nominal;
        }
        return;
      }
      if (inc.tanggal) {
        const y = parseInt(inc.tanggal.slice(0, 4), 10);
        const m = parseInt(inc.tanggal.slice(5, 7), 10) - 1;
        if (y === targetYear && !isNaN(m) && m >= 0 && m < 12) {
          monthlyMap[m].masuk += inc.nominal;
        }
      }
    });

    validExpenses.forEach((exp) => {
      if (exp.tanggal) {
        const y = parseInt(exp.tanggal.slice(0, 4), 10);
        const m = parseInt(exp.tanggal.slice(5, 7), 10) - 1;
        if (y === targetYear && !isNaN(m) && m >= 0 && m < 12) {
          monthlyMap[m].keluar += exp.nominal;
        }
      }
    });

    const monthlyFlow = MONTH_NAMES_SHORT.map((name, index) => ({
      month: name,
      monthIndex: index + 1,
      masuk: monthlyMap[index].masuk,
      keluar: monthlyMap[index].keluar,
    }));

    // Recent public expenses
    const recentExpenses = validExpenses
      .slice()
      .sort((a, b) => safeTimestamp(b.tanggal) - safeTimestamp(a.tanggal))
      .slice(0, 15)
      .map((e) => ({
        id: e.id,
        tanggal: e.tanggal,
        kategori: e.kategori,
        nominal: e.nominal,
        penerima: e.penerima,
        keterangan: e.keterangan,
        buktiUrl: e.buktiUrl || null,
      }));

    // Recent public incomes
    const recentIncomes = validIncomes
      .slice()
      .sort((a, b) => safeTimestamp(b.tanggal) - safeTimestamp(a.tanggal))
      .slice(0, 15)
      .map((i) => ({
        id: i.id,
        tanggal: i.tanggal,
        sumber: i.sumber,
        kategori: i.kategori,
        nominal: i.nominal,
      }));

    let dansosList = db.dansos || [];
    let dansosSummary = computeDansosSummary(dansosList);
    let budgetingList = db.budgeting || [];
    let budgetingSummary = computeBudgetingSummary(budgetingList);
    try {
      const [dansosRes, budgetingRes] = await Promise.all([
        fetchDansosFromSheets(db.expenses).catch(() => ({ success: false, entries: [] as any[] })),
        fetchBudgetingFromSheets(db.expenses).catch(() => ({ success: false, entries: [] as any[] })),
      ]);
      if (dansosRes.success) {
        const deletedDansosSet = new Set([...(db.deletedDansosIds || []), ...(db.deletedExpenseIds || [])]);
        dansosList = dansosRes.entries.filter((b) => !deletedDansosSet.has(b.id));
        dansosSummary = computeDansosSummary(dansosList);
      }
      if (budgetingRes.success) {
        const deletedBdgSet = new Set([...(db.deletedBudgetingIds || []), ...(db.deletedExpenseIds || [])]);
        budgetingList = budgetingRes.entries.filter((b) => !deletedBdgSet.has(b.id));
        budgetingSummary = computeBudgetingSummary(budgetingList);
      }
    } catch {}

    return NextResponse.json({
      success: true,
      summary: {
        saldoAwal: db.settings.saldoAwal,
        totalPemasukan: totalIncomes,
        totalPengeluaran: totalExpenses,
        saldoAkhir,
      },
      activePeriod: {
        code: activePeriodCode,
        label: activePeriodLabel,
        year: activePeriodYear,
        saldoAwal: activePeriodSaldoAwal,
        totalPemasukan: periodTotalIncomes,
        totalPengeluaran: periodTotalExpenses,
        saldoAkhir: periodSaldoAkhir,
        prepaidFutureTotal: periodPrepaidFutureTotal,
        prepaidFutureCount: periodPrepaidFutureCount,
        prepaidFutureLabels: periodPrepaidFutureLabels,
        expenseByCategory: periodExpenseByCategory,
        incomeByCategory: periodIncomeByCategory,
        expenses: periodExpenseItems,
        incomeBreakdown: {
          byPeriod: periodIuranByPeriod,
          tunggakan: periodTunggakanTotal,
          kasbonKembali: periodKasbonKembaliTotal,
          donasiLainnya: periodDonasiLainnyaTotal,
          nonIuranKategori: Object.entries(periodNonIuranKategoriMap)
            .sort(([, a], [, b]) => b - a)
            .map(([kategori, nominal]) => ({ kategori, nominal })),
          nonIuran: periodTunggakanTotal + periodKasbonKembaliTotal + periodDonasiLainnyaTotal,
        },
      },
      dansos: {
        ...dansosSummary,
      },
      budgeting: {
        ...budgetingSummary,
      },
      expenseByCategory,
      incomeByCategory,
      incomeBreakdown: {
        byPeriod: iuranByPeriod,
        tunggakan: tunggakanTotal,
        kasbonKembali: kasbonKembaliTotal,
        donasiLainnya: donasiLainnyaTotal,
        nonIuranKategori: Object.entries(nonIuranKategoriMap)
          .sort(([, a], [, b]) => b - a)
          .map(([kategori, nominal]) => ({ kategori, nominal })),
        nonIuran: nonIuranTotal,
      },
      monthlyFlow,
      posPiutang: {
        tunggakan: {
          totalAwal: totalTunggakanAwal,
          totalTerbayar: totalTunggakanTerbayar,
          sisaBelumBayar: sisaTunggakanBelumBayar,
          countBelumLunas: tunggakanBelumLunas.length,
          list: tunggakanLamaList.map((t) => ({
            id: t.id,
            namaWarga: t.namaWarga,
            jumlah: t.jumlah,
            nominalAwal: t.nominalAwal || t.jumlah,
            keterangan: t.keterangan,
            status: t.status,
          })),
        },
        kasbon: {
          totalAwal: totalKasbonAwal,
          totalTerbayar: totalKasbonTerbayar,
          sisaBelumKembali: sisaKasbonBelumKembali,
          countBelumLunas: kasbonBelumLunas.length,
          list: kasbonList.map((k) => ({
            id: k.id,
            namaPeminjam: k.namaPeminjam,
            nominal: k.nominal,
            nominalAwal: k.nominalAwal || k.nominal,
            keterangan: k.keterangan,
            status: k.status,
            tanggal: k.tglBackdate || k.timestamp?.slice(0, 10) || '',
          })),
        },
      },
      recentExpenses,
      recentIncomes,
    }, {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      },
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
