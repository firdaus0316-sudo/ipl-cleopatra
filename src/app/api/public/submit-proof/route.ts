import { NextRequest, NextResponse } from 'next/server';
import { getDb, saveDb, addLog } from '@/lib/db';
import { ProofSubmission } from '@/types';
import { uploadToGoogleDrive } from '@/lib/driveUpload';
import { isIuranBulananCategory, isDansosProofCategory, normalizeBlokCode } from '@/lib/format';
import {
  normalizePeriodCode,
  appendProofToSheet,
  fetchProofsFromSheet,
  fetchIncomesFromSheet,
  fetchResidentsFromSheet,
} from '@/lib/googleSheet';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const maxDuration = 30;

// Rate-limiter in-memory per IP: maks 6 pengiriman bukti dalam 10 menit
const SUBMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_SUBMITS_PER_WINDOW = 6;
const MAX_DATA_URL_LENGTH = 6_500_000; // ~4.8 MB file asli
const MAX_NOMINAL_RUPIAH = 50_000_000;
const submitRateMap = new Map<string, { count: number; resetAt: number }>();

function getClientIp(req: NextRequest): string {
  const fwd = req.headers.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0].trim();
  return req.headers.get('x-real-ip') || 'unknown';
}

function isValidBuktiUrlInput(raw: unknown): { ok: boolean; status?: number; error?: string; value?: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, status: 400, error: 'Foto atau link bukti transfer wajib dilampirkan.' };
  }
  const val = raw.trim();
  if (val.startsWith('data:')) {
    if (!/^data:(image\/(jpeg|jpg|png|webp)|application\/pdf);base64,/i.test(val)) {
      return {
        ok: false,
        status: 400,
        error: 'Format file bukti tidak didukung. Hanya gambar (JPG, PNG, WEBP) atau PDF yang diperbolehkan.',
      };
    }
    if (val.length > MAX_DATA_URL_LENGTH) {
      return {
        ok: false,
        status: 413,
        error: 'Ukuran file bukti terlalu besar. Mohon kompres atau pilih file maksimal 4,5 MB.',
      };
    }
    return { ok: true, value: val };
  }

  if (
    val.length <= 1000 &&
    (val.startsWith('https://drive.google.com/') || val.startsWith('https://lh3.googleusercontent.com/'))
  ) {
    return { ok: true, value: val };
  }

  return { ok: false, status: 400, error: 'URL lampiran bukti transfer tidak valid.' };
}

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIp(req);
    const now = Date.now();
    submitRateMap.forEach((rec, key) => {
      if (now >= rec.resetAt) submitRateMap.delete(key);
    });

    const rateRecord = submitRateMap.get(ip);
    if (rateRecord && now < rateRecord.resetAt && rateRecord.count >= MAX_SUBMITS_PER_WINDOW) {
      const waitMin = Math.max(1, Math.ceil((rateRecord.resetAt - now) / 60000));
      return NextResponse.json(
        {
          success: false,
          error: `Terlalu banyak pengiriman bukti dalam waktu singkat. Silakan coba lagi dalam ${waitMin} menit.`,
        },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ success: false, error: 'Format data pengiriman tidak valid.' }, { status: 400 });
    }

    // Catat percobaan request yang masuk sebelum menyentuh Google Drive/Sheets (anti-flood)
    if (!rateRecord || now >= rateRecord.resetAt) {
      submitRateMap.set(ip, { count: 1, resetAt: now + SUBMIT_WINDOW_MS });
    } else {
      rateRecord.count += 1;
      submitRateMap.set(ip, rateRecord);
    }

    const { residentId, residentName, blok, hp, kategori, bulan, nominal, buktiUrl, catatanWarga } = body;
    const nominalNum = Number(nominal);

    if (!residentName || !blok || !Number.isFinite(nominalNum) || nominalNum <= 0) {
      return NextResponse.json(
        { success: false, error: 'Nama, blok rumah, nominal, dan foto bukti transfer wajib diisi.' },
        { status: 400 }
      );
    }

    if (nominalNum > MAX_NOMINAL_RUPIAH) {
      return NextResponse.json(
        { success: false, error: 'Nominal transfer melebihi batas maksimum Rp 50.000.000 per bukti.' },
        { status: 400 }
      );
    }

    const fileCheck = isValidBuktiUrlInput(buktiUrl);
    if (!fileCheck.ok || !fileCheck.value) {
      return NextResponse.json(
        { success: false, error: fileCheck.error || 'File bukti tidak valid.' },
        { status: fileCheck.status || 400 }
      );
    }

    const validBuktiUrl = fileCheck.value;
    const safeCatatan = String(catatanWarga || '').trim().slice(0, 300);

    const db = getDb();

    // Normalisasi periode ke array YYYY-MM terlebih dahulu
    let parsedMonths: string[] = [];
    if (Array.isArray(bulan)) {
      bulan.forEach((b: string) => {
        const parts = String(b).split(/[,;\n]+/);
        parts.forEach((p) => {
          const norm = normalizePeriodCode(p);
          if (norm && !parsedMonths.includes(norm)) parsedMonths.push(norm);
        });
      });
    } else if (typeof bulan === 'string' && bulan.trim()) {
      bulan.split(/[,;\n]+/).forEach((p) => {
        const norm = normalizePeriodCode(p);
        if (norm && !parsedMonths.includes(norm)) parsedMonths.push(norm);
      });
    }

    if (parsedMonths.length === 0) {
      parsedMonths = [db.settings.periodeAktif ? normalizePeriodCode(db.settings.periodeAktif) : new Date().toISOString().slice(0, 7)];
    }

    const isRegularIuran = isIuranBulananCategory(kategori || 'Iuran Bulanan');
    if (!isRegularIuran && parsedMonths.length > 1) {
      parsedMonths = [parsedMonths[0]];
    }

    // Validasi terhadap MasterWarga aktif & (khusus Iuran Bulanan) cek anti-dobel di Google Sheets
    const normInputBlok = normalizeBlokCode(String(blok));
    const [resSheet, proofRes, incRes] = await Promise.all([
      fetchResidentsFromSheet().catch(() => ({ success: false, residents: [] as any[] })),
      isRegularIuran
        ? fetchProofsFromSheet().catch(() => ({ success: false, proofs: [] as any[] }))
        : Promise.resolve({ success: false, proofs: [] as any[] }),
      isRegularIuran
        ? fetchIncomesFromSheet().catch(() => ({ success: false, incomes: [] as any[] }))
        : Promise.resolve({ success: false, incomes: [] as any[] }),
    ]);

    const allResidents = resSheet.success && resSheet.residents.length > 0 ? resSheet.residents : db.residents || [];
    const activeResidents = allResidents.filter((r) => r && r.status === 'Aktif');
    const matchedResident = activeResidents.find(
      (r) =>
        (residentId && r.id === String(residentId).trim()) ||
        (normInputBlok && normalizeBlokCode(r.blok) === normInputBlok)
    );

    if (activeResidents.length > 0 && !matchedResident) {
      return NextResponse.json(
        {
          success: false,
          error: 'Nama/Blok rumah tidak terdaftar sebagai warga aktif di Master Warga RT.',
        },
        { status: 400 }
      );
    }

    const resolvedResidentId = matchedResident?.id || String(residentId || `TEMP-${Date.now()}`);
    const resolvedResidentName = matchedResident?.nama || String(residentName).trim();
    const resolvedBlok = matchedResident?.blok || String(blok).trim().toUpperCase();
    const resolvedHp = matchedResident?.hp || (typeof hp === 'string' ? hp.trim().slice(0, 30) : '');
    const resolvedNormBlok = normalizeBlokCode(resolvedBlok);

    // Proteksi Anti-Dobel khusus Iuran Bulanan
    if (isRegularIuran) {
      try {
        const liveProofs = proofRes.success && proofRes.proofs.length > 0 ? proofRes.proofs : db.proofs || [];
        const duplicatePending = liveProofs.find((p) => {
          if (!p || p.status !== 'Menunggu Verifikasi') return false;
          if (!isIuranBulananCategory(p.kategori)) return false;
          if (normalizeBlokCode(p.blok) !== resolvedNormBlok) return false;
          const pMonths = (p.bulan || []).map((m: string) => normalizePeriodCode(m));
          return parsedMonths.some((m) => pMonths.includes(m));
        });

        if (duplicatePending) {
          return NextResponse.json(
            {
              success: false,
              error: `Bukti untuk Blok ${resolvedBlok} periode (${parsedMonths.join(', ')}) sudah masuk (${duplicatePending.id}) dan sedang Menunggu Verifikasi Bendahara. Tidak perlu mengirim ulang.`,
            },
            { status: 409 }
          );
        }

        const liveIncomes = incRes.success && incRes.incomes.length > 0 ? incRes.incomes : db.incomes || [];
        const paidMonthsSet = new Set<string>();
        liveIncomes.forEach((inc) => {
          if (!inc || inc.status !== 'Sah') return;
          if (!isIuranBulananCategory(inc.kategori)) return;
          const match = (inc.sumber || '').match(/\(([^)]+)\)/);
          const iBlokNorm = normalizeBlokCode(match?.[1] || inc.residentId || '');
          if (iBlokNorm && iBlokNorm === resolvedNormBlok) {
            (inc.bulan || []).forEach((m: string) => paidMonthsSet.add(normalizePeriodCode(m)));
          }
        });

        const alreadyPaid = parsedMonths.filter((m) => paidMonthsSet.has(m));
        if (alreadyPaid.length > 0) {
          return NextResponse.json(
            {
              success: false,
              error: `Iuran Blok ${resolvedBlok} periode ${alreadyPaid.join(', ')} sudah tercatat LUNAS di sistem kas RT. Hapus bulan yang sudah lunas sebelum mengirim ulang.`,
            },
            { status: 409 }
          );
        }
      } catch (dupErr) {
        console.warn('Duplicate check notice:', dupErr);
      }
    }

    const datePrefix = new Date().toISOString().slice(2, 7).replace('-', ''); // e.g. "2611"
    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const proofId = `BKT-${datePrefix}-${randomSuffix}`;

    let finalBuktiUrl = validBuktiUrl;
    let driveUrl: string | undefined = undefined;

    // Otomatis simpan ke Google Drive folder BuktiFoto (1vtrUVcUZ_gnrF638A9B9DzmiTwPzp8CB)
    // Wajib berhasil sebelum menulis ke Google Sheet agar tidak pernah menyimpan string Base64 mentah ke sel Sheet.
    if (validBuktiUrl.startsWith('data:')) {
      const cleanName = resolvedResidentName.trim().replace(/[^a-zA-Z0-9]/g, '_');
      const cleanBlok = resolvedBlok.trim().replace(/[^a-zA-Z0-9]/g, '_');
      const mimePrefix = validBuktiUrl.slice(0, 60).toLowerCase();
      const fileExt = mimePrefix.includes('application/pdf')
        ? 'pdf'
        : mimePrefix.includes('image/png')
        ? 'png'
        : mimePrefix.includes('image/webp')
        ? 'webp'
        : 'jpg';
      const filename = `Bukti_${proofId}_${cleanName}_${cleanBlok}.${fileExt}`;

      const webhookUrl =
        db.settings.googleDriveWebhookUrl && db.settings.googleDriveWebhookUrl.includes('script.google.com')
          ? db.settings.googleDriveWebhookUrl
          : undefined;
      let driveRes = await uploadToGoogleDrive(validBuktiUrl, filename, webhookUrl);
      if (!driveRes.success || !driveRes.fileUrl) {
        await new Promise((r) => setTimeout(r, 450));
        driveRes = await uploadToGoogleDrive(validBuktiUrl, filename, webhookUrl);
      }
      if (!driveRes.success || !driveRes.fileUrl) {
        return NextResponse.json(
          {
            success: false,
            error:
              'Gagal mengunggah bukti ke Google Drive. Mohon periksa koneksi dan klik "Kirim Bukti Pembayaran" sekali lagi.',
          },
          { status: 503 }
        );
      }
      driveUrl = driveRes.fileUrl;
      finalBuktiUrl = driveRes.fileUrl;
    }

    const newProof: ProofSubmission = {
      id: proofId,
      residentId: resolvedResidentId,
      residentName: resolvedResidentName,
      blok: resolvedBlok,
      hp: resolvedHp,
      kategori: String(kategori || 'Iuran Bulanan').trim(),
      bulan: parsedMonths,
      nominal: nominalNum,
      buktiUrl: finalBuktiUrl,
      driveUrl: driveUrl || 'https://drive.google.com/drive/folders/1vtrUVcUZ_gnrF638A9B9DzmiTwPzp8CB',
      catatanWarga: safeCatatan,
      status: 'Menunggu Verifikasi',
      createdAt: new Date().toISOString(),
    };

    db.proofs.unshift(newProof);
    saveDb(db);

    // Otomatis sinkronkan pengajuan bukti baru ke Google Sheet BuktiTransfer (dengan 1x auto-retry)
    let sheetSyncOk = false;
    let sheetSyncError = '';
    try {
      const sheetRes = await appendProofToSheet(newProof);
      sheetSyncOk = sheetRes.success;
      if (!sheetRes.success) {
        sheetSyncError = sheetRes.error || '';
        const retryRes = await appendProofToSheet(newProof);
        sheetSyncOk = retryRes.success;
        if (!retryRes.success) {
          sheetSyncError = retryRes.error || sheetSyncError;
        }
      }
    } catch (e: any) {
      sheetSyncError = e.message || 'Gagal sinkronisasi sheet';
      console.error('Auto-sync proof to BuktiTransfer sheet error:', e);
    }

    if (!sheetSyncOk) {
      console.error('BuktiTransfer sheet append failed after retry:', sheetSyncError);
      return NextResponse.json(
        {
          success: false,
          error: 'Koneksi ke Google Sheets sedang sibuk. Mohon klik "Kirim Bukti Pembayaran" sekali lagi.',
        },
        { status: 503 }
      );
    }

    const isDansosDonation = isDansosProofCategory(newProof.kategori);
    addLog(
      isDansosDonation ? 'Pengajuan Sumbangan Dana Dansos' : 'Pengajuan Bukti Transfer',
      isDansosDonation
        ? `Warga ${newProof.residentName} (${newProof.blok}) mengupload bukti sumbangan Dansos ${proofId} sebesar Rp ${newProof.nominal.toLocaleString('id-ID')} (tujuan: Kas Kecil Dansos)`
        : `Warga ${newProof.residentName} (${newProof.blok}) mengupload bukti transfer ${proofId} sebesar Rp ${newProof.nominal.toLocaleString('id-ID')}`,
      'Warga'
    );

    return NextResponse.json({
      success: true,
      data: newProof,
      sheetSynced: true,
      message: isDansosDonation
        ? 'Bukti Sumbangan Dana Dansos berhasil dikirim! Setelah diverifikasi Bendahara RT, dana otomatis masuk ke Pos Kas Kecil Dansos.'
        : 'Bukti pembayaran berhasil dikirim! Menunggu verifikasi dari bendahara/admin.',
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
