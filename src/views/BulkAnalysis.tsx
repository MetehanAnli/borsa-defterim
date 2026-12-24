import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Card } from '../components/Card';
import { useData } from '../context/DataContext';
import { Lock, Play, Square, Trash2, RefreshCw, ChevronDown, ChevronUp, SkipForward, ExternalLink, Check, Image as ImageIcon } from 'lucide-react';
import { generateFinancialAnalysis } from '../utils/geminiAnalysis';
import { publishBilanco, existingBilancoEntries, extractMeta, loadXShareRecords, markXShared, wasSharedOnX, saveXPostLink, unmarkXShared, type XShareRecord } from '../utils/bilancoPublish';
import { X_INTENT_MAX_ENCODED } from '../utils/xShare';

// Matriks Bilanço (@MatriksBilanco) gönderilerinden toplu analiz + yarı otomatik X paylaşımı.
// Liste satırları: HISSE|gönderiId|görselId  (Claude, X aramasından toplayıp verir)

const API_KEY_STORAGE = 'bd-gemini-key';
const QUEUE_STORAGE = 'bd-bulk-queue';
const SETTINGS_STORAGE = 'bd-bulk-settings';
const MATRIKS_ACCOUNT = 'MatriksBilanco';

type Status = 'pending' | 'analyzing' | 'published' | 'ready' | 'shared' | 'skipped' | 'error';

interface QueueItem {
  statusId: string;
  ticker: string;
  imageId: string;
  status: Status;
  text?: string;
  note?: string;
  quoted?: string; // paylaşımda alıntılanan önceki gönderi linki
  linkSaved?: string; // bu paylaşımın kaydedilen kendi X linki
}

const STATUS_LABEL: Record<Status, string> = {
  pending: 'Bekliyor',
  analyzing: 'Analiz ediliyor…',
  published: 'Paylaşıma hazır',
  ready: 'Paylaşıma hazır',
  shared: 'Paylaşıldı',
  skipped: 'Atlandı',
  error: 'Hata',
};

const STATUS_COLOR: Record<Status, string> = {
  pending: 'bg-gray-500/15 text-[var(--text-muted)]',
  analyzing: 'bg-[#8b5cf6]/15 text-[#8b5cf6]',
  published: 'bg-[#10b981]/15 text-[#10b981]',
  ready: 'bg-[#10b981]/15 text-[#10b981]',
  shared: 'bg-blue-500/15 text-blue-500',
  skipped: 'bg-amber-500/15 text-amber-500',
  error: 'bg-red-500/15 text-red-500',
};

const imageUrl = (id: string, size = 'large') => `https://pbs.twimg.com/media/${id}?format=jpg&name=${size}`;
const matriksPostUrl = (statusId: string) => `https://x.com/${MATRIKS_ACCOUNT}/status/${statusId}`;
// X gönderi kimliğinden (snowflake) paylaşım zamanını çıkarır
const postTime = (statusId: string) => Number(BigInt(statusId) >> 22n) + 1288834974657;

const loadJSON = <T,>(key: string, fallback: T): T => {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
};

async function fetchImageAsDataUrl(id: string): Promise<string> {
  const res = await fetch(imageUrl(id));
  if (!res.ok) throw new Error(`Görsel indirilemedi (${res.status})`);
  const blob = await res.blob();
  return await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(new Error('Görsel okunamadı'));
    r.readAsDataURL(blob);
  });
}

