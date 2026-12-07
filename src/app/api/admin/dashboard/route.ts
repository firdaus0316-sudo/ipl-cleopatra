import { NextRequest, NextResponse } from 'next/server';
import { getDb, saveDb } from '@/lib/db';
import { MONTH_NAMES_ID, normalizePeriodCode, isIncomeInPeriod, matchIncomeToResident, isIuranBulananCategory, classifyIncomeBucket, safeTimestamp } from '@/lib/format';
import { isAdminAuthenticated, unauthorizedAdminResponse } from '@/lib/adminAuth';
import {
  fetchKasbonFromSheet,
  fetchTunggakanLamaFromSheet,
  fetchTunggakanNonWargaFromSheet,
  fetchPelunasanHistoryMapFromSheet,
  fetchExpensesFromSheet,
  appendExpenseToSheet,
  fetchIncomesFromSheet,
  fetchProofsFromSheet,
  fetchResidentsFromSheet,
  fetchSaldoAwalFromSheet,
  computeOpeningBalanceForPeriod,
  syncAllDbNamesWithMaster,
  reconcileVerifiedProofsToIncomes,
  isRecentRecordId,
  fetchDansosFromSheets,
  computeDansosSummary,
  fetchBudgetingFromSheets,
  computeBudgetingSummary,
} from '@/lib/googleSheet';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const maxDuration = 30;

function getPeriodLabel(code: string): string {
  if (code === 'ALL') return 'Semua Periode (Akumulasi)';
  if (/^\d{4}-\d{2}$/.test(code)) {
    const [y, m] = code.split('-');
    return `${MONTH_NAMES_ID[m] || m} ${y}`;
  }
  return code;
}

function isExpenseInPeriod(exp: any, targetPeriod: string, year: number): boolean {
  if (targetPeriod === 'ALL') {
    return Boolean(exp.tanggal && exp.tanggal.startsWith(String(year)));
  } else {
    const normTarget = normalizePeriodCode(targetPeriod);
    return Boolean(exp.tanggal && exp.tanggal.startsWith(normTarget));
  }
}

