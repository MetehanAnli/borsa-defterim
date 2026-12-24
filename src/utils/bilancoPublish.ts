import { db, storage } from './firebase';
import { collection, addDoc, getDocs, query, where, deleteDoc, doc, setDoc } from 'firebase/firestore';
import { ref, uploadString, getDownloadURL, deleteObject } from 'firebase/storage';
import { extractScore } from './geminiAnalysis';

// Analiz metninin ilk satırından ("#TURSG | 2026/6 Finansal Görünüm") kod ve başlığı çıkar
export const extractMeta = (text: string) => {
  const first = text.split('\n').find((l) => l.trim()) || '';
  const m = first.match(/#?\s*([A-Za-zÇĞİÖŞÜçğıöşü0-9]{2,6})\s*\|\s*(.+)/);
  return { ticker: (m?.[1] || '').toUpperCase(), title: (m?.[2] || '').trim() };
};

// Bilançolar sayfasına bir analiz kaydeder. Hisse başına en fazla 2 kayıt tutulur
// (en yeni eski kayıt + bu yeni kayıt).
export async function publishBilanco(opts: {
  ticker: string;
  title: string;
  content: string;
  imageDataUrl?: string | null;
  imageMime?: string;
}): Promise<void> {
  const upperTicker = opts.ticker.toUpperCase().trim();
  let uploadedUrl: string | null = null;

  if (opts.imageDataUrl) {
    const ext = ((opts.imageMime || 'image/png').split('/')[1] || 'png').replace('jpeg', 'jpg');
    const storageRef = ref(storage, `bilancolar/${upperTicker}_${Date.now()}.${ext}`);
    await uploadString(storageRef, opts.imageDataUrl, 'data_url');
    uploadedUrl = await getDownloadURL(storageRef);
  }

  const snap = await getDocs(query(collection(db, 'bilanco_analizleri'), where('ticker', '==', upperTicker)));
  const existing: any[] = [];
  snap.forEach((d) => existing.push({ id: d.id, ...d.data() }));
  existing.sort((a, b) => b.timestamp - a.timestamp);
  for (const d of existing.slice(1)) {
    if (d.imageUrl) { try { await deleteObject(ref(storage, d.imageUrl)); } catch {} }
    await deleteDoc(doc(db, 'bilanco_analizleri', d.id));
  }

  await addDoc(collection(db, 'bilanco_analizleri'), {
    ticker: upperTicker,
    title: opts.title.trim() || 'Finansal Analiz',
    content: opts.content,
    imageUrl: uploadedUrl,
    score: extractScore(opts.content),
    timestamp: Date.now(),
  });
}

// Bilançolar'da bu hisse için kayıtlı analizlerin başlıkları ve zamanları
export async function existingBilancoEntries(ticker: string): Promise<{ title: string; timestamp: number; content: string }[]> {
  const snap = await getDocs(query(collection(db, 'bilanco_analizleri'), where('ticker', '==', ticker.toUpperCase())));
  const out: { title: string; timestamp: number; content: string }[] = [];
  snap.forEach((d) => { const x = d.data() as any; out.push({ title: x.title || '', timestamp: x.timestamp || 0, content: x.content || '' }); });
  return out;
}

// X paylaşım kayıtları (Firestore: x_last_posts/{ticker}).
// url/updatedAt: AI Analiz'de kaydedilen kendi gönderi linki; sharedPeriod/sharedAt: Toplu Analiz'de "Paylaşıldı" işareti.
export interface XShareRecord { url?: string; updatedAt?: number; sharedPeriod?: string; sharedAt?: number }

export async function loadXShareRecords(): Promise<Record<string, XShareRecord>> {
  const snap = await getDocs(collection(db, 'x_last_posts'));
  const out: Record<string, XShareRecord> = {};
  snap.forEach((d) => { out[d.id.toUpperCase()] = d.data() as XShareRecord; });
  return out;
}

export async function markXShared(ticker: string, period: string): Promise<void> {
  await setDoc(doc(db, 'x_last_posts', ticker.toUpperCase()),
    { ticker: ticker.toUpperCase(), sharedPeriod: period, sharedAt: Date.now() }, { merge: true });
}

// Bu hissenin bu dönemi X'te paylaşıldı mı? Dönem işareti ya da Matriks gönderisinden sonra kaydedilmiş kendi linki.
export function wasSharedOnX(rec: XShareRecord | undefined, period: string, bilancoPostTime: number): boolean {
  if (!rec) return false;
  if (rec.sharedPeriod && period && rec.sharedPeriod === period) return true;
  const t = Math.max(rec.updatedAt || 0, rec.sharedAt || 0);
  return t >= bilancoPostTime;
}

// "2026/9 Finansal Görünüm" gibi bir başlıktan dönemi ("2026/9") çıkarır
export const periodFromTitle = (title: string) => (title.match(/\d{4}\/\d{1,2}/)?.[0] || '');

// Paylaş düğmesine basıldığında: dönemi okunabiliyorsa paylaşıldı olarak kaydet (hata sessizce yutulur)
export async function markXSharedFromText(text: string, tickerHint?: string): Promise<void> {
  const meta = extractMeta(text);
  const ticker = (tickerHint || meta.ticker || '').toUpperCase();
  const period = periodFromTitle(meta.title);
  if (!ticker || !period) return;
  try { await markXShared(ticker, period); } catch (e) { console.error('Paylaşım kaydı yazılamadı', e); }
}

// Kendi X gönderi linkini kaydet: hissenin bir sonraki analizinde bu gönderi alıntılanır.
export async function saveXPostLink(ticker: string, url: string): Promise<void> {
  await setDoc(doc(db, 'x_last_posts', ticker.toUpperCase()),
    { ticker: ticker.toUpperCase(), url, updatedAt: Date.now() }, { merge: true });
}

// "Paylaşıldı" işaretini geri al (paylaşım aslında yapılmadıysa). Kayıtlı kendi gönderi linkine dokunmaz.
export async function unmarkXShared(ticker: string): Promise<void> {
  await setDoc(doc(db, 'x_last_posts', ticker.toUpperCase()), { sharedPeriod: '', sharedAt: 0 }, { merge: true });
}
