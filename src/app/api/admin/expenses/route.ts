import { NextRequest, NextResponse } from 'next/server';
import { getDb, saveDb, addLog } from '@/lib/db';
import { ExpenseTransaction } from '@/types';
import { uploadToGoogleDrive } from '@/lib/driveUpload';
import { isAdminAuthenticated, unauthorizedAdminResponse } from '@/lib/adminAuth';
import { safeTimestamp } from '@/lib/format';
import {
  appendExpenseToSheet,
  appendBuktiStrukToSheet,
  deleteExpenseFromSheet,
  fetchExpensesFromSheet,
  fetchKasbonFromSheet,
  updateExpenseInSheet,
  executeSheetWritesWithRetry,
  isRecentRecordId,
} from '@/lib/googleSheet';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(req: NextRequest) {
  if (!isAdminAuthenticated(req)) return unauthorizedAdminResponse();
  try {
    const db = getDb();
    let expenses = db.expenses || [];

    let sheetExpOk = false;
    try {
      const sheetRes = await fetchExpensesFromSheet();
      sheetExpOk = Boolean(sheetRes.success);
      if (sheetRes.success && sheetRes.expenses.length > 0) {
        const deletedSet = new Set(db.deletedExpenseIds || []);
        const localMap = new Map(expenses.map((e) => [e.id, e]));

        // Google Sheet adalah Single Source of Truth pengeluaran
        expenses = sheetRes.expenses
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

        db.expenses = expenses;
        saveDb(db);
      }
    } catch (e) {
      console.warn('Gagal fetch live expenses dari sheet:', e);
    }

    // Auto-reconciliation: Pastikan setiap kasbon aktif di DataKasbon tercatat di pengeluaran kas (hanya jika Sheet berhasil dibaca)
    if (sheetExpOk) try {
      const ksbRes = await fetchKasbonFromSheet();
      if (ksbRes.success && ksbRes.kasbon.length > 0) {
        db.kasbon = ksbRes.kasbon;
      }

      if (ksbRes.success) {
        const activeKasbonList = db.kasbon || [];
        let updated = false;
        for (const ksb of activeKasbonList) {
          if (!ksb.nominal || ksb.nominal <= 0) continue;
          if (isRecentRecordId(ksb.id, ksb.timestamp, 120_000)) continue;
          const deterministicExpId = `EXP-KSB-${ksb.id.replace(/^KSB-/, '')}`;
          const exists = expenses.some(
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
            const missingExpense: ExpenseTransaction = {
              id: deterministicExpId,
              tanggal: ksb.tglBackdate || (ksb.timestamp ? ksb.timestamp.slice(0, 10) : new Date().toISOString().slice(0, 10)),
              kategori: 'Kasbon',
              keterangan: `Kasbon: ${ksb.namaPeminjam} - ${ksb.keterangan || 'Pinjaman Petugas'}`,
              penerima: ksb.namaPeminjam,
              nominal: ksb.nominalAwal || ksb.nominal,
              referensiId: ksb.id,
              status: 'Sah',
              createdAt: new Date().toISOString(),
            };
            expenses.unshift(missingExpense);
            updated = true;
            try {
              await appendExpenseToSheet(missingExpense, ksb.id);
            } catch {}
          }
        }
        if (updated) {
          db.expenses = expenses;
          saveDb(db);
        }
      }
    } catch (err) {
      console.warn('Kasbon reconciliation error:', err);
    }

    expenses.sort((a, b) => safeTimestamp(b.tanggal) - safeTimestamp(a.tanggal));
    return NextResponse.json({ success: true, data: expenses });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isAdminAuthenticated(req)) return unauthorizedAdminResponse();
  try {
    const body = await req.json();
    const { tanggal, kategori, nominal, penerima, keterangan, buktiUrl } = body;

    const parsedNominal = Number(nominal);
    if (!tanggal || !kategori || !penerima || !Number.isFinite(parsedNominal) || parsedNominal <= 0) {
      return NextResponse.json(
        { success: false, error: 'Tanggal, kategori, nama penerima, dan nominal valid (> 0) wajib diisi.' },
        { status: 400 }
      );
    }

    const db = getDb();
    const expenseId = `EXP-${Date.now()}`;

    let finalBuktiUrl = buktiUrl || undefined;
    let driveUrl: string | undefined = undefined;

    // Otomatis simpan bukti nota / struk ke folder Google Drive BuktiFoto (1vtrUVcUZ_gnrF638A9B9DzmiTwPzp8CB)
    if (buktiUrl && (buktiUrl.startsWith('data:image') || buktiUrl.startsWith('data:application/pdf'))) {
      const cleanCat = kategori.trim().replace(/[^a-zA-Z0-9]/g, '_');
      const cleanRec = penerima.trim().replace(/[^a-zA-Z0-9]/g, '_');
      const filename = `Struk_${expenseId}_${cleanCat}_${cleanRec}.jpg`;

      const webhookUrl = db.settings.googleDriveWebhookUrl || db.settings.linkPenyimpananBuktiDrive;
      const driveRes = await uploadToGoogleDrive(buktiUrl, filename, webhookUrl);
      if (driveRes.success && driveRes.fileUrl) {
        driveUrl = driveRes.fileUrl;
        finalBuktiUrl = driveRes.fileUrl;
      }
    }

    const newExpense: ExpenseTransaction = {
      id: expenseId,
      tanggal: tanggal.slice(0, 10),
      kategori: kategori.trim(),
      nominal: Number(nominal),
      penerima: penerima.trim(),
      keterangan: keterangan?.trim() || '',
      buktiUrl: finalBuktiUrl,
      driveUrl,
      status: 'Sah',
      createdAt: new Date().toISOString(),
    };

    db.expenses.unshift(newExpense);
    saveDb(db);

    // Otomatis sinkronkan paralel ke Google Sheet DataPengeluaran & BuktiStruk dengan retry + validasi wajib
    const sheetTasks = [
      { label: 'DataPengeluaran', critical: true, run: () => appendExpenseToSheet(newExpense) },
      ...(newExpense.buktiUrl || newExpense.driveUrl
        ? [{ label: 'BuktiStruk', critical: false, run: () => appendBuktiStrukToSheet(newExpense) }]
        : []),
    ];
    const writeRes = await executeSheetWritesWithRetry(sheetTasks);
    if (!writeRes.success) {
      db.expenses = (db.expenses || []).filter((e) => e.id !== newExpense.id);
      saveDb(db);
      return NextResponse.json(
        {
          success: false,
          error: writeRes.error || 'Gagal menyimpan pengeluaran ke Google Sheet DataPengeluaran. Transaksi dibatalkan agar laporan tetap sinkron.',
        },
        { status: 502 }
      );
    }

    addLog(
      'Catat Pengeluaran Kas',
      `Pengeluaran ${expenseId} (${newExpense.kategori}) kepada ${newExpense.penerima} sebesar Rp ${newExpense.nominal.toLocaleString('id-ID')}`,
      'Admin'
    );

    return NextResponse.json({
      success: true,
      message: 'Transaksi pengeluaran berhasil dicatat!',
      data: newExpense,
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  if (!isAdminAuthenticated(req)) return unauthorizedAdminResponse();
  try {
    const body = await req.json();
    const { id, action } = body;

    if (!id) {
      return NextResponse.json({ success: false, error: 'ID pengeluaran wajib diisi.' }, { status: 400 });
    }

    const db = getDb();
    let exp = db.expenses.find((e) => e.id === id);

    if (!exp) {
      try {
        const sheetRes = await fetchExpensesFromSheet();
        if (sheetRes.success && sheetRes.expenses.length > 0) {
          db.expenses = sheetRes.expenses;
          exp = db.expenses.find((e) => e.id === id);
        }
      } catch {}
    }

    if (!exp) {
      return NextResponse.json({ success: false, error: 'Transaksi pengeluaran tidak ditemukan.' }, { status: 404 });
    }

    // Aksi: Edit Transaksi Pengeluaran
    if (action === 'edit' || (!action && (body.nominal !== undefined || body.keterangan !== undefined || body.kategori !== undefined))) {
      const { tanggal, kategori, nominal, penerima, keterangan, buktiUrl } = body;

      let finalBuktiUrl = exp.buktiUrl;
      let finalDriveUrl = exp.driveUrl;

      // Upload ke Google Drive BuktiFoto jika ada bukti base64 baru
      if (buktiUrl && (buktiUrl.startsWith('data:image') || buktiUrl.startsWith('data:application/pdf'))) {
        const cleanCat = (kategori || exp.kategori).trim().replace(/[^a-zA-Z0-9]/g, '_');
        const cleanRec = (penerima || exp.penerima).trim().replace(/[^a-zA-Z0-9]/g, '_');
        const filename = `Struk_${exp.id}_${cleanCat}_${cleanRec}.jpg`;
        const webhookUrl = db.settings.googleDriveWebhookUrl || db.settings.linkPenyimpananBuktiDrive;
        const driveRes = await uploadToGoogleDrive(buktiUrl, filename, webhookUrl);
        if (driveRes.success && driveRes.fileUrl) {
          finalDriveUrl = driveRes.fileUrl;
          finalBuktiUrl = driveRes.fileUrl;
        }
      } else if (buktiUrl === '') {
        finalBuktiUrl = '';
        finalDriveUrl = '';
      }

      const prevExp = { ...exp };
      if (tanggal) exp.tanggal = tanggal.slice(0, 10);
      if (kategori) exp.kategori = kategori.trim();
      if (nominal !== undefined && Number(nominal) > 0) exp.nominal = Number(nominal);
      if (penerima) exp.penerima = penerima.trim();
      if (keterangan !== undefined) exp.keterangan = keterangan.trim();
      exp.buktiUrl = finalBuktiUrl;
      exp.driveUrl = finalDriveUrl;

      saveDb(db);

      // Real-time auto sync ke Google Sheet DataPengeluaran & BuktiStruk (wajib berhasil)
      const writeRes = await executeSheetWritesWithRetry([
        { label: 'DataPengeluaran', critical: true, run: () => updateExpenseInSheet(exp) },
      ]);
      if (!writeRes.success) {
        Object.assign(exp, prevExp);
        saveDb(db);
        return NextResponse.json(
          { success: false, error: writeRes.error || 'Gagal memperbarui pengeluaran di Google Sheet DataPengeluaran.' },
          { status: 502 }
        );
      }

      addLog(
        'Edit Pengeluaran',
        `Memperbarui pengeluaran ${exp.id} (${exp.kategori}) menjadi Rp ${exp.nominal.toLocaleString('id-ID')} - ${exp.keterangan} (Penerima: ${exp.penerima})`,
        'Admin'
      );

      return NextResponse.json({
        success: true,
        message: 'Transaksi pengeluaran berhasil diperbarui.',
        data: exp,
      });
    }

    if (action === 'void') {
      const prevStatus = exp.status;
      exp.status = 'Dibatalkan';
      saveDb(db);
      const writeRes = await executeSheetWritesWithRetry([
        { label: 'DataPengeluaran', critical: true, run: () => updateExpenseInSheet(exp) },
      ]);
      if (!writeRes.success) {
        exp.status = prevStatus;
        saveDb(db);
        return NextResponse.json(
          { success: false, error: writeRes.error || 'Gagal membatalkan pengeluaran di Google Sheet.' },
          { status: 502 }
        );
      }
      addLog('Batalkan Pengeluaran', `Pengeluaran ${exp.id} dibatalkan / void`, 'Admin');
      return NextResponse.json({ success: true, message: 'Transaksi berhasil dibatalkan.' });
    }

    if (action === 'restore') {
      const prevStatus = exp.status;
      exp.status = 'Sah';
      saveDb(db);
      const writeRes = await executeSheetWritesWithRetry([
        { label: 'DataPengeluaran', critical: true, run: () => updateExpenseInSheet(exp) },
      ]);
      if (!writeRes.success) {
        exp.status = prevStatus;
        saveDb(db);
        return NextResponse.json(
          { success: false, error: writeRes.error || 'Gagal memulihkan pengeluaran di Google Sheet.' },
          { status: 502 }
        );
      }
      addLog('Pulihkan Pengeluaran', `Pengeluaran ${exp.id} dipulihkan statusnya menjadi Sah`, 'Admin');
      return NextResponse.json({ success: true, message: 'Transaksi berhasil dipulihkan.' });
    }

    return NextResponse.json({ success: false, error: 'Aksi tidak valid.' }, { status: 400 });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  if (!isAdminAuthenticated(req)) return unauthorizedAdminResponse();
  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ success: false, error: 'ID pengeluaran wajib diisi.' }, { status: 400 });
    }

    const db = getDb();
    let idx = db.expenses.findIndex((e) => e.id === id);

    if (idx === -1) {
      try {
        const sheetRes = await fetchExpensesFromSheet();
        if (sheetRes.success && sheetRes.expenses.length > 0) {
          db.expenses = sheetRes.expenses;
          idx = db.expenses.findIndex((e) => e.id === id);
        }
      } catch {}
    }

    if (idx === -1) {
      return NextResponse.json({ success: false, error: 'Transaksi pengeluaran tidak ditemukan.' }, { status: 404 });
    }

    const exp = db.expenses[idx];
    if (!db.deletedExpenseIds) db.deletedExpenseIds = [];
    if (!db.deletedExpenseIds.includes(exp.id)) db.deletedExpenseIds.push(exp.id);
    db.expenses.splice(idx, 1);
    saveDb(db);

    const writeRes = await executeSheetWritesWithRetry([
      { label: 'DataPengeluaran', critical: true, run: () => deleteExpenseFromSheet(exp.id || id) },
    ]);
    if (!writeRes.success) {
      db.expenses.splice(idx, 0, exp);
      db.deletedExpenseIds = (db.deletedExpenseIds || []).filter((eid) => eid !== exp.id);
      saveDb(db);
      return NextResponse.json(
        { success: false, error: writeRes.error || 'Gagal menghapus pengeluaran di Google Sheet DataPengeluaran.' },
        { status: 502 }
      );
    }

    addLog(
      'Hapus Pengeluaran',
      `Menghapus transaksi pengeluaran ${exp.id} (${exp.kategori} - ${exp.keterangan}) sebesar Rp ${exp.nominal.toLocaleString('id-ID')}`,
      'Admin'
    );

    return NextResponse.json({ success: true, message: 'Transaksi pengeluaran berhasil dihapus.' });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