export async function GET(req: NextRequest) {
  if (!isAdminAuthenticated(req)) return unauthorizedAdminResponse();
  try {
    const { searchParams } = new URL(req.url);
    const requestedTargetPeriod = searchParams.get('targetPeriod');
    const requestedYear = Number(searchParams.get('year')) || (requestedTargetPeriod && requestedTargetPeriod.startsWith('20') ? Number(requestedTargetPeriod.slice(0, 4)) : 2026);

    const db = getDb();

    // Auto-sync seluruh data Google Sheets secara paralel agar sangat cepat
    let sheetExpOk = false;
    let sheetKasbonOk = false;
    let sheetIncOk = false;
    let sheetProofsOk = false;
    let sheetVoidedIds: string[] = [];
    let latestRolloverPeriod: string | undefined = undefined;
    try {
      const [kasbonRes, wRes, nwRes, pelunasanMap, expRes, resRes, incRes, proofsRes, saldoRes] = await Promise.all([
        fetchKasbonFromSheet().catch(() => ({ success: false, kasbon: [] as any[] })),
        fetchTunggakanLamaFromSheet().catch(() => ({ success: false, tunggakan: [] as any[] })),
        fetchTunggakanNonWargaFromSheet().catch(() => ({ success: false, tunggakan: [] as any[] })),
        fetchPelunasanHistoryMapFromSheet().catch(() => new Map()),
        fetchExpensesFromSheet().catch(() => ({ success: false, expenses: [] as any[] })),
        fetchResidentsFromSheet().catch(() => ({ success: false, residents: [] as any[] })),
        fetchIncomesFromSheet().catch(() => ({ success: false, incomes: [] as any[], voidedIds: [] as string[] })),
        fetchProofsFromSheet().catch(() => ({ success: false, proofs: [] as any[] })),
        fetchSaldoAwalFromSheet().catch(() => ({ success: false, saldoAwal: db.settings.saldoAwal, entries: [] as any[] })),
      ]);
      sheetExpOk = Boolean(expRes.success);
      sheetKasbonOk = Boolean(kasbonRes.success);
      sheetIncOk = Boolean(incRes.success);
      sheetProofsOk = Boolean(proofsRes.success);
      sheetVoidedIds = incRes.voidedIds || [];
      if (saldoRes.success) {
        if (saldoRes.saldoAwal) db.settings.saldoAwal = saldoRes.saldoAwal;
        if (Array.isArray((saldoRes as any).entries) && (saldoRes as any).entries.length > 0) {
          db.saldoAwalHistory = (saldoRes as any).entries;
        }
        if ((saldoRes as any).latestRolloverPeriod) {
          latestRolloverPeriod = (saldoRes as any).latestRolloverPeriod;
          db.settings.periodeAktif = latestRolloverPeriod;
        }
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

      const combinedTung = [...(wRes.tunggakan || []), ...(nwRes.tunggakan || [])];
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

      if (resRes.success && resRes.residents && resRes.residents.length > 0) {
        db.residents = resRes.residents;
      }

      if (incRes.success && incRes.incomes.length > 0) {
        const localMap = new Map((db.incomes || []).map((i) => [i.id, i]));
        db.incomes = incRes.incomes.map((s) => {
          const local = localMap.get(s.id);
          return { ...s, buktiId: local?.buktiId || s.buktiId };
        });
      }

      if (proofsRes.success) {
        const deletedProofSet = new Set([...(db.deletedIncomeIds || []), ...(db.deletedProofIds || [])]);
        const sheetProofMap = new Map(proofsRes.proofs.map((p) => [p.id, p]));
        const nowMs = Date.now();
        const recentLocalOnly = (db.proofs || []).filter(
          (p) => !sheetProofMap.has(p.id) && !deletedProofSet.has(p.id) && nowMs - safeTimestamp(p.createdAt) < 60_000
        );
        db.proofs = [...proofsRes.proofs.filter((p) => !deletedProofSet.has(p.id)), ...recentLocalOnly];
      }
    } catch {}

    // Auto-reconciliation hanya berjalan jika baca Kasbon & Pengeluaran dari Sheet sukses (anti-ghosting)
    if (sheetExpOk && sheetKasbonOk) try {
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
    } catch {}

    // Auto-reconciliation BuktiTransfer (Terverifikasi) -> DataIuran (hanya bila kedua Sheet sukses dibaca)
    if (sheetIncOk && sheetProofsOk) {
      try {
        await reconcileVerifiedProofsToIncomes(db, sheetVoidedIds);
      } catch {}
    }

    // Sinkronkan buku khusus Kas Kecil Dana Dansos (terpisah dari Kas Utama)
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
        db.dansos = dansosList;
        dansosSummary = computeDansosSummary(dansosList);
      }
      if (budgetingRes.success) {
        const deletedBdgSet = new Set([...(db.deletedBudgetingIds || []), ...(db.deletedExpenseIds || [])]);
        budgetingList = budgetingRes.entries.filter((b) => !deletedBdgSet.has(b.id));
        db.budgeting = budgetingList;
        budgetingSummary = computeBudgetingSummary(budgetingList);
      }
    } catch {}

    // Pastikan seluruh data transaksi, bukti, tunggakan, dan kasbon selalu tersinkronisasi dengan nama resmi Master Warga
    syncAllDbNamesWithMaster(db);

    const validIncomes = db.incomes.filter((i) => i.status === 'Sah');
    const validExpenses = db.expenses.filter((e) => e.status === 'Sah');

    const pendingProofsCount = db.proofs.filter((p) => p.status === 'Menunggu Verifikasi').length;
    const verifiedProofsCount = db.proofs.filter((p) => p.status === 'Terverifikasi').length;
    const totalResidentsCount = db.residents.length;
    const activeResidentsCount = db.residents.filter((r) => r.status === 'Aktif').length;
    const inactiveResidentsCount = Math.max(0, totalResidentsCount - activeResidentsCount);

    const tunggakanLamaList = db.tunggakanLama || [];
    const kasbonList = db.kasbon || [];
    const saldoAwalHistory = db.saldoAwalHistory || [];

    // STATISTIK TUNGGAKAN LAMA (TERPISAH SEBAGAI PIUTANG)
    const tunggakanBelumLunas = tunggakanLamaList.filter((t) => t.status !== 'Lunas');
    const totalTunggakanAwal = tunggakanLamaList.reduce((sum, t) => sum + (t.nominalAwal || t.jumlah), 0);
    const totalTunggakanTerbayar = tunggakanLamaList.reduce(
      (sum, t) => sum + (t.terbayar ?? Math.max(0, (t.nominalAwal || t.jumlah) - t.jumlah)),
      0
    );
    const sisaTunggakanBelumBayar = tunggakanBelumLunas.reduce((sum, t) => sum + t.jumlah, 0);

    // STATISTIK KASBON PETUGAS (TERPISAH SEBAGAI PINJAMAN BERJALAN)
    const kasbonBelumLunas = kasbonList.filter((k) => k.status !== 'Lunas');
    const totalKasbonAwal = kasbonList.reduce((sum, k) => sum + (k.nominalAwal || k.nominal), 0);
    const totalKasbonTerbayar = kasbonList.reduce(
      (sum, k) => sum + (k.terbayar ?? Math.max(0, (k.nominalAwal || k.nominal) - k.nominal)),
      0
    );
    const sisaKasbonBelumKembali = kasbonBelumLunas.reduce((sum, k) => sum + k.nominal, 0);

    // ==========================================
    // 1. TARGET vs REALISASI IURAN BULANAN PER PERIODE
    // ==========================================
    const defaultPeriodCode = latestRolloverPeriod || db.settings.periodeAktif || new Date().toISOString().slice(0, 7);
    const activePeriodCode =
      requestedTargetPeriod && requestedTargetPeriod !== 'AUTO' ? requestedTargetPeriod : defaultPeriodCode;
    const isAll = activePeriodCode === 'ALL';

    // Hitung Pemasukan & Pengeluaran Berdasarkan Tahun Berjalan & Periode Pilihan (Dengan Proteksi Anti-NaN & Anti-Error)
    const periodIncomes = validIncomes.filter((i) => isIncomeInPeriod(i, activePeriodCode, requestedYear));
    const totalPemasukanPeriode = periodIncomes.reduce((sum, i) => sum + (Number(i.nominal) || 0), 0);

    const yearIncomes = validIncomes.filter((i) => isIncomeInPeriod(i, 'ALL', requestedYear));
    const totalPemasukanTahun = yearIncomes.reduce((sum, i) => sum + (Number(i.nominal) || 0), 0);

    const periodExpenses = validExpenses.filter((e) => isExpenseInPeriod(e, activePeriodCode, requestedYear));
    const totalPengeluaranPeriode = periodExpenses.reduce((sum, e) => sum + (Number(e.nominal) || 0), 0);

    const yearExpenses = validExpenses.filter((e) => isExpenseInPeriod(e, 'ALL', requestedYear));
    const totalPengeluaranTahun = yearExpenses.reduce((sum, e) => sum + (Number(e.nominal) || 0), 0);

    const totalIncomesAllTime = validIncomes.reduce((sum, i) => sum + (Number(i.nominal) || 0), 0);
    const totalExpensesAllTime = validExpenses.reduce((sum, e) => sum + (Number(e.nominal) || 0), 0);
    const saldoKas = (Number(db.settings.saldoAwal) || 0) + totalIncomesAllTime - totalExpensesAllTime;
    const saldoAwalPeriode = isAll
      ? Number(db.settings.saldoAwal) || 0
      : computeOpeningBalanceForPeriod(
          activePeriodCode,
          Number(db.settings.saldoAwal) || 0,
          saldoAwalHistory,
          validIncomes,
          validExpenses
        );

    // Hitung iuran bayar di muka periode mendatang (> activePeriodCode) agar saldo kas riil langsung jelas
    const MONTH_NAMES_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    let totalPrepaidFuture = 0;
    let countPrepaidFuture = 0;
    const prepaidFuturePeriodsSet = new Set<string>();

    if (!isAll && /^\d{4}-\d{2}$/.test(activePeriodCode)) {
      const normActive = normalizePeriodCode(activePeriodCode);
      validIncomes.forEach((inc) => {
        if (!isIuranBulananCategory(inc.kategori)) return;
        const bList = Array.isArray(inc.bulan) ? inc.bulan : inc.bulan ? [String(inc.bulan)] : [];
        const normMonths = bList
          .map((b) => normalizePeriodCode(b))
          .filter((b) => /^\d{4}-\d{2}$/.test(b));
        if (normMonths.length > 0 && normMonths.every((m) => m > normActive)) {
          totalPrepaidFuture += Number(inc.nominal) || 0;
          countPrepaidFuture += 1;
          normMonths.forEach((m) => prepaidFuturePeriodsSet.add(m));
        }
      });
    }

    const prepaidFuturePeriods = Array.from(prepaidFuturePeriodsSet).sort();
    const prepaidFutureLabels = prepaidFuturePeriods.map((p) => {
      const [py, pm] = p.split('-');
      const mIdx = parseInt(pm, 10) - 1;
      return `${MONTH_NAMES_SHORT[mIdx] || pm} ${py}`;
    });

    const periodePemasukanLabel = isAll ? `Semua Bulan (${requestedYear})` : getPeriodLabel(normalizePeriodCode(activePeriodCode));

    const activeResidents = db.residents.filter((r) => r.status === 'Aktif');
    const totalTargetWarga = activeResidents.length;
    const totalTargetNominal = activeResidents.reduce((acc, r) => acc + (r.tarif || 150000), 0);

    // Kumpulkan seluruh periode yang ada di database transaksi
    const discoveredPeriodCodes = new Set<string>();
    validIncomes.forEach((inc) => {
      const isIuran = isIuranBulananCategory(inc.kategori);
      if (!isIuran) return;
      const bList = Array.isArray(inc.bulan) ? inc.bulan : inc.bulan ? [inc.bulan] : [];
      bList.forEach((b) => {
        const norm = normalizePeriodCode(b);
        if (norm) discoveredPeriodCodes.add(norm);
      });
      if (bList.length === 0 && inc.tanggal) {
        discoveredPeriodCodes.add(inc.tanggal.slice(0, 7));
      }
    });

    // Pastikan seluruh bulan dari requestedYear dan tahun aktif tersedia
    for (let m = 1; m <= 12; m++) {
      discoveredPeriodCodes.add(`${requestedYear}-${String(m).padStart(2, '0')}`);
    }

    const sortedPeriodCodes = Array.from(discoveredPeriodCodes).sort();

    // Helper untuk menghitung per periode
    const calculatePeriodMetrics = (pCode: string) => {
      const paidResidentsMap = new Map<string, { residentId: string; nama: string; blok: string; nominal: number; tanggal: string }>();
      let periodRealisasiNominal = 0;

      validIncomes.forEach((inc) => {
        const isIuran = isIuranBulananCategory(inc.kategori);
        if (!isIuran) return;

        const bList = Array.isArray(inc.bulan) ? inc.bulan : inc.bulan ? [inc.bulan] : [];
        const normalizedBList = bList.map((b) => normalizePeriodCode(b));

        let isMatch = false;
        if (pCode === 'ALL') {
          isMatch =
            normalizedBList.some((b) => b.startsWith(String(requestedYear))) ||
            (normalizedBList.length === 0 && Boolean(inc.tanggal?.startsWith(String(requestedYear))));
        } else {
          isMatch = normalizedBList.includes(pCode);
          if (!isMatch && normalizedBList.length === 0 && inc.tanggal?.startsWith(pCode)) {
            isMatch = true;
          }
        }

        if (isMatch) {
          periodRealisasiNominal += inc.nominal;
          let rId = inc.residentId;
          if (!rId) {
            const matchedResident = activeResidents.find((w) => matchIncomeToResident(inc, w));
            if (matchedResident) rId = matchedResident.id;
          }
          if (rId) {
            paidResidentsMap.set(rId, {
              residentId: rId,
              nama: inc.sumber,
              blok: '',
              nominal: (paidResidentsMap.get(rId)?.nominal || 0) + inc.nominal,
              tanggal: inc.tanggal,
            });
          }
        }
      });

      const wargaSudahBayarCount = paidResidentsMap.size;
      const wargaBelumBayarList = activeResidents
        .filter((r) => !paidResidentsMap.has(r.id))
        .map((r) => ({
          id: r.id,
          nama: r.nama,
          blok: r.blok,
          hp: r.hp || '',
          tarif: r.tarif || 150000,
        }));

      const wargaBelumBayarCount = wargaBelumBayarList.length;
      const sisaNominalBelumTertagih = Math.max(0, totalTargetNominal - periodRealisasiNominal);
      const persenCapaianWarga = totalTargetWarga > 0 ? Math.round((wargaSudahBayarCount / totalTargetWarga) * 100) : 0;
      const persenCapaianNominal = totalTargetNominal > 0 ? Math.round((periodRealisasiNominal / totalTargetNominal) * 100) : 0;

      return {
        periode: pCode,
        periodeLabel: getPeriodLabel(pCode),
        totalTargetWarga,
        totalMasterWarga: totalResidentsCount,
        inactiveWargaCount: inactiveResidentsCount,
        totalTargetNominal,
        wargaSudahBayarCount,
        realisasiNominal: periodRealisasiNominal,
        wargaBelumBayarCount,
        sisaNominalBelumTertagih,
        persenCapaianWarga,
        persenCapaianNominal,
        wargaBelumBayarList,
        wargaSudahBayarList: Array.from(paidResidentsMap.values()),
      };
    };

    // Filter periode agar hanya memuat bulan dari tahun yang dipilih
    const filteredPeriodCodes = sortedPeriodCodes.filter((code) => code.startsWith(String(requestedYear)));

    // Hitung ringkasan cepat untuk semua periode yang tersedia
    const availablePeriods = [
      {
        code: 'ALL',
        label: `Semua Bulan (${requestedYear})`,
        ...(() => {
          const m = calculatePeriodMetrics('ALL');
          return {
            wargaSudahBayarCount: m.wargaSudahBayarCount,
            wargaBelumBayarCount: m.wargaBelumBayarCount,
            realisasiNominal: m.realisasiNominal,
            targetNominal: m.totalTargetNominal,
          };
        })(),
      },
      ...filteredPeriodCodes.map((code) => {
        const m = calculatePeriodMetrics(code);
        return {
          code,
          label: m.periodeLabel,
          wargaSudahBayarCount: m.wargaSudahBayarCount,
          wargaBelumBayarCount: m.wargaBelumBayarCount,
          realisasiNominal: m.realisasiNominal,
          targetNominal: m.totalTargetNominal,
        };
      }),
    ];

    // Data target realisasi iuran untuk periode yang sedang dipilih
    const targetRealisasiIuran = {
      ...calculatePeriodMetrics(activePeriodCode),
      availablePeriods,
    };

    // ==========================================
    // 2. DATA GRAFIK ARUS KAS (CASH FLOW CHART)
    // ==========================================
    // Agregasi transaksi harian untuk visualisasi arus kas sesuai periode & tahun aktif.
    // Jika periode berupa bulan spesifik (mis. 2026-12 / Desember 2026), semua titik sumbu-X
    // dipastikan berada di dalam bulan berjalan (iuran Desember yang dibayar di muka pada November
    // dirangkum pada tanggal 01 bulan berjalan agar tidak menampilkan tanggal bulan sebelumnya).
    const dailyMap = new Map<string, { masuk: number; keluar: number }>();
    const isSpecificMonth = !isAll && /^\d{4}-\d{2}$/.test(activePeriodCode);
    const periodStartDate = isSpecificMonth ? `${activePeriodCode}-01` : `${requestedYear}-01-01`;
    const periodEndDate = isSpecificMonth
      ? (() => {
          const [py, pm] = activePeriodCode.split('-').map(Number);
          const lastDay = new Date(py, pm, 0).getDate();
          return `${activePeriodCode}-${String(lastDay).padStart(2, '0')}`;
        })()
      : `${requestedYear}-12-31`;

    const clampDateToActivePeriod = (rawDate?: string): string => {
      const base = rawDate && /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : periodStartDate;
      if (!isSpecificMonth) return base;
      if (base < periodStartDate) return periodStartDate;
      if (base > periodEndDate) return periodEndDate;
      return base;
    };

    // Masukkan transaksi kas masuk periode aktif
    periodIncomes.forEach((inc) => {
      const dateStr = clampDateToActivePeriod(inc.tanggal);
      const existing = dailyMap.get(dateStr) || { masuk: 0, keluar: 0 };
      existing.masuk += Number(inc.nominal) || 0;
      dailyMap.set(dateStr, existing);
    });

    // Masukkan transaksi kas keluar periode aktif
    periodExpenses.forEach((exp) => {
      const dateStr = clampDateToActivePeriod(exp.tanggal);
      const existing = dailyMap.get(dateStr) || { masuk: 0, keluar: 0 };
      existing.keluar += Number(exp.nominal) || 0;
      dailyMap.set(dateStr, existing);
    });

    // Urutkan berdasarkan tanggal
    const sortedDates = Array.from(dailyMap.keys()).sort();
    // Mulai Saldo Berjalan dari Saldo Awal periode aktif (mis. Desember 2026 = Rp 9.514.000)
    let rollingBalance = saldoAwalPeriode;

    const dailyCashFlow = sortedDates.map((dateStr) => {
      const item = dailyMap.get(dateStr)!;
      rollingBalance += item.masuk - item.keluar;

      // Format label hari & bulan sederhana: misal '01 Des'
      const parts = dateStr.split('-');
      const d = parts[2] || '01';
      const m = parts[1] || '12';
      const monthNamesShort = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
      const mIdx = parseInt(m, 10) - 1;
      const label = `${d} ${monthNamesShort[mIdx] || 'Des'}`;

      return {
        tanggal: dateStr,
        label,
        masuk: item.masuk,
        keluar: item.keluar,
        surplusDefisit: item.masuk - item.keluar,
        saldoKumulatif: rollingBalance,
      };
    });

    const cashFlowChart = {
      saldoAwal: saldoAwalPeriode,
      totalMasuk: totalPemasukanPeriode,
      totalKeluar: totalPengeluaranPeriode,
      surplusDefisit: totalPemasukanPeriode - totalPengeluaranPeriode,
      saldoAkhir: isAll ? saldoKas : rollingBalance,
      periodeLabel: periodePemasukanLabel,
      dailyData: dailyCashFlow,
    };

    // Recent 5 pending proofs
    const pendingProofs = db.proofs
      .filter((p) => p.status === 'Menunggu Verifikasi')
      .slice(0, 5);

    // Recent 8 transactions combined (filter berdasarkan periode jika bukan ALL)
    const txIncomes = periodIncomes.map((inc) => ({
      id: inc.id,
      type: 'income' as const,
      tanggal: inc.tanggal,
      deskripsi: `${inc.kategori} - ${inc.sumber}`,
      nominal: inc.nominal,
      status: inc.status,
    }));
    const txExpenses = periodExpenses.map((exp) => ({
      id: exp.id,
      type: 'expense' as const,
      tanggal: exp.tanggal,
      deskripsi: `${exp.kategori} (${exp.penerima})`,
      nominal: exp.nominal,
      status: exp.status,
    }));
    const combinedTransactions = [...txIncomes, ...txExpenses]
      .sort((a, b) => new Date(b.tanggal).getTime() - new Date(a.tanggal).getTime())
      .slice(0, 8);

    // Rincian Pemasukan Terpisah berdasarkan Bucket (Iuran Bulanan vs Bayar Tunggakan vs Pengembalian Kasbon vs Kategori Non-Bulanan)
    let pemasukanIuranBulanan = 0;
    let pemasukanTunggakan = 0;
    let pemasukanKasbonKembali = 0;
    let pemasukanNonIuranKategori = 0;
    const nonIuranKategoriMap: Record<string, { kategori: string; nominal: number; count: number }> = {};

    periodIncomes.forEach((inc) => {
      const nom = Number(inc.nominal) || 0;
      const bucket = classifyIncomeBucket(inc.kategori);
      if (bucket === 'iuran') {
        pemasukanIuranBulanan += nom;
      } else if (bucket === 'tunggakan') {
        pemasukanTunggakan += nom;
      } else if (bucket === 'kasbon') {
        pemasukanKasbonKembali += nom;
      } else {
        pemasukanNonIuranKategori += nom;
        const katName = (inc.kategori || 'Lainnya').trim();
        if (!nonIuranKategoriMap[katName]) {
          nonIuranKategoriMap[katName] = { kategori: katName, nominal: 0, count: 0 };
        }
        nonIuranKategoriMap[katName].nominal += nom;
        nonIuranKategoriMap[katName].count += 1;
      }
    });

    let pemasukanTunggakanTahun = 0;
    let pemasukanKasbonKembaliTahun = 0;
    let pemasukanNonIuranKategoriTahun = 0;
    const nonIuranKategoriTahunMap: Record<string, { kategori: string; nominal: number; count: number }> = {};

    yearIncomes.forEach((inc) => {
      const nom = Number(inc.nominal) || 0;
      const bucket = classifyIncomeBucket(inc.kategori);
      if (bucket === 'tunggakan') {
        pemasukanTunggakanTahun += nom;
      } else if (bucket === 'kasbon') {
        pemasukanKasbonKembaliTahun += nom;
      } else if (bucket === 'lainnya') {
        pemasukanNonIuranKategoriTahun += nom;
        const katName = (inc.kategori || 'Lainnya').trim();
        if (!nonIuranKategoriTahunMap[katName]) {
          nonIuranKategoriTahunMap[katName] = { kategori: katName, nominal: 0, count: 0 };
        }
        nonIuranKategoriTahunMap[katName].nominal += nom;
        nonIuranKategoriTahunMap[katName].count += 1;
      }
    });

    const expCatMap: Record<string, { kategori: string; nominal: number; count: number }> = {};
    periodExpenses.forEach((exp) => {
      const katName = (exp.kategori || 'Lainnya').trim();
      if (!expCatMap[katName]) {
        expCatMap[katName] = { kategori: katName, nominal: 0, count: 0 };
      }
      expCatMap[katName].nominal += Number(exp.nominal) || 0;
      expCatMap[katName].count += 1;
    });
    const pengeluaranKategoriBreakdown = Object.values(expCatMap).sort((a, b) => b.nominal - a.nominal);

    return NextResponse.json({
      success: true,
      stats: {
        // KAS RIIL RT (Mengikuti tahun & periode berjalan yang dipilih)
        saldoKas,
        saldoAwal: db.settings.saldoAwal,
        saldoAwalPeriode,
        totalPrepaidFuture,
        countPrepaidFuture,
        prepaidFuturePeriods,
        prepaidFutureLabels,
        latestRolloverPeriod: latestRolloverPeriod || activePeriodCode,
        totalPemasukan: totalPemasukanPeriode,
        totalPemasukanPeriode,
        totalPemasukanTahun,
        totalPemasukanAllTime: totalIncomesAllTime,
        pemasukanIuranBulanan,
        pemasukanTunggakan,
        pemasukanKasbonKembali,
        pemasukanNonIuranKategori,
        pemasukanNonIuran: pemasukanTunggakan + pemasukanKasbonKembali + pemasukanNonIuranKategori,
        pemasukanTunggakanTahun,
        pemasukanKasbonKembaliTahun,
        pemasukanNonIuranKategoriTahun,
        nonIuranKategoriBreakdown: Object.values(nonIuranKategoriMap).sort((a, b) => b.nominal - a.nominal),
        nonIuranKategoriBreakdownTahun: Object.values(nonIuranKategoriTahunMap).sort((a, b) => b.nominal - a.nominal),
        totalPengeluaran: totalPengeluaranPeriode,
        totalPengeluaranPeriode,
        totalPengeluaranTahun,
        totalPengeluaranAllTime: totalExpensesAllTime,
        pengeluaranKategoriBreakdown,
        periodeAktif: activePeriodCode,
        periodeLabel: periodePemasukanLabel,
        periodePemasukanLabel,
        isPeriodAll: isAll,
        selectedYear: requestedYear,
        pendingProofsCount,
        verifiedProofsCount,
        totalResidentsCount,
        activeResidentsCount,
        inactiveResidentsCount,

        // PIUTANG TUNGGAKAN LAMA
        tunggakanLamaCount: tunggakanBelumLunas.length,
        totalTunggakanAwal,
        totalTunggakanTerbayar,
        totalTunggakanLama: sisaTunggakanBelumBayar,

        // PINJAMAN KASBON PETUGAS
        kasbonAktifCount: kasbonBelumLunas.length,
        totalKasbonAwal,
        totalKasbonTerbayar,
        totalKasbonAktif: sisaKasbonBelumKembali,

        // KAS KECIL DANA DANSOS (TERPISAH DARI KAS UTAMA)
        saldoDansos: dansosSummary.saldoDansos,
        saldoAwalDansos: dansosSummary.saldoAwalDansos,
        countSaldoAwalDansos: dansosSummary.countSaldoAwal,
        totalPemindahanDansos: dansosSummary.totalPemindahan,
        countPemindahanDansos: dansosSummary.countPemindahan,
        totalMasukKhususDansos: dansosSummary.totalMasukKhusus,
        totalPenyaluranDansos: dansosSummary.totalPenyaluran,
        countPenyaluranDansos: dansosSummary.countPenyaluran,

        // POS ANGGARAN & BUDGETING BULAN DEPAN (TERPISAH DARI KAS UTAMA)
        saldoBudgeting: budgetingSummary.saldoBudgeting,
        totalPemindahanBudgeting: budgetingSummary.totalPemindahan,
        countPemindahanBudgeting: budgetingSummary.countPemindahan,
        totalRencanaBudgeting: budgetingSummary.totalRencana,
        countRencanaBudgeting: budgetingSummary.countRencana,
        totalRencanaBelumRealisasiBudgeting: budgetingSummary.totalRencanaBelumRealisasi,
        totalRealisasiBudgeting: budgetingSummary.totalRealisasi,
        countRealisasiBudgeting: budgetingSummary.countRealisasi,
        totalDikembalikanBudgeting: budgetingSummary.totalDikembalikan,
        selisihDanaVsRencanaBudgeting: budgetingSummary.selisihDanaVsRencana,
      },
      pendingProofs,
      recentTransactions: combinedTransactions,
      recentLogs: db.logs.slice(0, 6),
      tunggakanLama: tunggakanLamaList,
      kasbon: kasbonList,
      dansosSummary,
      dansosList,
      budgetingSummary,
      budgetingList,
      saldoAwalHistory,
      targetRealisasiIuran,
      cashFlowChart,
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