export function parseQueueLines(raw: string): QueueItem[] {
  const byTicker = new Map<string, QueueItem>();
  for (const line of raw.split(/\r?\n/)) {
    const m = line.trim().match(/^#?([A-Z0-9ÇĞİÖŞÜ]{2,6})\|(\d{10,25})\|([A-Za-z0-9_-]+)/);
    if (!m) continue;
    const item: QueueItem = { ticker: m[1], statusId: m[2], imageId: m[3], status: 'pending' };
    const prev = byTicker.get(item.ticker);
    // Aynı hisse için birden fazla gönderi varsa en yenisini al
    if (!prev || BigInt(item.statusId) > BigInt(prev.statusId)) byTicker.set(item.ticker, item);
  }
  return [...byTicker.values()];
}

export const BulkAnalysis: React.FC = () => {
  const { user } = useData();
  const [apiKey] = useState(() => { try { return localStorage.getItem(API_KEY_STORAGE) || ''; } catch { return ''; } });
  const [queue, setQueue] = useState<QueueItem[]>(() => loadJSON<QueueItem[]>(QUEUE_STORAGE, []));
  const [settings, setSettings] = useState(() =>
    loadJSON(SETTINGS_STORAGE, { period: '2026/9', delaySec: 6, autoPublish: true })
  );
  const [importText, setImportText] = useState('');
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [runMsg, setRunMsg] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'todo' | 'share' | 'shared' | 'skipped'>('all');
  const [open, setOpen] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [imgCopied, setImgCopied] = useState<{ id: string; ok: boolean } | null>(null);
  const [linkInputs, setLinkInputs] = useState<Record<string, string>>({});
  const [linkError, setLinkError] = useState<{ id: string; msg: string } | null>(null);
  const stopRef = useRef(false);
  const queueRef = useRef(queue);
  const xRecordsRef = useRef<Record<string, XShareRecord> | null>(null);

  const getXRecords = async () => {
    if (!xRecordsRef.current) {
      try { xRecordsRef.current = await loadXShareRecords(); }
      catch (e) { console.error('X paylaşım kayıtları okunamadı', e); return {}; }
    }
    return xRecordsRef.current;
  };

  // Açılışta: X'te bu dönemi zaten paylaşılmış hisseleri "Paylaşıldı" olarak işaretle (başka cihazdan paylaşılanlar dahil)
  useEffect(() => {
    if (!user) return;
    (async () => {
      try {
        const recs = await getXRecords();
        setQueue((q) => q.map((it) =>
          (it.status === 'published' || it.status === 'ready' || it.status === 'pending') &&
          wasSharedOnX(recs[it.ticker], settings.period, postTime(it.statusId))
            ? { ...it, status: 'shared', note: "Bu dönem X'te zaten paylaşılmış" }
            : it));
      } catch (e) { console.error('X paylaşım kayıtları okunamadı', e); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  useEffect(() => {
    queueRef.current = queue;
    try { localStorage.setItem(QUEUE_STORAGE, JSON.stringify(queue)); } catch {}
  }, [queue]);
  useEffect(() => {
    try { localStorage.setItem(SETTINGS_STORAGE, JSON.stringify(settings)); } catch {}
  }, [settings]);

  const patch = (statusId: string, p: Partial<QueueItem>) =>
    setQueue((q) => q.map((it) => (it.statusId === statusId ? { ...it, ...p } : it)));

  const counts = useMemo(() => {
    const c = { pending: 0, done: 0, share: 0, shared: 0, skipped: 0, error: 0 };
    for (const it of queue) {
      if (it.status === 'pending' || it.status === 'analyzing') c.pending++;
      else if (it.status === 'published' || it.status === 'ready') c.share++;
      else if (it.status === 'shared') c.shared++;
      else if (it.status === 'skipped') c.skipped++;
      else if (it.status === 'error') c.error++;
    }
    return c;
  }, [queue]);

  const visible = queue.filter((it) => {
    if (filter === 'todo') return it.status === 'pending' || it.status === 'analyzing' || it.status === 'error';
    if (filter === 'share') return it.status === 'published' || it.status === 'ready';
    if (filter === 'shared') return it.status === 'shared';
    if (filter === 'skipped') return it.status === 'skipped';
    return true;
  });

  const doImport = () => {
    const items = parseQueueLines(importText);
    if (!items.length) { setImportMsg('Geçerli satır bulunamadı. Biçim: HISSE|gönderiId|görselId'); return; }
    let added = 0;
    setQueue((q) => {
      const known = new Set(q.map((x) => x.statusId));
      const knownTickers = new Set(q.map((x) => x.ticker));
      const fresh = items.filter((x) => !known.has(x.statusId) && !knownTickers.has(x.ticker));
      added = fresh.length;
      return [...q, ...fresh];
    });
    setTimeout(() => setImportMsg(`${items.length} satır okundu, ${added} yeni hisse kuyruğa eklendi.`), 0);
    setImportText('');
  };

  const processOne = async (it: QueueItem): Promise<'ok' | { stop: string }> => {
    patch(it.statusId, { status: 'analyzing', note: undefined });
    try {
      // Bu dönem X'te zaten paylaşıldıysa tekrar üretme/paylaşma
      const recs = await getXRecords();
      if (wasSharedOnX(recs[it.ticker], settings.period, postTime(it.statusId))) {
        patch(it.statusId, { status: 'shared', note: "Bu dönem X'te zaten paylaşılmış" });
        return 'ok';
      }
      // Bilançolar'da bu dönemin analizi zaten varsa yeniden üretme: onu paylaşıma hazırla
      const existing = await existingBilancoEntries(it.ticker);
      const already = existing
        .filter((e) => settings.period && e.title.includes(settings.period))
        .sort((a, b) => b.timestamp - a.timestamp)[0];
      if (already) {
        patch(it.statusId, { status: 'published', text: already.content, note: `Bilançolar'daki mevcut analiz kullanıldı (${already.title})` });
        return 'ok';
      }

      const dataUrl = await fetchImageAsDataUrl(it.imageId);
      const comma = dataUrl.indexOf(',');
      const mime = dataUrl.slice(5, dataUrl.indexOf(';')) || 'image/jpeg';
      // Gemini yoğunluk (503) hatalarında artan beklemeyle 4 kez yeniden dene
      let text = '';
      for (let attempt = 0; ; attempt++) {
        try {
          text = await generateFinancialAnalysis({ apiKey, base64: dataUrl.slice(comma + 1), mimeType: mime });
          break;
        } catch (e: any) {
          const m = String(e?.message || e);
          if (attempt >= 4 || !/\b503\b|UNAVAILABLE|overloaded|high demand/i.test(m) || stopRef.current) throw e;
          patch(it.statusId, { note: `Gemini yoğun, ${15 * 2 ** attempt} sn sonra tekrar denenecek…` });
          await new Promise((res) => setTimeout(res, 15000 * 2 ** attempt));
        }
      }
      const meta = extractMeta(text);

      if (settings.period && !meta.title.includes(settings.period)) {
        patch(it.statusId, { status: 'skipped', text, note: `Dönem farklı: ${meta.title || 'okunamadı'}` });
        return 'ok';
      }
      if (settings.autoPublish) {
        await publishBilanco({ ticker: meta.ticker || it.ticker, title: meta.title, content: text, imageDataUrl: dataUrl, imageMime: mime });
        patch(it.statusId, { status: 'published', text, note: "Bilançolar'da yayınlandı" });
      } else {
        patch(it.statusId, { status: 'ready', text });
      }
      return 'ok';
    } catch (e: any) {
      const msg = String(e?.message || e);
      // Kota/kredi hataları tüm turu durdurur; hisse kuyrukta kalır.
      if (/prepayment|credits are depleted|\b402\b/i.test(msg)) {
        patch(it.statusId, { status: 'pending', note: 'Gemini kredisi bitti' });
        return { stop: "Gemini hesabının ön ödemeli kredisi bitmiş (402). aistudio.google.com/billing'den kredi yükle ya da başka bir anahtar kaydet." };
      }
      if (/\b429\b|quota|RESOURCE_EXHAUSTED|rate limit/i.test(msg)) {
        patch(it.statusId, { status: 'pending', note: 'Kota doldu, sonra tekrar denenecek' });
        return { stop: 'Gemini kotası doldu. Bir süre sonra tekrar Başlat\'a bas.' };
      }
      if (/API key|API_KEY|\b40[13]\b|permission/i.test(msg)) {
        patch(it.statusId, { status: 'pending', note: 'API anahtarı geçersiz' });
        return { stop: 'Gemini API anahtarı geçersiz veya yetkisiz. AI Analiz sayfasından kontrol et.' };
      }
      patch(it.statusId, { status: 'error', note: msg.slice(0, 200) });
      return 'ok';
    }
  };

  const run = async () => {
    if (!apiKey) { setRunMsg("Gemini API anahtarı yok. Önce AI Analiz sayfasında anahtarını kaydet."); return; }
    stopRef.current = false;
    setRunning(true);
    setRunMsg(null);
    let done = 0;
    try {
      while (!stopRef.current) {
        const next = queueRef.current.find((x) => x.status === 'pending');
        if (!next) { setRunMsg(`Bitti. Bu turda ${done} hisse işlendi.`); break; }
        const r = await processOne(next);
        if (r !== 'ok') { setRunMsg(`${r.stop} (Bu turda ${done} hisse işlendi.)`); break; }
        done++;
        await new Promise((res) => setTimeout(res, Math.max(1, settings.delaySec) * 1000));
      }
      if (stopRef.current) setRunMsg(`Durduruldu. ${done} hisse işlendi.`);
    } finally {
      setRunning(false);
    }
  };

  // Matriks görselini PNG olarak panoya kopyalar (tarayıcı panosu JPEG kabul etmediği için canvas ile çevrilir).
  const copyImage = async (it: QueueItem) => {
    let ok = false;
    try {
      const pngPromise = (async () => {
        const res = await fetch(imageUrl(it.imageId));
        const bmp = await createImageBitmap(await res.blob());
        const canvas = document.createElement('canvas');
        canvas.width = bmp.width; canvas.height = bmp.height;
        canvas.getContext('2d')!.drawImage(bmp, 0, 0);
        return await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG oluşturulamadı'))), 'image/png'));
      })();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
      ok = true;
    } catch (e) {
      console.error('Görsel kopyalanamadı', e);
    }
    setImgCopied({ id: it.statusId, ok });
    setTimeout(() => setImgCopied((c) => (c?.id === it.statusId ? null : c)), 10000);
  };

  // "Paylaşıldı": yerelde işaretle ve Firestore'a yaz ki bu dönem bir daha önerilmesin
  const markShared = async (it: QueueItem) => {
    patch(it.statusId, { status: 'shared', note: undefined });
    try {
      await markXShared(it.ticker, settings.period);
      if (xRecordsRef.current) xRecordsRef.current[it.ticker] = { ...xRecordsRef.current[it.ticker], sharedPeriod: settings.period, sharedAt: Date.now() };
    } catch (e: any) {
      patch(it.statusId, { note: 'Paylaşım kaydı sunucuya yazılamadı: ' + (e?.message || e) });
    }
  };

  // Önemli: panoya kopyalama ve X'i açma, tıklamanın hemen ardından (araya await girmeden) yapılmalı;
  // aksi halde tarayıcı bunu kullanıcı işlemi saymaz, kopyalamayı ve yeni sekmeyi engeller.
  // Önceki gönderi linkleri bu yüzden açılışta önceden yüklenir (xRecordsRef).
  const share = (it: QueueItem) => {
    if (!it.text) return;
    // Hissenin önceki dönem kendi gönderisi kayıtlıysa linki sona eklenir: X onu alıntı olarak gösterir.
    // (Bu dönemin paylaşımından sonra kaydedilen link alıntılanmaz; o zaten bu dönemin gönderisidir.)
    const rec = xRecordsRef.current?.[it.ticker];
    const prevUrl = rec?.url && !(it.linkSaved && rec.url === it.linkSaved) ? rec.url : '';
    const shareText = prevUrl ? `${it.text}\n\n${prevUrl}` : it.text;
    const encoded = encodeURIComponent(shareText);

    const copy = navigator.clipboard?.writeText(shareText);
    if (encoded.length <= X_INTENT_MAX_ENCODED) {
      window.open('https://x.com/intent/post?text=' + encoded, '_blank', 'noopener,noreferrer');
    } else {
      window.open('https://x.com/compose/post', '_blank', 'noopener,noreferrer');
    }

    patch(it.statusId, { quoted: prevUrl || undefined });
    setCopiedId(it.statusId);
    setTimeout(() => setCopiedId((c) => (c === it.statusId ? null : c)), 15000);
    if (copy) copy.catch(() => setOpen(it.statusId)); // kopyalanamazsa metni açıp elle seçilebilir hale getir
    void markShared(it);
  };

  // Yanlışlıkla "Paylaşıldı" olanı geri al: metni varsa paylaşıma hazır, yoksa kuyruğa döner
  const unmarkShared = async (it: QueueItem) => {
    try {
      await unmarkXShared(it.ticker);
      if (xRecordsRef.current?.[it.ticker]) xRecordsRef.current[it.ticker] = { ...xRecordsRef.current[it.ticker], sharedPeriod: '', sharedAt: 0 };
      patch(it.statusId, { status: it.text ? 'published' : 'pending', note: 'Paylaşıldı işareti geri alındı' });
    } catch (e: any) {
      patch(it.statusId, { note: 'Geri alınamadı: ' + (e?.message || e) });
    }
  };

  const saveLink = async (it: QueueItem) => {
    const url = (linkInputs[it.statusId] || '').trim();
    if (!/^https?:\/\/(x|twitter)\.com\/[^/]+\/status\/\d+/i.test(url)) {
      setLinkError({ id: it.statusId, msg: 'Geçerli bir X gönderi linki gir (https://x.com/kullanici/status/...).' });
      return;
    }
    try {
      await saveXPostLink(it.ticker, url);
      if (xRecordsRef.current) xRecordsRef.current[it.ticker] = { ...xRecordsRef.current[it.ticker], url, updatedAt: Date.now() };
      patch(it.statusId, { linkSaved: url });
      setLinkError(null);
    } catch (e: any) {
      setLinkError({ id: it.statusId, msg: 'Link kaydedilemedi: ' + (e?.message || e) });
    }
  };

  if (!user) {
    return (
      <Card className="flex flex-col items-center justify-center gap-3 py-16 text-center">
        <Lock className="text-[var(--text-muted)]" size={40} />
        <h2 className="text-xl font-bold">Bu bölüm yöneticiye özeldir</h2>
      </Card>
    );
  }

  const btn = 'flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-lg disabled:opacity-50';

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-extrabold">Toplu Bilanço Analizi</h1>
        <p className="text-sm text-[var(--text-muted)] mt-1">
          @{MATRIKS_ACCOUNT} gönderilerindeki görsellerden analiz üretir, Bilançolar'a kaydeder ve X paylaşımını hazırlar.
          Paylaşımda hissenin önceki dönem gönderin alıntılanır; Matriks görselini “Görseli kopyala” ile eklersin.
          Paylaştıktan sonra gönderinin linkini kaydet ki bir sonraki dönem o alıntılansın. ⚠️ Her metni paylaşmadan önce oku.
        </p>
      </div>

      <Card className="flex flex-col gap-3">
        <div className="font-bold">1. Listeyi ekle</div>
        <textarea
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          placeholder={'KUVVA|2125...|HWsW92YXcAA3rMk\nAYEN|2124...|HWc7GLtWMAAy1r6'}
          className="w-full h-28 p-3 rounded-lg bg-[var(--bg-main)] border border-[var(--border-color)] font-mono text-xs"
        />
        <div className="flex items-center gap-3 flex-wrap">
          <button onClick={doImport} className={`${btn} bg-[#8b5cf6] text-white`}>Kuyruğa ekle</button>
          {importMsg && <span className="text-xs text-[var(--text-muted)]">{importMsg}</span>}
          {queue.length > 0 && (
            <button
              onClick={() => { if (!running && window.confirm('Kuyruk tamamen silinsin mi? Bilançolar\'daki kayıtlar silinmez.')) setQueue([]); }}
              className={`${btn} ml-auto text-red-500 hover:bg-red-500/10`}
            >
              <Trash2 size={14} /> Kuyruğu temizle
            </button>
          )}
        </div>
      </Card>

      <Card className="flex flex-col gap-3">
        <div className="font-bold">2. Analizleri üret</div>
        <div className="flex items-center gap-4 flex-wrap text-sm">
          <label className="flex items-center gap-2">Dönem
            <input value={settings.period} onChange={(e) => setSettings({ ...settings, period: e.target.value.trim() })}
              className="w-24 px-2 py-1 rounded bg-[var(--bg-main)] border border-[var(--border-color)]" />
          </label>
          <label className="flex items-center gap-2">Bekleme (sn)
            <input type="number" min={1} value={settings.delaySec} onChange={(e) => setSettings({ ...settings, delaySec: Number(e.target.value) || 6 })}
              className="w-16 px-2 py-1 rounded bg-[var(--bg-main)] border border-[var(--border-color)]" />
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={settings.autoPublish} onChange={(e) => setSettings({ ...settings, autoPublish: e.target.checked })} />
            Bilançolar'da otomatik yayınla
          </label>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          {!running ? (
            <button onClick={run} disabled={!counts.pending} className={`${btn} bg-[#10b981] text-white`}><Play size={14} /> Başlat</button>
          ) : (
            <button onClick={() => { stopRef.current = true; }} className={`${btn} bg-red-500 text-white`}><Square size={14} /> Durdur</button>
          )}
          <span className="text-xs text-[var(--text-muted)]">
            {counts.pending} bekliyor · {counts.share} paylaşıma hazır · {counts.shared} paylaşıldı · {counts.skipped} atlandı · {counts.error} hata
          </span>
        </div>
        {runMsg && <p className="text-sm font-medium">{runMsg}</p>}
        {!apiKey && <p className="text-sm text-red-500">Gemini API anahtarı bulunamadı; AI Analiz sayfasından kaydet.</p>}
      </Card>

      <Card className="flex flex-col gap-3">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="font-bold mr-2">3. Gözden geçir ve paylaş</div>
          {([['all', 'Tümü'], ['share', 'Paylaşılacak'], ['todo', 'Bekleyen/Hata'], ['shared', 'Paylaşılan'], ['skipped', 'Atlanan']] as const).map(([k, l]) => (
            <button key={k} onClick={() => setFilter(k)}
              className={`text-xs px-2.5 py-1 rounded-full border ${filter === k ? 'bg-[#8b5cf6] text-white border-transparent' : 'border-[var(--border-color)]'}`}>{l}</button>
          ))}
        </div>
        {visible.length === 0 && <p className="text-sm text-[var(--text-muted)]">Burada gösterilecek hisse yok.</p>}
        <div className="flex flex-col divide-y divide-[var(--border-color)]">
          {visible.map((it) => (
            <div key={it.statusId} className="py-3 flex flex-col gap-2">
              <div className="flex items-center gap-3 flex-wrap">
                <a href={imageUrl(it.imageId)} target="_blank" rel="noreferrer">
                  <img src={imageUrl(it.imageId, 'thumb')} alt={it.ticker} className="w-10 h-10 rounded object-cover" loading="lazy" />
                </a>
                <span className="font-extrabold w-16">#{it.ticker}</span>
                <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${STATUS_COLOR[it.status]}`}>{STATUS_LABEL[it.status]}</span>
                {it.note && <span className="text-xs text-[var(--text-muted)] truncate max-w-[22rem]" title={it.note}>{it.note}</span>}
                <div className="ml-auto flex gap-2 flex-wrap">
                  <a href={matriksPostUrl(it.statusId)} target="_blank" rel="noreferrer" className={`${btn} hover:bg-[var(--bg-main)]`}><ExternalLink size={14} /> Matriks</a>
                  {it.text && (
                    <button onClick={() => setOpen(open === it.statusId ? null : it.statusId)} className={`${btn} hover:bg-[var(--bg-main)]`}>
                      {open === it.statusId ? <ChevronUp size={14} /> : <ChevronDown size={14} />} Metin
                    </button>
                  )}
                  {(it.status === 'published' || it.status === 'ready' || it.status === 'shared' || (it.status === 'skipped' && it.text)) && (
                    <button onClick={() => share(it)} className={`${btn} bg-black text-white dark:bg-white dark:text-black`}>
                      {copiedId === it.statusId ? <Check size={14} /> : null} X'te Paylaş
                    </button>
                  )}
                  {it.text && (
                    <button onClick={() => copyImage(it)} className={`${btn} bg-[#10b981]/10 text-[#10b981] hover:bg-[#10b981]/20`} title="Matriks görselini panoya kopyala">
                      {imgCopied?.id === it.statusId && imgCopied.ok ? <Check size={14} /> : <ImageIcon size={14} />} Görseli kopyala
                    </button>
                  )}
                  {(it.status === 'published' || it.status === 'ready' || it.status === 'pending' || it.status === 'error') && (
                    <button onClick={() => markShared(it)} className={`${btn} text-blue-500 hover:bg-blue-500/10`}><Check size={14} /> Paylaşıldı</button>
                  )}
                  {it.status === 'shared' && !it.linkSaved && (
                    <button onClick={() => unmarkShared(it)} className={`${btn} text-amber-500 hover:bg-amber-500/10`} title="Paylaşmadıysan işareti kaldır">Geri al</button>
                  )}
                  {!running && it.status !== 'analyzing' && it.status !== 'pending' && (
                    <button onClick={() => patch(it.statusId, { status: 'pending', note: undefined })} className={`${btn} text-[#8b5cf6] hover:bg-[#8b5cf6]/10`} title="Kuyruğa geri al ve yeniden üret"><RefreshCw size={14} /></button>
                  )}
                  {it.status === 'pending' && (
                    <button onClick={() => patch(it.statusId, { status: 'skipped', note: 'Elle atlandı' })} className={`${btn} text-amber-500 hover:bg-amber-500/10`} title="Atla"><SkipForward size={14} /></button>
                  )}
                </div>
              </div>
              {copiedId === it.statusId && (
                <p className="text-xs font-medium text-[#10b981]">
                  Metin panoya kopyalandı. X'te Ctrl+V ile yapıştır, sonra “Görseli kopyala” ile görseli de ekle.{' '}
                  {it.quoted ? 'Önceki dönem gönderin alıntı olarak eklendi.' : 'Bu hisse için kayıtlı önceki gönderi yok; alıntısız paylaşılacak.'}
                </p>
              )}
              {imgCopied?.id === it.statusId && (
                <p className={`text-xs font-medium ${imgCopied.ok ? 'text-[#10b981]' : 'text-red-500'}`}>
                  {imgCopied.ok
                    ? "Görsel panoya kopyalandı. X'teki gönderi kutusuna tıklayıp Ctrl+V ile yapıştır."
                    : 'Görsel kopyalanamadı. Soldaki küçük görsele tıklayıp açılan resmi sağ tık → Resmi kopyala ile al.'}
                </p>
              )}
              {it.status === 'shared' && it.text && (
                it.linkSaved ? (
                  <p className="text-xs text-[var(--text-muted)] flex items-center gap-1"><Check size={13} className="text-[#10b981]" /> Gönderi linki kaydedildi; bir sonraki dönem alıntılanacak.</p>
                ) : (
                  <div className="flex items-center gap-2 flex-wrap">
                    <input
                      value={linkInputs[it.statusId] || ''}
                      onChange={(e) => setLinkInputs((m) => ({ ...m, [it.statusId]: e.target.value }))}
                      placeholder="Paylaştığın gönderinin linki: https://x.com/kullanici/status/..."
                      className="flex-1 min-w-[16rem] px-3 py-1.5 rounded-lg bg-[var(--bg-main)] border border-[var(--border-color)] text-xs"
                    />
                    <button onClick={() => saveLink(it)} disabled={!linkInputs[it.statusId]?.trim()} className={`${btn} bg-[#8b5cf6]/10 text-[#8b5cf6] hover:bg-[#8b5cf6]/20`}>Linki kaydet</button>
                    {linkError?.id === it.statusId && <span className="text-xs text-red-500">{linkError.msg}</span>}
                  </div>
                )
              )}
              {open === it.statusId && it.text !== undefined && (
                <textarea
                  value={it.text}
                  onChange={(e) => patch(it.statusId, { text: e.target.value })}
                  className="w-full h-72 p-3 rounded-lg bg-[var(--bg-main)] border border-[var(--border-color)] font-mono text-xs"
                />
              )}
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
};
