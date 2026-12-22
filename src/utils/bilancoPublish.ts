import { db, storage } from './firebase';
import { collection, addDoc, getDocs, query, where, deleteDoc, doc } from 'firebase/firestore';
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
export async function existingBilancoEntries(ticker: string): Promise<{ title: string; timestamp: number }[]> {
  const snap = await getDocs(query(collection(db, 'bilanco_analizleri'), where('ticker', '==', ticker.toUpperCase())));
  const out: { title: string; timestamp: number }[] = [];
  snap.forEach((d) => { const x = d.data() as any; out.push({ title: x.title || '', timestamp: x.timestamp || 0 }); });
  return out;
}
